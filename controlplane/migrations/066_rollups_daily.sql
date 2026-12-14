-- Daily rollups: built from the hourly rows once a day is over, so the hourly rows can be dropped after a few
-- months while multi-year trends stay. One row per check, agent and UTC day. dur_p95_ms is the highest hourly
-- p95 of the day (an upper bound; a true daily p95 cannot be rebuilt from hourly ones).
CREATE TABLE run_rollups_daily (
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    check_id    uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_uuid  uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    day         date        NOT NULL,
    runs        int         NOT NULL,
    passed      int         NOT NULL,
    flaky       int         NOT NULL DEFAULT 0,
    dur_avg_ms  int,
    dur_p95_ms  int,
    dur_max_ms  int,
    PRIMARY KEY (check_id, agent_uuid, day)
);
CREATE INDEX run_rollups_daily_org_day ON run_rollups_daily (org_id, day);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON run_rollups_daily TO vantageprobe_app;
    ALTER TABLE run_rollups_daily ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON run_rollups_daily TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
