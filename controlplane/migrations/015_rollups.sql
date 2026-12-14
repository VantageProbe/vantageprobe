-- Hourly rollups: raw runs are kept for RUN_RETENTION_DAYS, these small rows far longer, so long-range trends and
-- availability outlive the raw data. One row per check, agent and hour.
CREATE TABLE run_rollups (
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    check_id    uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_uuid  uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    hour        timestamptz NOT NULL,
    runs        int         NOT NULL,
    passed      int         NOT NULL,
    flaky       int         NOT NULL DEFAULT 0,     -- passed only after a retry
    dur_avg_ms  int,
    dur_p95_ms  int,
    dur_max_ms  int,
    PRIMARY KEY (check_id, agent_uuid, hour)
);
CREATE INDEX run_rollups_org_hour ON run_rollups (org_id, hour);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON run_rollups TO vantageprobe_app;
    ALTER TABLE run_rollups ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON run_rollups TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
