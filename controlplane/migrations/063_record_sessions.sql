-- Recording a browser test inside VantageProbe. A person picks an agent and a page; the agent opens it in a browser and sends a picture of it
-- about five times a second; what the person clicks and types in that picture is passed back to the browser, and the steps it recorded
-- appear next to it. Both sides only call the control plane, so a session works across any firewall an agent already crosses.
CREATE TABLE record_sessions (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    agent_id    uuid NOT NULL REFERENCES agents (id) ON DELETE CASCADE,
    created_by  text NOT NULL,
    start_url   text NOT NULL,
    -- pending: waiting for the agent to pick it up; running; ended: finished by the person, idle, or over its time; failed: the browser could not start
    status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'ended', 'failed')),
    error       text,
    width       integer NOT NULL DEFAULT 1280,
    height      integer NOT NULL DEFAULT 720,
    frame       bytea,
    frame_seq   integer NOT NULL DEFAULT 0,
    page_url    text,
    page_title  text,
    steps       jsonb NOT NULL DEFAULT '[]',
    -- a drop-down the person opened in the page: its options and where it is, so the page can draw the list the browser would not show
    choice      jsonb,
    -- the last time the person's page asked about it: a session nobody is watching ends by itself
    ui_seen_at  timestamptz NOT NULL DEFAULT now(),
    created_at  timestamptz NOT NULL DEFAULT now(),
    ended_at    timestamptz
);
CREATE INDEX record_sessions_agent ON record_sessions (agent_id) WHERE status IN ('pending', 'running');
CREATE INDEX record_sessions_org ON record_sessions (org_id, created_at DESC);

-- What the person did in the picture, waiting for the agent to replay it. Removed as the agent takes it, and with the session.
CREATE TABLE record_inputs (
    id          bigserial PRIMARY KEY,
    org_id      uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    session_id  uuid NOT NULL REFERENCES record_sessions (id) ON DELETE CASCADE,
    event       jsonb NOT NULL
);
CREATE INDEX record_inputs_session ON record_inputs (session_id, id);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON record_sessions, record_inputs TO vantageprobe_app;
    GRANT USAGE, SELECT ON SEQUENCE record_inputs_id_seq TO vantageprobe_app;
    ALTER TABLE record_sessions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON record_sessions TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE record_inputs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON record_inputs TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
