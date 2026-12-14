-- A ticket in an outside service desk that an alert is being worked in. One alert (a rule firing on a check, as seen from one agent) can have several;
-- `since` is the moment that firing began, so a ticket belongs to that incident and not to every later time the rule fires on the same check.
CREATE TABLE IF NOT EXISTS alert_tickets (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    rule_id    uuid        NOT NULL REFERENCES alert_rules (id) ON DELETE CASCADE,
    check_id   uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    agent_id   uuid        NOT NULL,
    since      timestamptz NOT NULL,
    ref        text        NOT NULL,
    url        text,
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alert_tickets_alert ON alert_tickets (rule_id, check_id, agent_id, since);
CREATE INDEX IF NOT EXISTS alert_tickets_check ON alert_tickets (check_id);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON alert_tickets TO vantageprobe_app;
    ALTER TABLE alert_tickets ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS team_isolation ON alert_tickets;
    CREATE POLICY team_isolation ON alert_tickets TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END $$;
