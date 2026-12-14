-- smtp, ftp, sip, snmp and perf (agent-to-agent voice and bandwidth) checks.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_type_check;
ALTER TABLE checks ADD CONSTRAINT checks_type_check CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute', 'ssl', 'bgp', 'api', 'ping', 'smtp', 'ftp', 'sip', 'snmp', 'perf'));
