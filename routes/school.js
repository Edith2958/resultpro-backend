const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const pool = require('../db/pool');
const { requireRole } = require('../utils/auth');
const { findSchoolByCode, accessProblem, publicProfile } = require('../utils/schools');

// The logo is kept in memory just long enough to save it into the database.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 }, // 1MB — the exam office page shrinks logos before uploading
  fileFilter: (req, file, cb) => cb(null, ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)),
});

/**
 * GET /api/school?code=GREENFIELD
 * Public — the pages use this to show a school's name and logo once someone has typed its code.
 * Says only whether the school is open for business, never why.
 */
router.get('/', async (req, res) => {
  try {
    const school = await findSchoolByCode(req.query.code);
    if (!school) return res.status(404).json({ error: 'School code not recognised.' });
    res.set('Cache-Control', 'no-cache');
    res.json({ school: await publicProfile(school.id), accessible: accessProblem(school) === null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load school details' });
  }
});

/**
 * GET /api/school/mine
 * The exam officer's own school, including how long the subscription has left.
 */
router.get('/mine', requireRole('exam_officer'), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT status, subscription_starts_at, subscription_ends_at FROM schools WHERE id = $1',
      [req.auth.schoolId]
    );
    const sub = rows[0];
    const daysLeft = sub.subscription_ends_at
      ? Math.ceil((new Date(sub.subscription_ends_at) - new Date()) / 86400000)
      : null;
    res.set('Cache-Control', 'no-store');
    res.json({
      school: await publicProfile(req.auth.schoolId),
      subscription: { status: sub.status, starts_at: sub.subscription_starts_at, ends_at: sub.subscription_ends_at, days_left: daysLeft },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load school details' });
  }
});

/**
 * PUT /api/school
 * Exam office edits their school's name, email, address and phone.
 * body: { name, email, address, phone }
 */
router.put('/', requireRole('exam_officer'), async (req, res) => {
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = clean(req.body.name).replace(/\s+/g, ' ');
  const email = clean(req.body.email);
  // Line breaks become ", " — but a comma already at the end of the line isn't doubled.
  const address = clean(req.body.address).replace(/,?\s*\n\s*/g, ', ');
  const phone = clean(req.body.phone);

  if (!name) return res.status(400).json({ error: 'The school name cannot be empty' });
  if (name.length > 120) return res.status(400).json({ error: 'The school name must be at most 120 characters' });
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    return res.status(400).json({ error: 'That email address does not look right' });
  }
  if (address.length > 250) return res.status(400).json({ error: 'The address must be at most 250 characters' });
  if (phone.length > 60) return res.status(400).json({ error: 'The phone number must be at most 60 characters' });

  try {
    await pool.query(
      'UPDATE schools SET name = $1, email = $2, address = $3, phone = $4 WHERE id = $5',
      [name, email || null, address || null, phone || null, req.auth.schoolId]
    );
    res.json({ school: await publicProfile(req.auth.schoolId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save school details' });
  }
});

/**
 * POST /api/school/logo
 * multipart/form-data with one file field named "logo" (PNG, JPG or WEBP, max 1MB).
 */
router.post(
  '/logo',
  requireRole('exam_officer'),
  (req, res, next) => {
    upload.single('logo')(req, res, (err) => {
      if (err) {
        const tooBig = err.code === 'LIMIT_FILE_SIZE';
        return res.status(400).json({ error: tooBig ? 'That logo is too large (max 1MB).' : 'Upload failed. Please try again.' });
      }
      next();
    });
  },
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ error: 'No logo received, or the file type is not supported (use PNG, JPG or WEBP).' });
    }
    try {
      // A new random token on every upload, so browsers never show an old cached logo.
      const token = crypto.randomBytes(16).toString('hex');
      await pool.query(
        `INSERT INTO school_logos (school_id, token, mime_type, data, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (school_id)
         DO UPDATE SET token = $2, mime_type = $3, data = $4, updated_at = NOW()`,
        [req.auth.schoolId, token, req.file.mimetype, req.file.buffer]
      );
      res.json({ school: await publicProfile(req.auth.schoolId) });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to save the logo' });
    }
  }
);

/**
 * DELETE /api/school/logo
 * Removes the logo; the pages go back to showing the school's initials.
 */
router.delete('/logo', requireRole('exam_officer'), async (req, res) => {
  try {
    await pool.query('DELETE FROM school_logos WHERE school_id = $1', [req.auth.schoolId]);
    res.json({ school: await publicProfile(req.auth.schoolId) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to remove the logo' });
  }
});

/**
 * GET /api/school/logo/:token
 * Serves a logo. The token is random, unguessable, and changes with every upload,
 * so it is safe to cache for a long time.
 */
router.get('/logo/:token', async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.token)) return res.status(404).end();
  try {
    const { rows } = await pool.query(
      'SELECT mime_type, data FROM school_logos WHERE token = $1 /* school-scope-ok: looked up by the unguessable logo token */',
      [req.params.token]
    );
    if (rows.length === 0) return res.status(404).end();
    res.set('Content-Type', rows[0].mime_type);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(rows[0].data);
  } catch (err) {
    console.error(err);
    res.status(500).end();
  }
});

module.exports = router;
