const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { hashPassword, passwordProblem } = require('../utils/passwords');
const { staffLoginHandler, requireRole, endAllSessionsFor } = require('../utils/auth');
const multer = require('multer');
const XLSX = require('xlsx');

// Memory storage — we only need to parse the uploaded file, never save it to disk.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

/**
 * POST /api/exam-office/login
 * Email + password, checked against the scrambled (bcrypt) password stored for that account.
 * On success the browser is given a private login pass (see utils/auth.js). Too many wrong
 * tries pauses logins for a while.
 * body: { email, password }
 */
router.post('/login', staffLoginHandler('exam_officer', 'officer'));

// Everything below this line needs a valid login as 'exam_officer'.
router.use(requireRole('exam_officer'));

// Every id that arrives from a page is checked against the logged-in school before it is used.
// An id from another school is treated exactly like an id that does not exist.
const OWNED_TABLES = ['students', 'teachers', 'subjects', 'classes'];
async function ownedByThisSchool(table, id, schoolId) {
  if (!OWNED_TABLES.includes(table)) throw new Error('Unknown table');
  if (!Number.isInteger(Number(id))) return false;
  const { rows } = await pool.query(`SELECT 1 FROM ${table} WHERE id = $1 AND school_id = $2`, [Number(id), schoolId]);
  return rows.length > 0;
}

// Turns a foreign-key-violation error into a friendly message instead of a raw crash.
function friendlyDeleteError(err, whatYoureDeleting) {
  if (err.code === '23503') {
    return `Can't delete this ${whatYoureDeleting} — it's already linked to existing records (scores, assignments, etc). Remove those first.`;
  }
  return `Failed to delete ${whatYoureDeleting}`;
}

/* ---------------------------- FEE STATUS ---------------------------- */

/**
 * GET /api/exam-office/fee-status?term=&session=&class=&search=&page=&pageSize=
 * Lists students with their clearance status for a term+session. Students with
 * no fee_status row are shown as cleared=true (the default). Same search/filter/
 * pagination pattern as the students list, since this needs to scale too.
 */
router.get('/fee-status', async (req, res) => {
  const { term, session, class: className, search, page = 1, pageSize = 25 } = req.query;
  if (!term || !session) {
    return res.status(400).json({ error: 'term and session are required' });
  }

  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  // The students who were in the school THAT session, with the class they were in then.
  const params = [req.auth.schoolId, session];
  const conditions = ['s.school_id = $1'];

  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(s.name ILIKE $${params.length} OR s.admission_no ILIKE $${params.length})`);
  }
  if (className) {
    params.push(className);
    conditions.push(`e.class = $${params.length}`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const placed = `JOIN enrollments e ON e.student_id = s.id AND e.school_id = s.school_id AND e.session = $2`;

  try {
    const countRes = await pool.query(`SELECT COUNT(*) FROM students s ${placed} ${whereClause} /* school-scope-ok: whereClause always starts with school_id = $1 */`, params);
    const total = Number(countRes.rows[0].count);

    params.push(term, limit, offset);
    const { rows } = await pool.query(
      `SELECT s.id, s.name, s.admission_no, e.class AS class,
              COALESCE(f.cleared, true) AS cleared
       FROM students s
       ${placed}
       LEFT JOIN fee_status f
         ON f.student_id = s.id AND f.school_id = s.school_id AND f.term = $${params.length - 2} AND f.session = $2
       ${whereClause}
       ORDER BY e.class ASC, s.name ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ students: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load fee status' });
  }
});

/**
 * POST /api/exam-office/fee-status
 * Sets (or clears) a student's fee status for a term+session.
 * body: { student_id, term, session, cleared }
 */
