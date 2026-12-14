-- Heartbeat (cron) checks: a URL your job calls; the check fails when the call does not come. Plus the check types added next to it:
-- domain expiry and database checks.
ALTER TABLE checks ADD COLUMN ping_token    text UNIQUE;
ALTER TABLE checks ADD COLUMN hb_last_ping  timestamptz;
ALTER TABLE checks ADD COLUMN hb_last_miss  timestamptz;
ALTER TABLE checks ADD COLUMN hb_started_at timestamptz;
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_type_check;
ALTER TABLE checks ADD CONSTRAINT checks_type_check CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute', 'ssl', 'bgp', 'api', 'ping', 'smtp', 'ftp', 'sip', 'snmp', 'perf', 'ssh', 'ntp', 'websocket',
  'heartbeat', 'domain', 'postgres', 'mysql', 'redis', 'mongodb'));

-- Results that arrive by themselves (a heartbeat) need an owner for alert state and rollups. Each team gets one hidden, disabled, tokenless
-- "agent" for that; it is never scheduled and never shown in lists.
ALTER TABLE agents ADD COLUMN system boolean NOT NULL DEFAULT false;
