-- The country a router's address is registered in (from the same Team Cymru answer as its network), kept with the cached address
-- details and with each hop of a path.
ALTER TABLE ip_info ADD COLUMN IF NOT EXISTS country text;
ALTER TABLE hops ADD COLUMN IF NOT EXISTS country text;

-- An alert rule kind that fires when the path to the destination has more hops than a limit.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('consecutive_failures', 'duration_over_ms', 'dest_loss_over_pct', 'duration_anomaly',
  'proxy_loss_over_pct', 'proxy_latency_over_ms', 'proxy_jitter_over_ms', 'jitter_over_ms', 'ntp_offset_over_ms', 'lcp_over_ms', 'cls_over', 'inp_over_ms', 'path_mtu_below', 'hop_count_over'));
