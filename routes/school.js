const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const pool = require('../db/pool');
const { requireRole } = require('../utils/auth');

// The logo is kept in memory just long enough to save it into the database.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 }, // 1MB — the exam office page shrinks logos before uploading
  fileFilter: (req, file, cb) => cb(null, ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)),
});

// Everything the pages need to show the school: name, contact details, and the logo link.
async function loadSchool() {
  const { rows } = await pool.query(
    `SELECT s.name, s.email, s.address, s.phone, l.token AS logo_token
     FROM school_settings s
     LEFT JOIN school_logo l ON l.id = 1
     WHERE s.id = 1`
  );
  const r = rows[0] || { name: 'My School' };
  return {
    name: r.name,
    email: r.email || '',
    address: r.address || '',
    phone: r.phone || '',
    logo_url: r.logo_token ? `/api/school/logo/${r.logo_token}` : null,
  };
}

/**
 * GET /api/school
 * Public — every page (including the login pages) uses this to show the school's name and logo.
 */
router.get('/', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache');
    res.json({ school: await loadSchool() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load school details' });
  }
});

/**
 * PUT /api/school
 * Exam office edits the school name, email, address and phone.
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
      `INSERT INTO school_settings (id, name, email, address, phone, updated_at)
       VALUES (1, $1, $2, $3, $4, NOW())
       ON CONFLICT (id)
       DO UPDATE SET name = $1, email = $2, address = $3, phone = $4, updated_at = NOW()`,
      [name, email || null, address || null, phone || null]
    );
    res.json({ school: await loadSchool() });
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
        `INSERT INTO school_logo (id, token, mime_type, data, updated_at)
         VALUES (1, $1, $2, $3, NOW())
         ON CONFLICT (id)
         DO UPDATE SET token = $1, mime_type = $2, data = $3, updated_at = NOW()`,
        [token, req.file.mimetype, req.file.buffer]
      );
      res.json({ school: await loadSchool() });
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
    await pool.query('DELETE FROM school_logo WHERE id = 1');
    res.json({ school: await loadSchool() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to remove the logo' });
  }
});

/**
 * GET /api/school/logo/:token
 * Serves the logo. The token changes with every upload, so it is safe to cache for a long time.
 */
router.get('/logo/:token', async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.token)) return res.status(404).end();
  try {
    const { rows } = await pool.query('SELECT mime_type, data FROM school_logo WHERE token = $1', [req.params.token]);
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
