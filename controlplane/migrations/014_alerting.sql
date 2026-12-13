-- Better alerting: more channels, message templates, error filter, re-notify, acknowledge and mute.
ALTER TABLE alert_channels DROP CONSTRAINT IF EXISTS alert_channels_kind_check;
ALTER TABLE alert_channels ADD CONSTRAINT alert_channels_kind_check CHECK (kind IN ('webhook', 'slack', 'email', 'pagerduty', 'opsgenie', 'teams'));

ALTER TABLE alert_rules ADD COLUMN message_template text;
ALTER TABLE alert_rules ADD COLUMN error_contains   text;
ALTER TABLE alert_rules ADD COLUMN renotify_minutes int CHECK (renotify_minutes IS NULL OR renotify_minutes BETWEEN 5 AND 10080);
ALTER TABLE alert_rules ADD COLUMN muted_until      timestamptz;
ALTER TABLE alert_rules ADD COLUMN severity         text NOT NULL DEFAULT 'critical' CHECK (severity IN ('critical', 'error', 'warning', 'info'));

ALTER TABLE alert_state ADD COLUMN acked_by      text;
ALTER TABLE alert_state ADD COLUMN acked_at      timestamptz;
ALTER TABLE alert_state ADD COLUMN last_notified timestamptz;
