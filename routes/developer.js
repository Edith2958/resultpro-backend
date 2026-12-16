const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const crypto = require('crypto');
const { staffLoginHandler, requireRole, endAllSessionsFor } = require('../utils/auth');
const { hashPassword, passwordProblem } = require('../utils/passwords');
const { normalizeCode, validCode } = require('../utils/schools');

/**
 * POST /api/developer/login
 * Email + password for the owner of the platform. The developer belongs to no school.
 * body: { email, password }
 */
router.post('/login', staffLoginHandler('developer', 'admin'));

// Everything below this line needs a valid login as 'developer'.
router.use(requireRole('developer'));

const tidy = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
const DAY = 86400000;

// A short, readable password with no look-alike characters, shown once when it is created.
const PASSWORD_CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const makePassword = () => Array.from({ length: 12 }, () => PASSWORD_CHARS[crypto.randomInt(PASSWORD_CHARS.length)]).join('');

// Nigerian school years start around September: from August on we are in the new session.
function defaultSession(now = new Date()) {
  const y = now.getFullYear();
  return now.getMonth() >= 7 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
}

// Where a school stands, in one word the dashboard can show.
function subscriptionState(row) {
  if (row.status === 'suspended') return 'suspended';
  if (!row.subscription_ends_at) return 'no_end_date';
  const days = Math.ceil((new Date(row.subscription_ends_at) - new Date()) / DAY);
  if (days <= 0) return 'expired';
  if (days <= 14) return 'expiring';
  return 'active';
}
const daysLeft = (row) => (row.subscription_ends_at ? Math.ceil((new Date(row.subscription_ends_at) - new Date()) / DAY) : null);

async function logEvent(db, schoolId, event, detail) {
  await db.query('INSERT INTO subscription_events (school_id, event, detail) VALUES ($1, $2, $3)', [schoolId, event, detail || null]);
}

async function loadSchool(id) {
  if (!Number.isInteger(Number(id)) || id === null || id === '' || id === undefined) return null;
  const { rows } = await pool.query(
    `SELECT id, code, name, status, suspended_reason, subscription_starts_at, subscription_ends_at, created_at,
            current_term, current_session, email, phone
     FROM schools WHERE id = $1`,
    [Number(id)]
  );
  return rows[0] || null;
}

/* ============================ SCHOOLS ============================ */

/**
 * GET /api/developer/schools
 * Every school with its numbers: students, teachers, PINs, last activity, and subscription state.
 */
