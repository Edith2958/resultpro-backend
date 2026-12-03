-- Login sessions. When someone logs in, the server hands their browser a random pass and keeps
-- only a scrambled copy of it here. Logging out, resetting a password, or deleting an account
-- ends the pass immediately.
-- Safe to run more than once.
-- Usage: node db/run-migration.js db/migration_sessions_and_pin_format.sql

CREATE TABLE IF NOT EXISTS auth_sessions (
  id SERIAL PRIMARY KEY,
  token_hash CHAR(64) UNIQUE NOT NULL,          -- the pass itself is never stored, only this scrambled copy
  role VARCHAR(20) NOT NULL,                    -- teacher | exam_officer | developer | student
  user_id INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(role, user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);

-- PINs are now letters and digits mixed, with no dash (for example K7M2QX9TB4).
-- PINs you already made, like 482-193-627, lose the dash and keep working — students may
-- still type the dash, it is ignored.
UPDATE result_pins SET code = upper(regexp_replace(code, '[^A-Za-z0-9]', '', 'g'))
WHERE code <> upper(regexp_replace(code, '[^A-Za-z0-9]', '', 'g'));
