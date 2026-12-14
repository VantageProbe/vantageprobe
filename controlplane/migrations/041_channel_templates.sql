-- Alert channels: what a channel sends is now written down (templates, headers, authentication), and text messages are a channel kind.
-- A channel with no settings keeps sending exactly what it always did.
ALTER TABLE alert_channels ADD COLUMN settings jsonb;
ALTER TABLE alert_channels DROP CONSTRAINT IF EXISTS alert_channels_kind_check;
ALTER TABLE alert_channels ADD CONSTRAINT alert_channels_kind_check CHECK (kind IN ('webhook', 'slack', 'email', 'pagerduty', 'opsgenie', 'teams', 'sms'));