router.post('/fee-status', async (req, res) => {
  const { student_id, term, session, cleared } = req.body;
  if (!student_id || !term || !session || typeof cleared !== 'boolean') {
    return res.status(400).json({ error: 'student_id, term, session and cleared (true/false) are required' });
  }
  try {
    if (!(await ownedByThisSchool('students', student_id, req.auth.schoolId))) {
      return res.status(404).json({ error: 'Student not found' });
    }
    const { rows } = await pool.query(
      `INSERT INTO fee_status (student_id, term, session, cleared, school_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (student_id, term, session)
       DO UPDATE SET cleared = $4, updated_at = NOW()
       RETURNING *`,
      [student_id, term, session, cleared, req.auth.schoolId]
    );
    res.json({ feeStatus: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update fee status' });
  }
});

/* ---------------------------- PINS (read-only) ---------------------------- */

/**
 * GET /api/exam-office/pins?status=&search=&page=&pageSize=
 * Read-only view of the PINs the developer has generated for this school —
 * the exam office distributes/sells these to students but can't create new ones.
 * Same filters as the developer's own PIN listing.
 */
router.get('/pins', async (req, res) => {
  const { status, search, page = 1, pageSize = 25 } = req.query;
  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const params = [req.auth.schoolId];
  const conditions = ['p.school_id = $1'];

  if (status === 'unused') conditions.push(`p.student_id IS NULL`);
  if (status === 'active') conditions.push(`p.student_id IS NOT NULL AND p.uses_count < p.max_uses`);
  if (status === 'exhausted') conditions.push(`p.uses_count >= p.max_uses`);
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(p.code ILIKE $${params.length} OR s.admission_no ILIKE $${params.length})`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const countRes = await pool.query(
      `SELECT COUNT(*) FROM result_pins p LEFT JOIN students s ON s.id = p.student_id AND s.school_id = p.school_id ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0].count);

    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT p.id, p.code, p.max_uses, p.uses_count, p.created_at, p.first_used_at,
              s.name AS student_name, s.admission_no AS student_admission_no
       FROM result_pins p
       LEFT JOIN students s ON s.id = p.student_id AND s.school_id = p.school_id
       ${whereClause}
       ORDER BY p.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ pins: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load PINs' });
  }
});

/* ---------------------------- DEADLINE OVERRIDES ---------------------------- */

/**
 * GET /api/exam-office/deadline-overrides?term=&session=
 * Lists teachers currently granted an extension past the general deadline.
 */
