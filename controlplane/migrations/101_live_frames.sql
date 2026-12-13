-- The latest picture of a page that someone is watching: a recording in progress (rec:<session>) or a live run (job:<id>).
-- A picture arrives several times a second and is worthless a moment later, so it is kept in an UNLOGGED table: it is never
-- written to the write-ahead log, never sent to a standby and never part of a point-in-time backup, and after a crash the
-- table is simply empty. Before this, each picture rewrote the whole recording row (its steps and results with it) in a
-- logged table. The old columns (record_sessions.frame, job_live.frame) are emptied here and no longer written; they are
-- dropped in a later release, so a replica still running the previous version during a rolling upgrade keeps working.
CREATE UNLOGGED TABLE live_frames (
    key    text        PRIMARY KEY CHECK (key ~ '^(rec|job):[0-9a-f-]{1,40}$'),
    org_id uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    seq    bigint      NOT NULL DEFAULT 1,
    frame  bytea       NOT NULL,
    at     timestamptz NOT NULL DEFAULT now()
) WITH (autovacuum_vacuum_scale_factor = 0, autovacuum_vacuum_threshold = 500);
CREATE INDEX live_frames_at ON live_frames (at);

UPDATE record_sessions SET frame = NULL WHERE frame IS NOT NULL;
UPDATE job_live SET frame = NULL WHERE frame IS NOT NULL;

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON live_frames TO vantageprobe_app;
    ALTER TABLE live_frames ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON live_frames TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
