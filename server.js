require('dotenv').config();
const express = require('express');
const path = require('path');

const teacherRoutes = require('./routes/teacher');
const studentRoutes = require('./routes/student');
const formTeacherRoutes = require('./routes/form-teacher');
const examOfficeRoutes = require('./routes/exam-office');
const termSettingsRoutes = require('./routes/term-settings');
const developerRoutes = require('./routes/developer');
const schoolRoutes = require('./routes/school');
const academicRoutes = require('./routes/academic');
const authRoutes = require('./routes/auth');
const pwaRoutes = require('./routes/pwa');
const promotionRoutes = require('./routes/promotion');

const app = express();

// Render sits in front of the app. This makes the real visitor address and https show up correctly.
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');          // no other site may show these pages inside a frame
  res.set('Referrer-Policy', 'same-origin');
  next();
});

app.use(express.json());

// A request that changes something must come from our own pages. Browsers always say where a
// request came from; if it names another website, refuse it. (Requests that name no origin, like
// scripts and tools, carry no browser login, so they have nothing to hijack.)
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next();
  let originHost;
  try { originHost = new URL(origin).host; } catch (e) { return res.status(403).json({ error: 'Blocked request.' }); }
  const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  if (originHost !== host) return res.status(403).json({ error: 'Blocked request from another site.' });
  next();
});

app.use(pwaRoutes);
app.use(express.static('public', { index: false })); // every page, the icons, the service worker and uploaded files

app.use('/api/auth', authRoutes);
app.use('/api/teacher', teacherRoutes);
app.use('/api/student', studentRoutes);
app.use('/api/form-teacher', formTeacherRoutes);
app.use('/api/exam-office', examOfficeRoutes);
app.use('/api/term-settings', termSettingsRoutes);
app.use('/api/developer', developerRoutes);
app.use('/api/school', schoolRoutes);
app.use('/api/academic', academicRoutes);
app.use('/api/promotion', promotionRoutes);

// The homepage is the landing page (role picker). Every other page is reachable directly by name.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));

// Safety net. Express 4 does not catch errors thrown inside async handlers, and an uncaught one
// would stop the whole server for every school. Log it and keep serving instead.
process.on('unhandledRejection', (err) => console.error('Unhandled error (server kept running):', err));
process.on('uncaughtException', (err) => console.error('Uncaught error (server kept running):', err));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

const PORT = process.env.PORT || 4000;
const httpServer = app.listen(PORT, () => console.log(`ResultPro API listening on port ${PORT}`));
// A problem while STARTING (for example the port is already taken) must stop the server loudly,
// not leave a half-working process behind.
httpServer.on('error', (err) => { console.error('Could not start the server:', err.message); process.exit(1); });
