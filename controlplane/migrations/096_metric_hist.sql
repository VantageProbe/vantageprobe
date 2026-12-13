-- Counters for the Prometheus endpoint: how many runs each check made from each agent, how many failed, and how their times
-- spread over fixed buckets, for the whole run and for each phase of it (DNS, connect, TLS, waiting, download...).
--
-- They live in the database, not in the process, so they survive a restart and every replica answers a scrape with the same
-- numbers. Prometheus' rate() and histogram_quantile() then give true rates and percentiles over any window, where a gauge of
-- "the latest run" loses every run that happens between two scrapes.
CREATE TABLE metric_hist (
    check_id   uuid    NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_uuid uuid    NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    org_id     uuid    NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    measure    text    NOT NULL,          -- 'total' for the whole run, otherwise the phase
    buckets    bigint[] NOT NULL,          -- runs at or under each bound of METRIC_BOUNDS_MS (not cumulative)
    n          bigint  NOT NULL DEFAULT 0,  -- every run counted, including those over the last bound
    sum_ms     float8  NOT NULL DEFAULT 0,
    failed     bigint  NOT NULL DEFAULT 0,  -- for 'total': runs that failed
    PRIMARY KEY (check_id, agent_uuid, measure)
);
CREATE INDEX metric_hist_org ON metric_hist (org_id);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON metric_hist TO vantageprobe_app;
    ALTER TABLE metric_hist ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON metric_hist TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
