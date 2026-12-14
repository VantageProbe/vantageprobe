-- What the recording browser wants the person to know: a sign-in page it went through, a password a proxy or site asked for.
ALTER TABLE record_sessions ADD COLUMN IF NOT EXISTS notice jsonb;
