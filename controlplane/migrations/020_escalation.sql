-- Escalation: if a firing alert is still unacknowledged after N minutes, tell a second channel once.
ALTER TABLE alert_rules ADD COLUMN escalate_channel_id uuid REFERENCES alert_channels (id) ON DELETE SET NULL;
ALTER TABLE alert_rules ADD COLUMN escalate_after_minutes int CHECK (escalate_after_minutes IS NULL OR escalate_after_minutes BETWEEN 5 AND 10080);
ALTER TABLE alert_state ADD COLUMN escalated_at timestamptz;
