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
 * The exam office sets the current TERM for THEIR school. (The session only changes through the
 * Promote students wizard.)
 * body: { term: 'Second Term' }
 */
router.put('/', requireRole('exam_officer'), async (req, res) => {
  const term = String(req.body.term || '').trim();
  if (!TERMS.includes(term)) {
    return res.status(400).json({ error: 'Term must be First Term, Second Term or Third Term' });
  }
  try {
    const current = (await pool.query('SELECT current_session FROM schools WHERE id = $1', [req.auth.schoolId])).rows[0];
    // The session is NOT typed in by hand: changing it moves every student up a class, which only
    // the "Promote students" wizard does safely. Sending the current session back is fine.
    const sent = req.body.session === undefined ? current.current_session : String(req.body.session).replace(/\s+/g, '').replace('-', '/');
    if (sent !== current.current_session) {
      return res.status(400).json({ error: `The session is ${current.current_session}. To start a new session, use "Promote students" — it moves every student to their new class safely.` });
    }
    await pool.query('UPDATE schools SET current_term = $1 WHERE id = $2', [term, req.auth.schoolId]);
    res.json(await loadAcademic(req.auth.schoolId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save the current term' });
  }
});

module.exports = router;
