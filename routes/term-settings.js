const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireRole } = require('../utils/auth');
const { findSchoolByCode } = require('../utils/schools');

/**
 * GET /api/term-settings?code=GREENFIELD&term=First Term&session=2025/2026
 * Public — used by the student and teacher pages to show countdowns. The school code says whose
 * deadlines to show. Returns null fields if the exam office hasn't set anything yet.
 */
router.get('/', async (req, res) => {
  const { term, session, code } = req.query;
  if (!term || !session) {
    return res.status(400).json({ error: 'term and session are required' });
  }
  try {
    const school = await findSchoolByCode(code);
    if (!school) return res.status(404).json({ error: 'School code not recognised.' });
    const { rows } = await pool.query(
      'SELECT term, session, teacher_deadline, result_release_at FROM term_settings WHERE school_id = $3 AND term = $1 AND session = $2',
      [term, session, school.id]
    );
    res.json({ settings: rows[0] || { term, session, teacher_deadline: null, result_release_at: null } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load term settings' });
  }
});

/**
 * POST /api/term-settings
 * Exam office sets/updates the deadline and release date for a term+session of THEIR school.
 * body: { term, session, teacher_deadline, result_release_at }
 * Either date can be null to clear it. Upserts — one row per school + term + session.
 */
router.post('/', requireRole('exam_officer'), async (req, res) => {
  const { term, session, teacher_deadline, result_release_at } = req.body;
  if (!term || !session) {
    return res.status(400).json({ error: 'term and session are required' });
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO term_settings (term, session, teacher_deadline, result_release_at, school_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (school_id, term, session)
       DO UPDATE SET teacher_deadline = $3, result_release_at = $4, updated_at = NOW()
       RETURNING *`,
      [term, session, teacher_deadline || null, result_release_at || null, req.auth.schoolId]
    );
    res.json({ settings: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save term settings' });
  }
});

module.exports = router;
