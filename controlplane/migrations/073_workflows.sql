-- Workflows: what happens when an alert opens or closes. A workflow is a graph of steps (call a service, look something up, branch on what came
-- back, wait, tell a channel). Each time one starts it is recorded with the result of every step, and a run that is waiting survives a restart.
CREATE TABLE workflows (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    description text,
    enabled     boolean     NOT NULL DEFAULT true,
    graph       jsonb       NOT NULL DEFAULT '{"nodes":[],"edges":[]}',
    on_state    text        NOT NULL DEFAULT 'firing' CHECK (on_state IN ('firing', 'ok', 'both')),
    rule_id     uuid        REFERENCES alert_rules (id) ON DELETE CASCADE,
    check_id    uuid        REFERENCES checks (id) ON DELETE CASCADE,
    tag         text,
    check_type  text,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, name)
);

CREATE TABLE workflow_runs (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    workflow_id uuid        NOT NULL REFERENCES workflows (id) ON DELETE CASCADE,
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    alert_key   text        NOT NULL,                     -- rule:check:agent and the state it started on, so one alert does not start a workflow twice
    trigger     text        NOT NULL,                     -- firing | ok | test
    status      text        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'waiting', 'done', 'failed')),
    started_at  timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    resume_at   timestamptz,
    queue       jsonb       NOT NULL DEFAULT '[]',        -- steps still to run
    context     jsonb       NOT NULL DEFAULT '{}',        -- the fields the steps can use, with what earlier steps returned
    steps       jsonb       NOT NULL DEFAULT '[]'         -- what each step did
);
CREATE INDEX workflow_runs_wf ON workflow_runs (workflow_id, started_at DESC);
CREATE INDEX workflow_runs_due ON workflow_runs (resume_at) WHERE status = 'waiting';
CREATE UNIQUE INDEX workflow_runs_once ON workflow_runs (workflow_id, alert_key) WHERE trigger <> 'test' AND status IN ('running', 'waiting');

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON workflows, workflow_runs TO vantageprobe_app;
    ALTER TABLE workflows ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON workflows TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE workflow_runs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON workflow_runs TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
