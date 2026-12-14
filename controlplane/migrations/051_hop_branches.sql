-- When a traceroute probes several flows, a hop number can be answered by more than one router. The routers, how many flows reached each and what they saw.
ALTER TABLE hops ADD COLUMN alts jsonb;

-- Path MTU: an alert rule kind that fires when a measured path size falls below the threshold.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('consecutive_failures', 'duration_over_ms', 'dest_loss_over_pct', 'duration_anomaly',
  'proxy_loss_over_pct', 'proxy_latency_over_ms', 'proxy_jitter_over_ms', 'jitter_over_ms', 'ntp_offset_over_ms', 'lcp_over_ms', 'cls_over', 'inp_over_ms', 'path_mtu_below'));
