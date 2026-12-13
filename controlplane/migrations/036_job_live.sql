-- What a person sees while an on-demand browser run is in progress: the steps so far and the latest small picture of the page.
-- Rows live for the length of the run (they are deleted when the result arrives) and are swept after an hour if one is ever left behind.
CREATE TABLE job_live (
    job_id     bigint      PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    updated_at timestamptz NOT NULL DEFAULT now(),
    steps      jsonb,
    frame      bytea,
    frame_at   timestamptz
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON job_live TO vantageprobe_app;
    ALTER TABLE job_live ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON job_live TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
