-- ResultPro becomes a multi-school system: one database, many schools, none able to see another.
-- Your existing school becomes School #1 and keeps every record.
-- All-or-nothing: if any step fails, nothing is changed. Safe to run more than once.
-- Usage: node db/run-migration.js db/migration_multi_school.sql

-- =====================================================================
-- 1. The schools themselves
-- =====================================================================
CREATE TABLE IF NOT EXISTS schools (
  id SERIAL PRIMARY KEY,
  code VARCHAR(20) NOT NULL,                       -- what people type at login (capital letters + digits)
  name VARCHAR(200) NOT NULL,
  email VARCHAR(200),
  address TEXT,
  phone VARCHAR(100),
  current_term VARCHAR(20) NOT NULL DEFAULT 'First Term'
    CHECK (current_term IN ('First Term', 'Second Term', 'Third Term')),
  current_session VARCHAR(20) NOT NULL DEFAULT '2025/2026'
    CHECK (current_session ~ '^[0-9]{4}/[0-9]{4}$'),
  status VARCHAR(12) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  suspended_reason TEXT,
  subscription_starts_at TIMESTAMPTZ,
  subscription_ends_at TIMESTAMPTZ,                -- NULL = no end date set (the school stays on until you suspend it)
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT schools_code_format CHECK (code ~ '^[A-Z0-9]{3,20}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS schools_code_unique ON schools (code);

-- Your existing school becomes School #1. Its code is made from the first word of its name
-- (you can change it from the developer page).
INSERT INTO schools (code, name, email, address, phone, current_term, current_session, subscription_starts_at)
SELECT
  CASE WHEN length(base.code) >= 3 THEN left(base.code, 12) ELSE 'SCHOOL1' END,
  COALESCE((SELECT name FROM school_settings WHERE id = 1), 'My School'),
  (SELECT email FROM school_settings WHERE id = 1),
  (SELECT address FROM school_settings WHERE id = 1),
  (SELECT phone FROM school_settings WHERE id = 1),
  COALESCE((SELECT current_term FROM academic_settings WHERE id = 1), 'First Term'),
  COALESCE((SELECT current_session FROM academic_settings WHERE id = 1), '2025/2026'),
  NOW()
FROM (SELECT upper(regexp_replace(split_part(COALESCE((SELECT name FROM school_settings WHERE id = 1), 'SCHOOL1'), ' ', 1), '[^A-Za-z0-9]', '', 'g')) AS code) base
WHERE NOT EXISTS (SELECT 1 FROM schools);

-- A simple history of what happened to each school's subscription.
CREATE TABLE IF NOT EXISTS subscription_events (
  id SERIAL PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  event VARCHAR(30) NOT NULL,                      -- created | extended | end_date_set | suspended | activated
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO subscription_events (school_id, event, detail)
SELECT id, 'created', 'Existing school moved into the multi-school system' FROM schools
WHERE NOT EXISTS (SELECT 1 FROM subscription_events);

-- =====================================================================
-- 2. Every record gets a school
-- =====================================================================
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'teachers', 'exam_officers', 'students', 'subjects', 'classes',
    'teacher_subjects', 'form_teacher_classes',
    'mid_term_results', 'results', 'term_records', 'fee_status', 'deadline_overrides', 'term_settings',
    'enrollments', 'result_pins', 'student_photos'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS school_id INTEGER', t);
    EXECUTE format('UPDATE %I SET school_id = (SELECT MIN(id) FROM schools) WHERE school_id IS NULL', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN school_id SET NOT NULL', t);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = t || '_school_fk') THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (school_id) REFERENCES schools(id)', t, t || '_school_fk');
    END IF;
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (school_id)', 'idx_' || t || '_school', t);
  END LOOP;
END $$;

-- Login passes: staff and students belong to a school; the developer belongs to none.
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS school_id INTEGER REFERENCES schools(id);
DELETE FROM auth_sessions;     -- everyone logs in again, now with a school code

-- The logo and the list of sessions were single-school tables; they become per-school.
CREATE TABLE IF NOT EXISTS school_logos (
  school_id INTEGER PRIMARY KEY REFERENCES schools(id),
  token TEXT UNIQUE NOT NULL,
  mime_type TEXT NOT NULL,
  data BYTEA NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO school_logos (school_id, token, mime_type, data, updated_at)
SELECT (SELECT MIN(id) FROM schools), token, mime_type, data, updated_at FROM school_logo
ON CONFLICT (school_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS school_sessions (
  school_id INTEGER NOT NULL REFERENCES schools(id),
  session VARCHAR(20) NOT NULL CHECK (session ~ '^[0-9]{4}/[0-9]{4}$'),
  PRIMARY KEY (school_id, session)
);
INSERT INTO school_sessions (school_id, session)
SELECT (SELECT MIN(id) FROM schools), session FROM academic_sessions
ON CONFLICT DO NOTHING;
INSERT INTO school_sessions (school_id, session)
SELECT id, current_session FROM schools ON CONFLICT DO NOTHING;

-- =====================================================================
-- 3. "Unique" now means unique INSIDE one school
--    (two schools can both have admission number 245, or a teacher with the same email)
-- =====================================================================
ALTER TABLE teachers DROP CONSTRAINT IF EXISTS teachers_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS teachers_school_email ON teachers (school_id, lower(email));
ALTER TABLE exam_officers DROP CONSTRAINT IF EXISTS exam_officers_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS exam_officers_school_email ON exam_officers (school_id, lower(email));
ALTER TABLE students DROP CONSTRAINT IF EXISTS students_admission_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS students_school_admission ON students (school_id, admission_no);
ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS subjects_school_name ON subjects (school_id, lower(name));
ALTER TABLE classes DROP CONSTRAINT IF EXISTS classes_name_key;
ALTER TABLE classes DROP CONSTRAINT IF EXISTS classes_level_arm_key;
CREATE UNIQUE INDEX IF NOT EXISTS classes_school_name ON classes (school_id, name);
CREATE UNIQUE INDEX IF NOT EXISTS classes_school_level_arm ON classes (school_id, level, arm);
ALTER TABLE form_teacher_classes DROP CONSTRAINT IF EXISTS form_teacher_classes_class_key;
CREATE UNIQUE INDEX IF NOT EXISTS form_teacher_classes_school_class ON form_teacher_classes (school_id, class);
ALTER TABLE term_settings DROP CONSTRAINT IF EXISTS term_settings_term_session_key;
CREATE UNIQUE INDEX IF NOT EXISTS term_settings_school_term_session ON term_settings (school_id, term, session);

-- =====================================================================
-- 4. The safety net: the database itself refuses a link between two different schools.
--    A score can only point at a student, subject or teacher of its OWN school, even if
--    the application code ever made a mistake.
-- =====================================================================
DO $$
DECLARE r RECORD; cname TEXT;
BEGIN
  -- the "same school" pairs a link can point at
  FOR r IN SELECT * FROM (VALUES ('students'), ('teachers'), ('subjects')) v(t) LOOP
    cname := r.t || '_school_id_id_unique';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = cname) THEN
      EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I UNIQUE (school_id, id)', r.t, cname);
    END IF;
  END LOOP;

  -- every link from one record to a student / subject / teacher must stay inside one school
  FOR r IN SELECT * FROM (VALUES
      ('mid_term_results',     'student_id', 'students', 'CASCADE'),
      ('mid_term_results',     'subject_id', 'subjects', 'CASCADE'),
      ('mid_term_results',     'teacher_id', 'teachers', 'NO ACTION'),
      ('results',              'student_id', 'students', 'CASCADE'),
      ('results',              'subject_id', 'subjects', 'CASCADE'),
      ('results',              'teacher_id', 'teachers', 'NO ACTION'),
      ('term_records',         'student_id', 'students', 'CASCADE'),
      ('teacher_subjects',     'teacher_id', 'teachers', 'CASCADE'),
      ('teacher_subjects',     'subject_id', 'subjects', 'CASCADE'),
      ('form_teacher_classes', 'teacher_id', 'teachers', 'CASCADE'),
      ('fee_status',           'student_id', 'students', 'CASCADE'),
      ('deadline_overrides',   'teacher_id', 'teachers', 'CASCADE'),
      ('enrollments',          'student_id', 'students', 'CASCADE'),
      ('student_photos',       'student_id', 'students', 'CASCADE'),
      ('result_pins',          'student_id', 'students', 'NO ACTION')
  ) v(child, col, parent, on_delete) LOOP
    cname := r.child || '_' || r.col || '_same_school_fk';
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = cname) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (school_id, %I) REFERENCES %I (school_id, id) ON DELETE %s',
        r.child, cname, r.col, r.parent, r.on_delete);
    END IF;
  END LOOP;
END $$;
