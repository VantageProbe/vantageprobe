-- What an alert knows about itself, so its page can say more than "firing": which run tripped it, what was measured, who acknowledged it and
-- why, and which channels were told. Rules can also reach several channels and apply to a tag or a kind of check, not just one check or all.
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS rule_id uuid;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS check_id uuid;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS agent_id uuid;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS run_uid text;
ALTER TABLE alert_events ADD COLUMN IF NOT EXISTS detail jsonb;
CREATE INDEX IF NOT EXISTS alert_events_key ON alert_events (rule_id, check_id, ts DESC);

ALTER TABLE alert_state ADD COLUMN IF NOT EXISTS ack_note text;
ALTER TABLE alert_state ADD COLUMN IF NOT EXISTS fired_run_uid text;
ALTER TABLE alert_state ADD COLUMN IF NOT EXISTS reading text;

ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS tag text;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS check_type text;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE alert_rules ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS alert_rule_channels (
    rule_id    uuid NOT NULL REFERENCES alert_rules (id) ON DELETE CASCADE,
    channel_id uuid NOT NULL REFERENCES alert_channels (id) ON DELETE CASCADE,
    PRIMARY KEY (rule_id, channel_id)
);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON alert_rule_channels TO vantageprobe_app;
    ALTER TABLE alert_rule_channels ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS team_isolation ON alert_rule_channels;
    CREATE POLICY team_isolation ON alert_rule_channels TO vantageprobe_app USING (EXISTS (SELECT 1 FROM alert_rules r WHERE r.id = alert_rule_channels.rule_id)) WITH CHECK (EXISTS (SELECT 1 FROM alert_rules r WHERE r.id = alert_rule_channels.rule_id));
  END IF;
END $$;
