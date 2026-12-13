-- Visual comparison of browser screenshots.
--
-- The first picture a check takes under a name becomes the baseline for that check, agent and name (agents render fonts and layout a little
-- differently, so each is compared with its own). Later pictures are compared with it, and the result is kept per run.
CREATE TABLE visual_baselines (
    id         bigserial   PRIMARY KEY,
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    check_id   uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_uuid uuid        NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    name       text        NOT NULL,
    png        bytea       NOT NULL,
    width      integer     NOT NULL,
    height     integer     NOT NULL,
    source_run text,                                  -- the run the picture came from
    created_at timestamptz NOT NULL DEFAULT now(),
    accepted_by text,                                 -- who replaced it, when it was not the first one
    UNIQUE (check_id, agent_uuid, name)
);
CREATE INDEX visual_baselines_org ON visual_baselines (org_id);

-- No foreign key to runs: the runs table is partitioned by month and its old months are dropped whole (see partitions.ts, which clears this table too).
CREATE TABLE visual_results (
    run_uid     text        NOT NULL,
    name        text        NOT NULL,
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    check_id    uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    status      text        NOT NULL CHECK (status IN ('new', 'match', 'diff', 'size', 'skipped')),
    diff_pct    real,
    changed_px  integer,
    width       integer,
    height      integer,
    base_width  integer,
    base_height integer,
    tolerance   real,
    baseline_id bigint,
    shot        text,                                 -- the picture, relative to the run's evidence
    diff        text,                                 -- the picture of what changed, when something did
    note        text,
    PRIMARY KEY (run_uid, name)
);
CREATE INDEX visual_results_check ON visual_results (check_id, run_uid);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON visual_baselines, visual_results TO vantageprobe_app;
    GRANT USAGE ON SEQUENCE visual_baselines_id_seq TO vantageprobe_app;
    ALTER TABLE visual_baselines ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON visual_baselines TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE visual_results ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON visual_results TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
