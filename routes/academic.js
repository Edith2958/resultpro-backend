const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireRole } = require('../utils/auth');
const { findSchoolByCode } = require('../utils/schools');

const TERMS = ['First Term', 'Second Term', 'Third Term'];

// A school's current term and session, plus every session it has used (for "see an old result").
async function loadAcademic(schoolId) {
  const current = (await pool.query('SELECT current_term, current_session FROM schools WHERE id = $1', [schoolId])).rows[0];
  const sessions = (await pool.query('SELECT session FROM school_sessions WHERE school_id = $1 ORDER BY session DESC', [schoolId])).rows.map((r) => r.session);
  if (!sessions.includes(current.current_session)) sessions.unshift(current.current_session);
  return { current_term: current.current_term, current_session: current.current_session, terms: TERMS, sessions };
}

/**
 * GET /api/academic?code=GREENFIELD
 * Public — the teacher, form teacher and student pages open on these values.
 */
router.get('/', async (req, res) => {
  try {
    const school = await findSchoolByCode(req.query.code);
    if (!school) return res.status(404).json({ error: 'School code not recognised.' });
    res.set('Cache-Control', 'no-cache');
    res.json(await loadAcademic(school.id));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the current term and session' });
  }
});

/**
 * PUT /api/academic
 * The exam office sets the current term and session for THEIR school.
 * body: { term: 'First Term', session: '2025/2026' }
 */
router.put('/', requireRole('exam_officer'), async (req, res) => {
  const term = String(req.body.term || '').trim();
  // "2025-2026" and "2025 / 2026" are tidied into "2025/2026".
  const session = String(req.body.session || '').replace(/\s+/g, '').replace('-', '/');

  if (!TERMS.includes(term)) {
    return res.status(400).json({ error: 'Term must be First Term, Second Term or Third Term' });
  }
  const m = /^(\d{4})\/(\d{4})$/.exec(session);
  if (!m || Number(m[2]) !== Number(m[1]) + 1) {
    return res.status(400).json({ error: 'Session must look like 2025/2026 — two years that follow each other' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE schools SET current_term = $1, current_session = $2 WHERE id = $3', [term, session, req.auth.schoolId]);
    await client.query('INSERT INTO school_sessions (school_id, session) VALUES ($1, $2) ON CONFLICT DO NOTHING', [req.auth.schoolId, session]);
    await client.query('COMMIT');
    res.json(await loadAcademic(req.auth.schoolId));
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to save the current term and session' });
  } finally {
    client.release();
  }
});

module.exports = router;
