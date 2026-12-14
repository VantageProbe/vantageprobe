-- A flush is the control plane asking a recording browser to record what it is holding (the last field typed in, which the person never left) and to say when it has.
-- flush_asked counts the requests; flushed is the newest one the agent reported done, which is after every step recorded before it was reported.
ALTER TABLE record_sessions ADD COLUMN flush_asked int NOT NULL DEFAULT 0;
ALTER TABLE record_sessions ADD COLUMN flushed int NOT NULL DEFAULT 0;
