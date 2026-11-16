-- Current term + session (set by the exam office), the list of sessions, and a record of which
-- class each student is in for each session. Safe to run more than once.
-- Usage: node db/run-migration.js db/migration_academic.sql

-- One row only: what the school is working on right now.
CREATE TABLE IF NOT EXISTS academic_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  current_term VARCHAR(20) NOT NULL DEFAULT 'First Term'
    CHECK (current_term IN ('First Term', 'Second Term', 'Third Term')),
  current_session VARCHAR(20) NOT NULL DEFAULT '2025/2026'
    CHECK (current_session ~ '^[0-9]{4}/[0-9]{4}$'),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO academic_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Every session that has ever been used. The student page offers these when someone wants an old result.
CREATE TABLE IF NOT EXISTS academic_sessions (
  session VARCHAR(20) PRIMARY KEY CHECK (session ~ '^[0-9]{4}/[0-9]{4}$')
);
INSERT INTO academic_sessions (session) SELECT current_session FROM academic_settings ON CONFLICT DO NOTHING;
INSERT INTO academic_sessions (session)
  SELECT DISTINCT session FROM (
    SELECT session FROM results UNION SELECT session FROM mid_term_results UNION SELECT session FROM term_records
  ) used
  WHERE session ~ '^[0-9]{4}/[0-9]{4}$'
ON CONFLICT DO NOTHING;

-- Which class each student is in, session by session. This is what keeps old sessions correct
-- after students move up, and what the Promote tool will use.
CREATE TABLE IF NOT EXISTS enrollments (
  id SERIAL PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session VARCHAR(20) NOT NULL,
  class VARCHAR(20) NOT NULL,
  joined_term VARCHAR(20) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (student_id, session)
);
CREATE INDEX IF NOT EXISTS idx_enrollments_session_class ON enrollments(session, class);

-- Everyone already in the system is placed in the current session, in the class they are in now.
INSERT INTO enrollments (student_id, session, class, joined_term)
SELECT s.id, a.current_session, s.class, 'First Term'
FROM students s CROSS JOIN academic_settings a
ON CONFLICT (student_id, session) DO NOTHING;
