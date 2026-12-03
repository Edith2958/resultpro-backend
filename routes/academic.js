const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireRole } = require('../utils/auth');

const TERMS = ['First Term', 'Second Term', 'Third Term'];

// The current term and session, plus every session that has been used (for "see an old result").
async function loadAcademic() {
  const current = (await pool.query('SELECT current_term, current_session FROM academic_settings WHERE id = 1')).rows[0]
    || { current_term: 'First Term', current_session: '2025/2026' };
  const sessions = (await pool.query('SELECT session FROM academic_sessions ORDER BY session DESC')).rows.map((r) => r.session);
  if (!sessions.includes(current.current_session)) sessions.unshift(current.current_session);
  return { current_term: current.current_term, current_session: current.current_session, terms: TERMS, sessions };
}

/**
 * GET /api/academic
 * Public — the teacher, form teacher and student pages open on these values.
 */
router.get('/', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache');
    res.json(await loadAcademic());
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load the current term and session' });
  }
});

/**
 * PUT /api/academic
 * The exam office sets the current term and session.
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
    await client.query(
      `INSERT INTO academic_settings (id, current_term, current_session, updated_at)
       VALUES (1, $1, $2, NOW())
       ON CONFLICT (id) DO UPDATE SET current_term = $1, current_session = $2, updated_at = NOW()`,
      [term, session]
    );
    await client.query('INSERT INTO academic_sessions (session) VALUES ($1) ON CONFLICT DO NOTHING', [session]);
    await client.query('COMMIT');
    res.json(await loadAcademic());
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to save the current term and session' });
  } finally {
    client.release();
  }
});

module.exports = router;