router.get('/deadline-overrides', async (req, res) => {
  const { term, session } = req.query;
  if (!term || !session) {
    return res.status(400).json({ error: 'term and session are required' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT d.id, d.class, t.id AS teacher_id, t.name AS teacher_name
       FROM deadline_overrides d
       JOIN teachers t ON t.id = d.teacher_id AND t.school_id = d.school_id
       WHERE d.school_id = $3 AND d.term = $1 AND d.session = $2
       ORDER BY d.class ASC, t.name ASC`,
      [term, session, req.auth.schoolId]
    );
    res.json({ overrides: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load deadline overrides' });
  }
});

/**
 * POST /api/exam-office/deadline-overrides
 * Grants a specific teacher permission to keep submitting for one class, past the deadline.
 * body: { teacher_id, class, term, session }
 */
router.post('/deadline-overrides', async (req, res) => {
  const { teacher_id, class: className, term, session } = req.body;
  if (!teacher_id || !className || !term || !session) {
    return res.status(400).json({ error: 'teacher_id, class, term and session are required' });
  }
  try {
    if (!(await ownedByThisSchool('teachers', teacher_id, req.auth.schoolId))) {
      return res.status(404).json({ error: 'Teacher not found' });
    }
    const { rows } = await pool.query(
      `INSERT INTO deadline_overrides (teacher_id, class, term, session, school_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (teacher_id, class, term, session) DO NOTHING RETURNING *`,
      [teacher_id, className, term, session, req.auth.schoolId]
    );
    res.json({ override: rows[0] || { already_granted: true } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to grant extension' });
  }
});

/**
 * DELETE /api/exam-office/deadline-overrides/:id
 * Revokes a previously granted extension.
 */
router.delete('/deadline-overrides/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM deadline_overrides WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to revoke extension' });
  }
});

/* ---------------------------- STUDENTS ---------------------------- */

/**
 * GET /api/exam-office/students
 * Supports search + class filter + pagination, since a real school can have
 * thousands of students — never load them all into one unfiltered list.
 * Query params: search (matches name or admission_no), class, page (1-based), pageSize
 */
router.get('/students', async (req, res) => {
  const { search, class: className, page = 1, pageSize = 25 } = req.query;
  const status = ['active', 'graduated', 'left', 'all'].includes(req.query.status) ? req.query.status : 'active';
  const limit = Math.min(Number(pageSize) || 25, 100); // hard ceiling so nobody can request 1M rows at once
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const params = [req.auth.schoolId];
  const conditions = ['school_id = $1'];
  if (status !== 'all') { params.push(status); conditions.push(`status = $${params.length}`); }

  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(name ILIKE $${params.length} OR admission_no ILIKE $${params.length})`);
  }
  if (className) {
    params.push(className);
    conditions.push(`class = $${params.length}`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const countRes = await pool.query(`SELECT COUNT(*) FROM students ${whereClause} /* school-scope-ok: whereClause always starts with school_id = $1 */`, params);
    const total = Number(countRes.rows[0].count);

    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT * FROM students ${whereClause} /* school-scope-ok: whereClause always starts with school_id = $1 */ ORDER BY class ASC, name ASC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ students: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load students' });
  }
});

// ---- Student names: surname + first name (required), middle name (optional) ----
const NAME_MAX = 100;
const tidy = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '');
// The full name shown on results and lists is always surname first: "Johnson Amaka Grace".
const fullName = (surname, first, middle) => [surname, first, middle].filter(Boolean).join(' ');

// What the school is working on right now — set on the exam office's "Term & session" tab.
async function getCurrentAcademic(db, schoolId) {
  const { rows } = await db.query('SELECT current_term, current_session FROM schools WHERE id = $1', [schoolId]);
  return rows[0] || { current_term: 'First Term', current_session: '2025/2026' };
}

// Places a student in a class for a session. If they are already placed in that session
// (for example the class is being corrected), the class is updated instead.
async function enrollStudent(db, schoolId, studentId, session, className, term) {
  await db.query(
    `INSERT INTO enrollments (student_id, session, class, joined_term, school_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (student_id, session) DO UPDATE SET class = EXCLUDED.class`,
    [studentId, session, className, term, schoolId]
  );
}

router.post('/students', async (req, res) => {
  const surname = tidy(req.body.surname);
  const firstName = tidy(req.body.first_name);
  const middleName = tidy(req.body.middle_name);
  const admissionNo = tidy(req.body.admission_no);
  const className = req.body.class;

  if (!surname || !firstName || !admissionNo || !className) {
    return res.status(400).json({ error: 'Surname, first name, admission number and class are required' });
  }
  if ([surname, firstName, middleName].some((n) => n.length > NAME_MAX)) {
    return res.status(400).json({ error: `Each name must be at most ${NAME_MAX} characters` });
  }
  // The student and their place in the current session are saved together, or not at all.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const acad = await getCurrentAcademic(client, req.auth.schoolId);
    const { rows } = await client.query(
      `INSERT INTO students (name, surname, first_name, middle_name, admission_no, class, school_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [fullName(surname, firstName, middleName), surname, firstName, middleName || null, admissionNo, className, req.auth.schoolId]
    );
    await enrollStudent(client, req.auth.schoolId, rows[0].id, acad.current_session, className, acad.current_term);
    await client.query('COMMIT');
    res.json({ student: rows[0], enrolled: { term: acad.current_term, session: acad.current_session } });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(400).json({ error: 'A student with that admission number already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add student' });
  } finally {
    client.release();
  }
});

router.delete('/students/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM students WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'student') });
  }
});

/**
 * PUT /api/exam-office/students/:id
 * Edit a student's names, admission number, or class without deleting/re-adding them.
 * body: { surname, first_name, middle_name, admission_no, class } — send only what is changing.
 * Sending middle_name as '' clears it. Surname and first name can't be emptied.
 */
router.put('/students/:id', async (req, res) => {
  const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
  const surname = has('surname') ? tidy(req.body.surname) : null;
  const firstName = has('first_name') ? tidy(req.body.first_name) : null;
  const middleName = has('middle_name') ? tidy(req.body.middle_name) : null;
  const admissionNo = has('admission_no') ? tidy(req.body.admission_no) : null;
  const className = req.body.class || null;

  if (has('surname') && !surname) return res.status(400).json({ error: 'Surname cannot be empty' });
  if (has('first_name') && !firstName) return res.status(400).json({ error: 'First name cannot be empty' });
  if (has('admission_no') && !admissionNo) return res.status(400).json({ error: 'Admission number cannot be empty' });
  if (![surname, firstName, middleName, admissionNo, className].some((v) => v !== null)) {
    return res.status(400).json({ error: 'Nothing to update' });
  }
  if ([surname, firstName, middleName].some((n) => n && n.length > NAME_MAX)) {
    return res.status(400).json({ error: `Each name must be at most ${NAME_MAX} characters` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The full "name" is rebuilt by the database from the three parts, so it can't drift out of step.
    const { rows } = await client.query(
      `UPDATE students SET
         surname      = COALESCE($1, surname),
         first_name   = COALESCE($2, first_name),
         middle_name  = CASE WHEN $3::boolean THEN NULLIF($4, '') ELSE middle_name END,
         admission_no = COALESCE($5, admission_no),
         class        = COALESCE($6, class)
       WHERE id = $7 AND school_id = $8
       RETURNING *`,
      [surname, firstName, has('middle_name'), middleName, admissionNo, className, req.params.id, req.auth.schoolId]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Student not found' });
    }
    // Moving a student to another class changes where they sit in the current session too.
    if (className) {
      const acad = await getCurrentAcademic(client, req.auth.schoolId);
      await enrollStudent(client, req.auth.schoolId, rows[0].id, acad.current_session, className, acad.current_term);
    }
    await client.query('COMMIT');
    res.json({ student: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(400).json({ error: 'A student with that admission number already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to update student' });
  } finally {
    client.release();
  }
});

/**
 * POST /api/exam-office/students/bulk-import
 * Upload an Excel (.xlsx) or CSV file with columns Surname, First Name, Middle Name (optional), Admission No, Class.
 * Each row is inserted independently, so one bad row doesn't block the rest —
 * the response reports exactly which rows succeeded, skipped, or failed and why.
 */
router.post('/students/bulk-import', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file received. Upload an .xlsx or .csv file.' });
  }

  let rows;
  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(firstSheet, { defval: '' });
  } catch (err) {
    return res.status(400).json({ error: 'Could not read that file. Make sure it is a valid .xlsx or .csv file.' });
  }

  if (rows.length === 0) {
    return res.status(400).json({ error: 'The file has no rows to import.' });
  }

  // Match column headers flexibly — case/spacing shouldn't matter to the person uploading.
  const normalize = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  function extractField(row, candidates) {
    const keys = Object.keys(row);
    for (const key of keys) {
      if (candidates.includes(normalize(key))) return String(row[key]).trim();
    }
    return '';
  }

  // The file must have the new name columns. A single "Name" column is refused on purpose:
  // guessing which word is the surname would put students in with the wrong surname,
  // and they could not log in.
  const headers = Object.keys(rows[0]).map(normalize);
  const SURNAME_COLS = ['surname', 'lastname', 'familyname'];
  const FIRST_COLS = ['firstname', 'givenname'];
  const MIDDLE_COLS = ['middlename', 'othernames', 'othername'];
  const hasCol = (cols) => headers.some((h) => cols.includes(h));
  if (!hasCol(SURNAME_COLS) || !hasCol(FIRST_COLS)) {
    return res.status(400).json({
      error: 'The file needs these columns: Surname, First Name, Middle Name (optional), Admission No, Class. ' +
             'A single "Name" column is no longer accepted.',
    });
  }

  const results = { inserted: 0, skipped: [] };
  const client = await pool.connect();
  try {
  const acad = await getCurrentAcademic(client, req.auth.schoolId);
  results.enrolled = { term: acad.current_term, session: acad.current_session };

  for (let i = 0; i < rows.length; i++) {
    const rowNum = i + 2; // +2 accounts for the header row and 1-based row numbering, matches what they'd see in Excel
    const row = rows[i];
    const surname = tidy(extractField(row, SURNAME_COLS));
    const firstName = tidy(extractField(row, FIRST_COLS));
    const middleName = tidy(extractField(row, MIDDLE_COLS));
    const admissionNo = tidy(extractField(row, ['admissionno', 'admno', 'admissionnumber']));
    const className = extractField(row, ['class']);

    if (!surname || !firstName || !admissionNo || !className) {
      results.skipped.push({ row: rowNum, reason: 'Missing surname, first name, admission number, or class' });
      continue;
    }
    if ([surname, firstName, middleName].some((n) => n.length > NAME_MAX)) {
      results.skipped.push({ row: rowNum, reason: `A name is longer than ${NAME_MAX} characters` });
      continue;
    }

    // Each row is its own all-or-nothing save, so one bad row never blocks the rest.
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO students (name, surname, first_name, middle_name, admission_no, class, school_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [fullName(surname, firstName, middleName), surname, firstName, middleName || null, admissionNo, className, req.auth.schoolId]
      );
      await enrollStudent(client, req.auth.schoolId, inserted.rows[0].id, acad.current_session, className, acad.current_term);
      await client.query('COMMIT');
      results.inserted++;
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23505') {
        results.skipped.push({ row: rowNum, reason: `Admission number "${admissionNo}" already exists` });
      } else {
        results.skipped.push({ row: rowNum, reason: 'Could not save this row' });
      }
    }
  }

  res.json(results);
  } finally {
    client.release();
  }
});

/* ---------------------------- SUBJECTS ---------------------------- */

router.get('/subjects', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM subjects WHERE school_id = $1 ORDER BY name ASC', [req.auth.schoolId]);
    res.json({ subjects: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load subjects' });
  }
});

router.post('/subjects', async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const { rows } = await pool.query(
      'INSERT INTO subjects (name, school_id) VALUES ($1, $2) RETURNING *',
      [name.trim(), req.auth.schoolId]
    );
    res.json({ subject: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That subject already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add subject' });
  }
});

router.delete('/subjects/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM subjects WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'subject') });
  }
});

/* ---------------------------- TEACHERS ---------------------------- */

router.get('/teachers', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, name, email, created_at FROM teachers WHERE school_id = $1 ORDER BY name ASC', [req.auth.schoolId]);
    res.json({ teachers: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load teachers' });
  }
});

router.post('/teachers', async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'name, email and password are required' });
  }
  const problem = passwordProblem(password);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const { rows } = await pool.query(
      'INSERT INTO teachers (name, email, password_hash, school_id) VALUES ($1, $2, $3, $4) RETURNING id, name, email',
      [name.trim(), email.trim(), await hashPassword(password), req.auth.schoolId]
    );
    res.json({ teacher: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'A teacher with that email already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add teacher' });
  }
});

/**
 * POST /api/exam-office/teachers/:id/reset-password
 * Sets a new password for a teacher who has forgotten theirs. Passwords are scrambled in the
 * database, so nobody can look the old one up — resetting is the only way.
 * body: { password }
 */
router.post('/teachers/:id/reset-password', async (req, res) => {
  const { password } = req.body;
  const problem = passwordProblem(password);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const { rowCount } = await pool.query(
      'UPDATE teachers SET password_hash = $1 WHERE id = $2 AND school_id = $3',
      [await hashPassword(password), req.params.id, req.auth.schoolId]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Teacher not found' });
    // Anyone logged in with the old password is logged out everywhere.
    await endAllSessionsFor('teacher', Number(req.params.id), req.auth.schoolId);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

router.delete('/teachers/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM teachers WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'teacher') });
  }
});

/* ---------------------------- CLASSES ---------------------------- */

const VALID_LEVELS = ['JSS1', 'JSS2', 'JSS3', 'SS1', 'SS2', 'SS3'];
const VALID_ARMS = ['A', 'B', 'C', 'D', 'E'];

router.get('/classes', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM classes WHERE school_id = $1 ORDER BY level ASC, arm ASC', [req.auth.schoolId]);
    res.json({ classes: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load classes' });
  }
});

router.post('/classes', async (req, res) => {
  const { level, arm } = req.body;
  if (!VALID_LEVELS.includes(level) || !VALID_ARMS.includes(arm)) {
    return res.status(400).json({ error: `level must be one of ${VALID_LEVELS.join(', ')} and arm one of ${VALID_ARMS.join(', ')}` });
  }
  const name = `${level}${arm}`;
  try {
    const { rows } = await pool.query(
      'INSERT INTO classes (level, arm, name, school_id) VALUES ($1, $2, $3, $4) RETURNING *',
      [level, arm, name, req.auth.schoolId]
    );
    res.json({ class: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: `${name} already exists` });
    console.error(err);
    res.status(500).json({ error: 'Failed to add class' });
  }
});

router.delete('/classes/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM classes WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'class') });
  }
});

/* ---------------------- TEACHER-SUBJECT ASSIGNMENTS ---------------------- */

router.get('/assignments', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ts.id, ts.class, t.id AS teacher_id, t.name AS teacher_name, sub.id AS subject_id, sub.name AS subject_name
       FROM teacher_subjects ts
       JOIN teachers t ON t.id = ts.teacher_id AND t.school_id = ts.school_id
       JOIN subjects sub ON sub.id = ts.subject_id AND sub.school_id = ts.school_id
       WHERE ts.school_id = $1
       ORDER BY ts.class ASC, t.name ASC`,
      [req.auth.schoolId]
    );
    res.json({ assignments: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load assignments' });
  }
});

router.post('/assignments', async (req, res) => {
  const { teacher_id, subject_id, class: className } = req.body;
  if (!teacher_id || !subject_id || !className) {
    return res.status(400).json({ error: 'teacher_id, subject_id and class are required' });
  }
  try {
    if (!(await ownedByThisSchool('teachers', teacher_id, req.auth.schoolId)) || !(await ownedByThisSchool('subjects', subject_id, req.auth.schoolId))) {
      return res.status(404).json({ error: 'Teacher or subject not found' });
    }
    const { rows } = await pool.query(
      'INSERT INTO teacher_subjects (teacher_id, subject_id, class, school_id) VALUES ($1, $2, $3, $4) RETURNING *',
      [teacher_id, subject_id, className, req.auth.schoolId]
    );
    res.json({ assignment: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That teacher is already assigned to this subject and class' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add assignment' });
  }
});

router.delete('/assignments/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM teacher_subjects WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'assignment') });
  }
});

/* ---------------------------- FORM TEACHERS ---------------------------- */

router.get('/form-teachers', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ftc.id, ftc.class, t.id AS teacher_id, t.name AS teacher_name
       FROM form_teacher_classes ftc
       JOIN teachers t ON t.id = ftc.teacher_id AND t.school_id = ftc.school_id
       WHERE ftc.school_id = $1
       ORDER BY ftc.class ASC`,
      [req.auth.schoolId]
    );
    res.json({ formTeachers: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load form teachers' });
  }
});

router.post('/form-teachers', async (req, res) => {
  const { teacher_id, class: className } = req.body;
  if (!teacher_id || !className) {
    return res.status(400).json({ error: 'teacher_id and class are required' });
  }
  try {
    if (!(await ownedByThisSchool('teachers', teacher_id, req.auth.schoolId))) {
      return res.status(404).json({ error: 'Teacher not found' });
    }
    const { rows } = await pool.query(
      'INSERT INTO form_teacher_classes (teacher_id, class, school_id) VALUES ($1, $2, $3) RETURNING *',
      [teacher_id, className, req.auth.schoolId]
    );
    res.json({ formTeacher: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'This class already has a form teacher — remove them first' });
    console.error(err);
    res.status(500).json({ error: 'Failed to assign form teacher' });
  }
});

router.delete('/form-teachers/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM form_teacher_classes WHERE id = $1 AND school_id = $2', [req.params.id, req.auth.schoolId]);
    if (!rowCount) return res.status(404).json({ error: 'Not found' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'form teacher assignment') });
  }
});

module.exports = router;
