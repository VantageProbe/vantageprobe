-- How a recording's browser reaches sites, when the person chose it on the setup form: { pw_proxy, pw_proxy_pac, pw_proxy_bypass }.
-- NULL: the team's browser settings.
ALTER TABLE record_sessions ADD COLUMN network jsonb;
