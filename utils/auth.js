const crypto = require('crypto');
const pool = require('../db/pool');
const { loginWith } = require('./passwords');
const { limits } = require('./rateLimit');

// One pass (cookie) per kind of person, so someone can be logged in as a teacher in one tab
// and as the exam officer in another without the two interfering.
// idleMinutes: how long a pass lasts without use. maxHours: the longest it can ever last.
const ROLES = {
  teacher:      { cookie: 'rp_teacher',   table: 'teachers',         idleMinutes: 480, maxHours: 168, persistent: true },
  exam_officer: { cookie: 'rp_officer',   table: 'exam_officers',    idleMinutes: 480, maxHours: 168, persistent: true },
  developer:    { cookie: 'rp_developer', table: 'developer_admins', idleMinutes: 480, maxHours: 168, persistent: true },
  student:      { cookie: 'rp_student',   table: 'students',         idleMinutes: 30,  maxHours: 4,   persistent: false },
};

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Behind Render's proxy the real protocol arrives in a header.
function isSecure(req) {
  return !!req.secure || String(req.get('x-forwarded-proto') || '').split(',')[0].trim() === 'https';
}

// HttpOnly: scripts on the page can never read the pass. SameSite=Lax: other websites can't use it.
function cookieValue(name, value, { maxAgeSeconds, secure }) {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${maxAgeSeconds}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

async function startSession(req, res, role, userId) {
  const cfg = ROLES[role];
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query('DELETE FROM auth_sessions WHERE expires_at < NOW()'); // tidy up old ones
  await pool.query(
    `INSERT INTO auth_sessions (token_hash, role, user_id, expires_at)
     VALUES ($1, $2, $3, NOW() + ($4::int * INTERVAL '1 minute'))`,
    [hashToken(token), role, userId, cfg.idleMinutes]
  );
  res.append('Set-Cookie', cookieValue(cfg.cookie, token, {
    maxAgeSeconds: cfg.persistent ? cfg.idleMinutes * 60 : undefined, // students: gone when the browser closes
    secure: isSecure(req),
  }));
}

// Returns { id, userId } if the request carries a valid pass for this role, otherwise null.
async function loadSession(req, res, role) {
  const cfg = ROLES[role];
  const token = parseCookies(req)[cfg.cookie];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;

  const { rows } = await pool.query(
    `SELECT s.id, s.user_id, (s.last_seen < NOW() - INTERVAL '10 minutes') AS stale
     FROM auth_sessions s
     WHERE s.token_hash = $1 AND s.role = $2
       AND s.expires_at > NOW()
       AND s.created_at > NOW() - ($3::int * INTERVAL '1 hour')
       AND EXISTS (SELECT 1 FROM ${cfg.table} u WHERE u.id = s.user_id)`,   // the account must still exist
    [hashToken(token), role, cfg.maxHours]
  );
  if (rows.length === 0) return null;

  // Active people stay logged in: using the system pushes the expiry forward.
  if (rows[0].stale) {
    await pool.query(
      `UPDATE auth_sessions SET last_seen = NOW(), expires_at = NOW() + ($2::int * INTERVAL '1 minute') WHERE id = $1`,
      [rows[0].id, cfg.idleMinutes]
    );
    if (cfg.persistent) {
      res.append('Set-Cookie', cookieValue(cfg.cookie, token, { maxAgeSeconds: cfg.idleMinutes * 60, secure: isSecure(req) }));
    }
  }
  return { id: rows[0].id, userId: rows[0].user_id };
}

async function endSession(req, res, role) {
  const cfg = ROLES[role];
  const token = parseCookies(req)[cfg.cookie];
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    await pool.query('DELETE FROM auth_sessions WHERE token_hash = $1', [hashToken(token)]);
  }
  res.append('Set-Cookie', cookieValue(cfg.cookie, '', { maxAgeSeconds: 0, secure: isSecure(req) }));
}

// Used when a password is reset: whoever was logged in with the old password is logged out everywhere.
async function endAllSessionsFor(role, userId) {
  await pool.query('DELETE FROM auth_sessions WHERE role = $1 AND user_id = $2', [role, userId]);
}

// Put in front of any route that only one kind of person may use.
function requireRole(role) {
  return async (req, res, next) => {
    try {
      const session = await loadSession(req, res, role);
      if (!session) return res.status(401).json({ error: 'Please log in to continue.', login_required: true });
      req.auth = { role, userId: session.userId };
      next();
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Could not check your login.' });
    }
  };
}

// Teacher pages send a teacher_id with each request. It must never be trusted — anyone can type
// any number — so it is replaced with the id from the login before the route runs.
function useLoggedInTeacher(req, res, next) {
  req.query.teacher_id = String(req.auth.userId);
  if (req.body && typeof req.body === 'object') req.body.teacher_id = req.auth.userId;
  next();
}

function tooMany(res, seconds) {
  const minutes = Math.ceil(seconds / 60);
  res.set('Retry-After', String(seconds));
  return res.status(429).json({
    error: `Too many wrong attempts. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`,
    retry_after: seconds,
  });
}

// The login route for teachers, the exam officer and the developer.
function staffLoginHandler(role, responseKey) {
  const table = ROLES[role].table;
  return async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ error: 'email and password are required' });

    const key = `${role}:${String(email).trim().toLowerCase()}`;
    const wait = Math.max(limits.staffEmail.blockedFor(key), limits.staffIp.blockedFor(req.ip));
    if (wait) return tooMany(res, wait);

    try {
      const person = await loginWith(table, email, password);
      if (!person) {
        limits.staffEmail.fail(key);
        limits.staffIp.fail(req.ip);
        return res.status(401).json({ error: 'Incorrect email or password' });
      }
      limits.staffEmail.clear(key);
      await startSession(req, res, role, person.id);
      res.json({ [responseKey]: person });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Login failed' });
    }
  };
}

module.exports = {
  ROLES, startSession, loadSession, endSession, endAllSessionsFor,
  requireRole, useLoggedInTeacher, staffLoginHandler, tooMany,
};
