-- Email alert channels, and webhooks signed with a team secret.
ALTER TABLE alert_channels DROP CONSTRAINT IF EXISTS alert_channels_kind_check;
ALTER TABLE alert_channels ADD CONSTRAINT alert_channels_kind_check CHECK (kind IN ('webhook', 'slack', 'email'));
-- For kind=email, url holds the recipients (comma separated). sign_secret names a team secret used to sign webhook bodies.
ALTER TABLE alert_channels ADD COLUMN sign_secret text;
