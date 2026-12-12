const express = require('express');
const router = express.Router();
const { findSchoolByCode } = require('../utils/schools');

// The school-facing pages can each be installed as their own app. The developer panel is
// deliberately NOT here: it is not part of the school's app and cannot be installed.
const APPS = {
  home:           { start: '/',                    label: 'Result Portal', short: 'Portal' },
  student:        { start: '/index.html',          label: 'Results',       short: 'Results' },
  teacher:        { start: '/teacher.html',        label: 'Teachers',      short: 'Teacher' },
  'form-teacher': { start: '/form-teacher.html',   label: 'Form Teachers', short: 'Form Teacher' },
  'exam-office':  { start: '/exam-office.html',    label: 'Exam Office',   short: 'Exam Office' },
};

const initials = (name) => String(name || '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

/**
 * GET /manifest.webmanifest?app=teacher&code=GREENFIELD
 * Tells the phone what to call the app and what to open. The name comes from the school profile,
 * so installing from the teacher page gives "<School name> Teachers".
 */
router.get('/manifest.webmanifest', async (req, res) => {
  const app = APPS[String(req.query.app || 'home')] || APPS.home;
  let schoolName = 'ResultPro';           // before a school code is known, the app is simply "ResultPro"
  try {
    const school = await findSchoolByCode(req.query.code);
    if (school) schoolName = school.name;
  } catch (err) { /* fall back to the plain name */ }

  res.set('Cache-Control', 'no-cache');
  res.type('application/manifest+json');
  res.json({
    id: app.start,                       // each page installs as its own app
    name: `${schoolName} ${app.label}`,
    short_name: `${initials(schoolName)} ${app.short}`.trim(),
    description: `${schoolName} — results and school records`,
    start_url: app.start,
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#F7F7F7',
    theme_color: '#58CC02',
    lang: 'en',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  });
});

module.exports = router;
