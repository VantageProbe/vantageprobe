-- New check types (ssl, bgp) and check groups.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_type_check;
ALTER TABLE checks ADD CONSTRAINT checks_type_check CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute', 'ssl', 'bgp'));
ALTER TABLE checks ADD COLUMN IF NOT EXISTS group_name text;
CREATE INDEX IF NOT EXISTS checks_group_idx ON checks (group_name);