router.get('/schools', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.code, s.name, s.status, s.suspended_reason, s.subscription_starts_at, s.subscription_ends_at,
              s.created_at, s.current_term, s.current_session,
              (SELECT COUNT(*) FROM students x WHERE x.school_id = s.id AND x.status = 'active')::int AS students,
              (SELECT COUNT(*) FROM teachers x WHERE x.school_id = s.id)::int AS teachers,
              (SELECT COUNT(*) FROM result_pins x WHERE x.school_id = s.id)::int AS pins_total,
              (SELECT COUNT(*) FROM result_pins x WHERE x.school_id = s.id AND x.uses_count > 0)::int AS pins_used,
              (SELECT MAX(x.last_seen) FROM auth_sessions x WHERE x.school_id = s.id) AS last_activity
       FROM schools s
       ORDER BY s.name ASC`
    );
    const schools = rows.map((r) => ({ ...r, state: subscriptionState(r), days_left: daysLeft(r) }));
    const summary = {
      schools: schools.length,
      active: schools.filter((s) => s.state === 'active' || s.state === 'no_end_date').length,
      expiring: schools.filter((s) => s.state === 'expiring').length,
      expired: schools.filter((s) => s.state === 'expired').length,
      suspended: schools.filter((s) => s.state === 'suspended').length,
      students: schools.reduce((n, s) => n + s.students, 0),
    };
    res.set('Cache-Control', 'no-store');
    res.json({ schools, summary });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load schools' });
  }
});

/**
 * GET /api/developer/schools/:id
 * One school in detail: students per class, this term's activity, PIN numbers, subscription history.
 */
router.get('/schools/:id', async (req, res) => {
  try {
    const school = await loadSchool(req.params.id);
    if (!school) return res.status(404).json({ error: 'School not found' });
    const id = school.id;
    const [byClass, pins, activity, events, officers] = await Promise.all([
      pool.query("SELECT class, COUNT(*)::int AS students FROM students WHERE school_id = $1 AND status = 'active' GROUP BY class ORDER BY class ASC", [id]),
      pool.query(
        `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE student_id IS NULL)::int AS unused,
                COUNT(*) FILTER (WHERE uses_count > 0)::int AS used,
                COUNT(*) FILTER (WHERE uses_count >= max_uses)::int AS exhausted
         FROM result_pins WHERE school_id = $1`, [id]),
      pool.query(
        `SELECT (SELECT COUNT(*) FROM results WHERE school_id = $1 AND term = $2 AND session = $3)::int AS exam_scores,
                (SELECT COUNT(*) FROM mid_term_results WHERE school_id = $1 AND term = $2 AND session = $3)::int AS mid_term_scores,
                (SELECT COUNT(*) FROM teachers WHERE school_id = $1)::int AS teachers,
                (SELECT MAX(last_seen) FROM auth_sessions WHERE school_id = $1) AS last_activity`,
        [id, school.current_term, school.current_session]),
      pool.query('SELECT event, detail, created_at FROM subscription_events WHERE school_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50', [id]),
      pool.query('SELECT id, name, email FROM exam_officers WHERE school_id = $1 ORDER BY name ASC', [id]),
    ]);
    res.set('Cache-Control', 'no-store');
    res.json({
      school: { ...school, state: subscriptionState(school), days_left: daysLeft(school) },
      students_by_class: byClass.rows, pins: pins.rows[0], activity: activity.rows[0],
      events: events.rows, officers: officers.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the school' });
  }
});

/**
 * POST /api/developer/schools
 * Creates a school, its first exam officer, and a subscription (default 90 days).
 * body: { name, code, days, officer_name, officer_email, officer_password? }
 * If no password is given, one is generated and returned ONCE.
 */
router.post('/schools', async (req, res) => {
  const name = tidy(req.body.name);
  const code = normalizeCode(req.body.code);
  const days = req.body.days === undefined || req.body.days === '' ? 90 : Number(req.body.days);
  const officerName = tidy(req.body.officer_name) || 'Exam Officer';
  const officerEmail = tidy(req.body.officer_email);
  const givenPassword = req.body.officer_password ? String(req.body.officer_password) : '';
  const sessionText = req.body.session ? String(req.body.session).replace(/\s+/g, '').replace('-', '/') : defaultSession();
  const sm = /^(\d{4})\/(\d{4})$/.exec(sessionText);
  if (!sm || Number(sm[2]) !== Number(sm[1]) + 1) return res.status(400).json({ error: 'The session must look like 2026/2027 — two years that follow each other' });

  if (name.length < 2 || name.length > 120) return res.status(400).json({ error: 'The school name must be 2 to 120 characters' });
  if (!validCode(code)) return res.status(400).json({ error: 'The school code must be 3 to 20 capital letters or digits, with no spaces or dashes (for example GREENFIELD)' });
  if (!Number.isInteger(days) || days < 1 || days > 3650) return res.status(400).json({ error: 'The subscription must be 1 to 3650 days' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(officerEmail)) return res.status(400).json({ error: "The exam officer's email does not look right" });
  if (givenPassword) { const problem = passwordProblem(givenPassword); if (problem) return res.status(400).json({ error: problem }); }

  const password = givenPassword || makePassword();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO schools (code, name, current_term, current_session, subscription_starts_at, subscription_ends_at)
       VALUES ($1, $2, 'First Term', $3, NOW(), NOW() + ($4::int * INTERVAL '1 day')) RETURNING id`,
      [code, name, sessionText, days]
    );
    const schoolId = rows[0].id;
    await client.query('INSERT INTO school_sessions (school_id, session) VALUES ($1, $2)', [schoolId, sessionText]);
    await client.query(
      'INSERT INTO exam_officers (name, email, password_hash, school_id) VALUES ($1, $2, $3, $4)',
      [officerName, officerEmail, await hashPassword(password), schoolId]
    );
    await logEvent(client, schoolId, 'created', `${days}-day subscription`);
    await client.query('COMMIT');
    res.json({
      school: await loadSchool(schoolId),
      officer: { name: officerName, email: officerEmail },
      officer_password: givenPassword ? undefined : password, // shown once, only if we made it
    });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(400).json({ error: `The school code ${code} is already used by another school` });
    console.error(err);
    res.status(500).json({ error: 'Failed to create the school' });
  } finally {
    client.release();
  }
});

/**
 * PUT /api/developer/schools/:id    body: { name?, code? }
 */
