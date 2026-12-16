-- The Promote tool: student status (active / graduated), a record of every promotion (so it can be
-- undone), and a class placement for every session that already holds a student's records.
-- All-or-nothing, and safe to run more than once.
-- Usage: node db/run-migration.js db/migration_promotion.sql

-- ---------- a student is active, has graduated, or has left ----------
ALTER TABLE students ADD COLUMN IF NOT EXISTS status VARCHAR(12) NOT NULL DEFAULT 'active';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'students_status_check') THEN
    ALTER TABLE students ADD CONSTRAINT students_status_check CHECK (status IN ('active', 'graduated', 'left'));
  END IF;
END $$;
ALTER TABLE students ADD COLUMN IF NOT EXISTS graduated_session VARCHAR(20);
CREATE INDEX IF NOT EXISTS idx_students_school_status ON students (school_id, status);

-- ---------- a record of each promotion, and of every student it moved ----------
CREATE TABLE IF NOT EXISTS promotions (
  id SERIAL PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  from_session VARCHAR(20) NOT NULL,
  to_session VARCHAR(20) NOT NULL,
  from_term VARCHAR(20) NOT NULL,
  summary JSONB NOT NULL DEFAULT '{}',
  created_classes JSONB NOT NULL DEFAULT '[]',     -- classes the promotion had to create (so undo can remove them)
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at TIMESTAMPTZ
);
-- only one live promotion into any session for a school (two clicks at once cannot both win)
CREATE UNIQUE INDEX IF NOT EXISTS promotions_one_live_per_session ON promotions (school_id, to_session) WHERE undone_at IS NULL;

CREATE TABLE IF NOT EXISTS promotion_moves (
  id SERIAL PRIMARY KEY,
  promotion_id INTEGER NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  student_id INTEGER NOT NULL,
  from_class VARCHAR(20) NOT NULL,
  to_class VARCHAR(20),                             -- empty when the student graduates
  action VARCHAR(10) NOT NULL CHECK (action IN ('promote', 'repeat', 'move', 'graduate')),
  CONSTRAINT promotion_moves_student_same_school_fk
    FOREIGN KEY (school_id, student_id) REFERENCES students (school_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_promotion_moves_promotion ON promotion_moves (promotion_id);
CREATE INDEX IF NOT EXISTS idx_promotion_moves_school ON promotion_moves (school_id);

-- ---------- history: every session that holds a student's records gets a class placement ----------
-- (so "who was in JSS1A in 2024/2025" stays answerable after students move up)
INSERT INTO enrollments (school_id, student_id, session, class, joined_term)
SELECT DISTINCT ON (u.school_id, u.student_id, u.session) u.school_id, u.student_id, u.session, u.class, 'First Term'
FROM (
  SELECT school_id, student_id, session, class FROM results
  UNION SELECT school_id, student_id, session, class FROM mid_term_results
  UNION SELECT school_id, student_id, session, class FROM term_records
) u
ORDER BY u.school_id, u.student_id, u.session, u.class
ON CONFLICT (student_id, session) DO NOTHING;

-- and every active student is placed in their school's current session
INSERT INTO enrollments (school_id, student_id, session, class, joined_term)
SELECT st.school_id, st.id, sc.current_session, st.class, 'First Term'
FROM students st JOIN schools sc ON sc.id = st.school_id
WHERE st.status = 'active'
ON CONFLICT (student_id, session) DO NOTHING;

INSERT INTO school_sessions (school_id, session)
SELECT DISTINCT school_id, session FROM enrollments ON CONFLICT DO NOTHING;
