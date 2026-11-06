-- 1) Split student names into surname / first name / middle name.
-- 2) Add the school profile (name, email, address, phone) and logo, editable by the exam office.
-- Safe to run more than once.
-- Usage: node db/run-migration.js db/migration_names_and_school.sql

-- ---------- Student names ----------
ALTER TABLE students ADD COLUMN IF NOT EXISTS surname VARCHAR(100);
ALTER TABLE students ADD COLUMN IF NOT EXISTS first_name VARCHAR(100);
ALTER TABLE students ADD COLUMN IF NOT EXISTS middle_name VARCHAR(100);

-- "name" stays as the full name shown on results and lists, always written surname first
-- ("Johnson Amaka Grace") so lists sort by surname. This keeps it in step automatically,
-- whoever changes the three name fields.
CREATE OR REPLACE FUNCTION students_set_full_name() RETURNS trigger AS $$
BEGIN
  IF NEW.surname IS NOT NULL THEN
    NEW.name := concat_ws(' ',
      NULLIF(trim(NEW.surname), ''),
      NULLIF(trim(NEW.first_name), ''),
      NULLIF(trim(NEW.middle_name), ''));
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_students_full_name ON students;
CREATE TRIGGER trg_students_full_name
  BEFORE INSERT OR UPDATE OF surname, first_name, middle_name ON students
  FOR EACH ROW EXECUTE FUNCTION students_set_full_name();

-- Split the students you already have. The old names were typed "First Last", so:
-- last word = surname, first word = first name, anything in between = middle name.
-- Check the list on the exam office page afterwards and fix any that came out wrong.
UPDATE students st SET
  surname     = s.words[array_length(s.words, 1)],
  first_name  = CASE WHEN array_length(s.words, 1) > 1 THEN s.words[1] ELSE '' END,
  middle_name = CASE WHEN array_length(s.words, 1) > 2
                     THEN array_to_string(s.words[2:array_length(s.words, 1) - 1], ' ')
                     ELSE NULL END
FROM (SELECT id, regexp_split_to_array(trim(name), '\s+') AS words FROM students WHERE surname IS NULL) s
WHERE st.id = s.id;

ALTER TABLE students ALTER COLUMN surname SET NOT NULL;
ALTER TABLE students ALTER COLUMN first_name SET NOT NULL;

-- ---------- School profile + logo ----------
CREATE TABLE IF NOT EXISTS school_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),  -- only ever one row
  name VARCHAR(200) NOT NULL,
  email VARCHAR(200),
  address TEXT,
  phone VARCHAR(100),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO school_settings (id, name) VALUES (1, 'Greenfield Secondary School') ON CONFLICT (id) DO NOTHING;

-- The logo lives in the database too, so it survives redeploys (same reason as student photos).
CREATE TABLE IF NOT EXISTS school_logo (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  token TEXT UNIQUE NOT NULL,
  mime_type TEXT NOT NULL,
  data BYTEA NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
