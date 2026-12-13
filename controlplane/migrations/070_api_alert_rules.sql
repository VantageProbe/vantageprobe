-- Alert rule kinds for API checks: the share of steps that passed falls below a limit, and the whole flow takes longer than a limit.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('consecutive_failures', 'duration_over_ms', 'dest_loss_over_pct', 'duration_anomaly',
  'proxy_loss_over_pct', 'proxy_latency_over_ms', 'proxy_jitter_over_ms', 'jitter_over_ms', 'ntp_offset_over_ms', 'lcp_over_ms', 'cls_over', 'inp_over_ms', 'path_mtu_below', 'hop_count_over',
  'api_completion_below', 'api_time_over_ms'));
