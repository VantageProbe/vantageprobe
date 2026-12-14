-- UDP checks: the agent sends a message to host:port and checks the answer.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_type_check;
ALTER TABLE checks ADD CONSTRAINT checks_type_check CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute', 'ssl', 'bgp', 'api', 'ping', 'smtp', 'ftp', 'sip', 'snmp', 'perf', 'a2a', 'ssh', 'ntp', 'websocket',
  'heartbeat', 'domain', 'postgres', 'mysql', 'redis', 'mongodb', 'grpc', 'udp'));
