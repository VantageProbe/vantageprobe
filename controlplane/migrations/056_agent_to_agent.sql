-- Agent-to-agent tests. Each team has a key that its agents use to test each other (handed to them in the heartbeat reply, so nobody copies it by hand), and each
-- agent says whether it runs the echo responder, on which port, and optionally at which address; the address the control plane sees it connect from is the default.
ALTER TABLE orgs   ADD COLUMN echo_key     text NOT NULL DEFAULT (replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
ALTER TABLE agents ADD COLUMN echo_port    integer CHECK (echo_port BETWEEN 1 AND 65535);
ALTER TABLE agents ADD COLUMN echo_address text;
ALTER TABLE agents ADD COLUMN seen_ip      text;

ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_type_check;
ALTER TABLE checks ADD CONSTRAINT checks_type_check CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute', 'ssl', 'bgp', 'api', 'ping', 'smtp', 'ftp', 'sip', 'snmp', 'perf', 'a2a', 'ssh', 'ntp', 'websocket',
  'heartbeat', 'domain', 'postgres', 'mysql', 'redis', 'mongodb'));
