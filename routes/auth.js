const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { ROLES, loadSession, endSession } = require('../utils/auth');
const { publicProfile } = require('../utils/schools');

/**
 * GET /api/auth/me?role=teacher|exam_officer|developer|student
 * Who is logged in on this browser? The pages ask this when they open, so a refresh keeps you logged in.
 * Always answers 200 — { user: null } means "nobody", so a logged-out visit makes no red errors.
 */
router.get('/me', async (req, res) => {
  const role = String(req.query.role || '');
  if (!ROLES[role]) return res.status(400).json({ error: 'Unknown role' });
  try {
    res.set('Cache-Control', 'no-store');
    const session = await loadSession(req, res, role);
    if (!session) return res.json({ user: null });
    if (session.schoolProblem) return res.json({ user: null, school_inactive: true, error: session.schoolProblem });

    if (role === 'developer') {
      const { rows } = await pool.query('SELECT id, name, email FROM developer_admins WHERE id = $1', [session.userId]);
      return res.json({ user: rows[0] || null });
    }
    const columns = role === 'student'
      ? 'id, name, surname, first_name, middle_name, admission_no, class, photo_url'
      : 'id, name, email';
    const { rows } = await pool.query(`SELECT ${columns} FROM ${ROLES[role].table} WHERE id = $1 AND school_id = $2`, [session.userId, session.schoolId]);
    const school = await publicProfile(session.schoolId);
    res.json({ user: rows[0] || null, school: school ? { code: school.code, name: school.name } : null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not check your login.' });
  }
});

/**
 * POST /api/auth/logout   body: { role }
 * Ends the pass for that role on this browser.
 */
router.post('/logout', async (req, res) => {
  const role = String((req.body && req.body.role) || '');
  if (!ROLES[role]) return res.status(400).json({ error: 'Unknown role' });
  try {
    await endSession(req, res, role);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Logout failed' });
  }
});

module.exports = router;
