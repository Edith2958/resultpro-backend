const pool = require('../db/pool');

// What people type at login. Codes are stored in capitals, so "royal", "Royal" and "ROYAL" all work.
const normalizeCode = (code) => String(code || '').replace(/\s+/g, '').toUpperCase();
const validCode = (code) => /^[A-Z0-9]{3,20}$/.test(code);

async function findSchoolByCode(code) {
  const c = normalizeCode(code);
  if (!validCode(c)) return null;
  const { rows } = await pool.query(
    `SELECT id, code, name, status, suspended_reason, subscription_ends_at FROM schools WHERE code = $1`, // school-scope-ok: this IS the school lookup
    [c]
  );
  return rows[0] || null;
}

// null means the school may use the system. Otherwise a short, polite message.
// A school is switched off if you suspended it, or if its subscription end date has passed
// (checked on every request, so no timer or scheduled job is needed).
function accessProblem(school) {
  if (!school) return 'School not found.';
  if (school.status === 'suspended') return "This school's access has been paused. Please contact the school office.";
  if (school.subscription_ends_at && new Date(school.subscription_ends_at) <= new Date()) {
    return "This school's subscription has ended. Please contact the school office.";
  }
  return null;
}

// What the pages are allowed to know about a school before anyone has logged in.
async function publicProfile(schoolId) {
  const { rows } = await pool.query(
    `SELECT s.code, s.name, s.email, s.address, s.phone, s.current_term, s.current_session, l.token AS logo_token
     FROM schools s LEFT JOIN school_logos l ON l.school_id = s.id
     WHERE s.id = $1`, // school-scope-ok: s.id IS the school
    [schoolId]
  );
  const r = rows[0];
  if (!r) return null;
  return {
    code: r.code, name: r.name, email: r.email || '', address: r.address || '', phone: r.phone || '',
    logo_url: r.logo_token ? `/api/school/logo/${r.logo_token}` : null,
    current_term: r.current_term, current_session: r.current_session,
  };
}

module.exports = { normalizeCode, validCode, findSchoolByCode, accessProblem, publicProfile };