router.put('/schools/:id', async (req, res) => {
  const name = req.body.name === undefined ? null : tidy(req.body.name);
  const code = req.body.code === undefined ? null : normalizeCode(req.body.code);
  if (name !== null && (name.length < 2 || name.length > 120)) return res.status(400).json({ error: 'The school name must be 2 to 120 characters' });
  if (code !== null && !validCode(code)) return res.status(400).json({ error: 'The school code must be 3 to 20 capital letters or digits' });
  if (name === null && code === null) return res.status(400).json({ error: 'Nothing to change' });
  try {
    const { rowCount } = await pool.query('UPDATE schools SET name = COALESCE($1, name), code = COALESCE($2, code) WHERE id = $3', [name, code, Number(req.params.id)]);
    if (!rowCount) return res.status(404).json({ error: 'School not found' });
    res.json({ school: await loadSchool(req.params.id) });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That school code is already used by another school' });
    console.error(err);
    res.status(500).json({ error: 'Failed to update the school' });
  }
});

/**
 * POST /api/developer/schools/:id/suspend    body: { reason? }
 * Switches the school off: nobody there can log in or check results, and anyone logged in is
 * stopped on their next click. Nothing is deleted.
 */
router.post('/schools/:id/suspend', async (req, res) => {
  try {
    const reason = tidy(req.body.reason).slice(0, 200) || null;
    const { rowCount } = await pool.query("UPDATE schools SET status = 'suspended', suspended_reason = $1 WHERE id = $2", [reason, Number(req.params.id)]);
    if (!rowCount) return res.status(404).json({ error: 'School not found' });
    await logEvent(pool, Number(req.params.id), 'suspended', reason);
    res.json({ school: await loadSchool(req.params.id) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to suspend the school' });
  }
});

/**
 * POST /api/developer/schools/:id/activate
 * Switches the school back on. If the subscription end date has already passed, the school stays
 * locked until you extend it — the answer says so.
 */
router.post('/schools/:id/activate', async (req, res) => {
  try {
    const { rowCount } = await pool.query("UPDATE schools SET status = 'active', suspended_reason = NULL WHERE id = $1", [Number(req.params.id)]);
    if (!rowCount) return res.status(404).json({ error: 'School not found' });
    await logEvent(pool, Number(req.params.id), 'activated', null);
    const school = await loadSchool(req.params.id);
    const expired = subscriptionState(school) === 'expired';
    res.json({
      school: { ...school, state: subscriptionState(school), days_left: daysLeft(school) },
      warning: expired ? 'Activated, but the subscription end date has passed, so the school is still locked. Extend the subscription to let them in.' : undefined,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to activate the school' });
  }
});

/**
 * POST /api/developer/schools/:id/extend    body: { days }
 * Adds days to the subscription. If it has already ended, the days count from today;
 * if there is time left, they are added to the end.
 */
router.post('/schools/:id/extend', async (req, res) => {
  const days = Number(req.body.days);
  if (!Number.isInteger(days) || days < 1 || days > 3650) return res.status(400).json({ error: 'Days must be a whole number from 1 to 3650' });
  try {
    const { rowCount } = await pool.query(
      `UPDATE schools SET
         subscription_ends_at = GREATEST(COALESCE(subscription_ends_at, NOW()), NOW()) + ($1::int * INTERVAL '1 day'),
         subscription_starts_at = COALESCE(subscription_starts_at, NOW())
       WHERE id = $2`,
      [days, Number(req.params.id)]
    );
    if (!rowCount) return res.status(404).json({ error: 'School not found' });
    const school = await loadSchool(req.params.id);
    await logEvent(pool, school.id, 'extended', `+${days} days, now ends ${new Date(school.subscription_ends_at).toISOString().slice(0, 10)}`);
    res.json({ school: { ...school, state: subscriptionState(school), days_left: daysLeft(school) } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to extend the subscription' });
  }
});

/**
 * POST /api/developer/schools/:id/set-end    body: { date }   (date null = no end date)
 */
router.post('/schools/:id/set-end', async (req, res) => {
  const date = req.body.date === null || req.body.date === '' ? null : new Date(req.body.date);
  if (date !== null && Number.isNaN(date.getTime())) return res.status(400).json({ error: 'That date does not look right' });
  try {
    const { rowCount } = await pool.query('UPDATE schools SET subscription_ends_at = $1 WHERE id = $2', [date, Number(req.params.id)]);
    if (!rowCount) return res.status(404).json({ error: 'School not found' });
    await logEvent(pool, Number(req.params.id), 'end_date_set', date ? date.toISOString().slice(0, 10) : 'no end date');
    const school = await loadSchool(req.params.id);
    res.json({ school: { ...school, state: subscriptionState(school), days_left: daysLeft(school) } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to set the end date' });
  }
});

/**
 * POST /api/developer/schools/:id/officers/:officerId/reset-password    body: { password? }
 * For an exam officer who is locked out. A new password is generated if none is given, and shown once.
 */
router.post('/schools/:id/officers/:officerId/reset-password', async (req, res) => {
  const given = req.body.password ? String(req.body.password) : '';
  if (given) { const problem = passwordProblem(given); if (problem) return res.status(400).json({ error: problem }); }
  const password = given || makePassword();
  try {
    const { rowCount } = await pool.query(
      'UPDATE exam_officers SET password_hash = $1 WHERE id = $2 AND school_id = $3',
      [await hashPassword(password), Number(req.params.officerId), Number(req.params.id)]
    );
    if (!rowCount) return res.status(404).json({ error: 'Exam officer not found in that school' });
    await endAllSessionsFor('exam_officer', Number(req.params.officerId), Number(req.params.id));
    res.json({ success: true, password: given ? undefined : password });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reset the password' });
  }
});

/* ============================== PINS ============================== */

// PINs are 10 characters: letters and digits mixed, no dash, uppercase. The look-alike characters
// (0 and O, 1 and I) are left out, because PINs get read off paper and typed on phones.
const PIN_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generatePinCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 10; i++) code += PIN_CHARS[crypto.randomInt(PIN_CHARS.length)];
    const letters = (code.match(/[A-Z]/g) || []).length;
    if (letters >= 3 && letters <= 7) return code; // always a real mix, never nearly all letters or all digits
  }
}

/**
 * POST /api/developer/pins/generate
 * Generates a batch of fresh PINs for ONE school. A PIN only ever works for the school it was made for.
 * body: { school_id, count, max_uses, generated_by }  (max_uses defaults to 5)
 */
router.post('/pins/generate', async (req, res) => {
  const { school_id, count, max_uses = 5, generated_by } = req.body;
  const howMany = Number(count);
  if (!howMany || howMany < 1 || howMany > 1000) {
    return res.status(400).json({ error: 'count must be between 1 and 1000' });
  }
  let school;
  try { school = await loadSchool(school_id); } catch (err) { console.error(err); return res.status(500).json({ error: 'Failed to generate PINs' }); }
  if (!school) return res.status(400).json({ error: 'Choose which school these PINs are for' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const generated = [];
    for (let i = 0; i < howMany; i++) {
      let inserted = false;
      let attempts = 0;
      while (!inserted && attempts < 5) { // codes are random and globally unique: retry on a collision
        attempts++;
        try {
          const { rows } = await client.query(
            `INSERT INTO result_pins (code, max_uses, generated_by, school_id) VALUES ($1, $2, $3, $4) RETURNING *`,
            [generatePinCode(), max_uses, generated_by || null, school.id]
          );
          generated.push(rows[0]);
          inserted = true;
        } catch (err) {
          if (err.code !== '23505') throw err;
        }
      }
    }
    await client.query('COMMIT');
    res.json({ pins: generated, school: { id: school.id, code: school.code, name: school.name } });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to generate PINs' });
  } finally {
    client.release();
  }
});

/**
 * GET /api/developer/pins?school_id=&status=&search=&page=&pageSize=
 * status: 'unused' | 'active' | 'exhausted' | omitted for all. Leave school_id out to see every school.
 */
router.get('/pins', async (req, res) => {
  const { school_id, status, search, page = 1, pageSize = 25 } = req.query;
  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const conditions = [];
  const params = [];
  if (school_id) { params.push(Number(school_id)); conditions.push(`p.school_id = $${params.length}`); }
  if (status === 'unused') conditions.push(`p.student_id IS NULL`);
  if (status === 'active') conditions.push(`p.student_id IS NOT NULL AND p.uses_count < p.max_uses`);
  if (status === 'exhausted') conditions.push(`p.uses_count >= p.max_uses`);
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(p.code ILIKE $${params.length} OR s.admission_no ILIKE $${params.length})`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const countRes = await pool.query(
      `SELECT COUNT(*) FROM result_pins p
       JOIN schools sc ON sc.id = p.school_id
       LEFT JOIN students s ON s.id = p.student_id AND s.school_id = p.school_id ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0].count);

    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT p.id, p.code, p.max_uses, p.uses_count, p.created_at, p.first_used_at,
              sc.code AS school_code, sc.name AS school_name,
              s.name AS student_name, s.admission_no AS student_admission_no
       FROM result_pins p
       JOIN schools sc ON sc.id = p.school_id
       LEFT JOIN students s ON s.id = p.student_id AND s.school_id = p.school_id
       ${whereClause}
       ORDER BY p.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json({ pins: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load PINs' });
  }
});

module.exports = router;
