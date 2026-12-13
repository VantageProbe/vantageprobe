-- Alert rule kinds for the page quality browser runs measure: the performance score falls below a limit, serious accessibility
-- problems go over a count, and the page weight or its JavaScript goes over a size in KB.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('consecutive_failures', 'duration_over_ms', 'dest_loss_over_pct', 'duration_anomaly',
  'proxy_loss_over_pct', 'proxy_latency_over_ms', 'proxy_jitter_over_ms', 'jitter_over_ms', 'ntp_offset_over_ms', 'lcp_over_ms', 'cls_over', 'inp_over_ms', 'path_mtu_below', 'hop_count_over',
  'api_completion_below', 'api_time_over_ms',
  'perf_score_below', 'a11y_issues_over', 'page_weight_over_kb', 'js_weight_over_kb'));
