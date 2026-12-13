-- What storage holds over time, so the Storage page can show growth, forecast when a cap will be reached and warn early.
-- Written by the hourly retention pass: one row per team and day for evidence, one per day for the whole site.
ALTER TABLE orgs ADD COLUMN evidence_quota_gb numeric(10, 2);   -- null = no per-team limit; over it, that team's oldest evidence goes first

CREATE TABLE storage_usage (
    org_id         uuid   NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    day            date   NOT NULL,
    evidence_bytes bigint NOT NULL,
    evidence_runs  int    NOT NULL,
    PRIMARY KEY (org_id, day)
);

CREATE TABLE storage_site (
    day              date PRIMARY KEY,
    evidence_bytes   bigint NOT NULL,
    evidence_runs    int    NOT NULL,
    db_bytes         bigint,
    disk_free_bytes  bigint,         -- the evidence folder's disk; null for an object store
    disk_total_bytes bigint,
    orphan_runs      int    NOT NULL DEFAULT 0,   -- evidence folders no run row points to
    orphan_bytes     bigint NOT NULL DEFAULT 0,
    missing_evidence int    NOT NULL DEFAULT 0,   -- recent runs that say they have a report, but the store has nothing for them
    taken_at         timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON storage_usage, storage_site TO vantageprobe_app;
    ALTER TABLE storage_usage ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON storage_usage TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
