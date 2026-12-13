-- Core Web Vitals beyond the paint times the table already had: layout shift (CLS) and the slowest interaction (INP).
ALTER TABLE page_perf ADD COLUMN cls    numeric;
ALTER TABLE page_perf ADD COLUMN inp_ms int;

-- Alert rules on the vitals.
ALTER TABLE alert_rules DROP CONSTRAINT IF EXISTS alert_rules_kind_check;
ALTER TABLE alert_rules ADD CONSTRAINT alert_rules_kind_check CHECK (kind IN ('consecutive_failures', 'duration_over_ms', 'dest_loss_over_pct', 'duration_anomaly',
  'proxy_loss_over_pct', 'proxy_latency_over_ms', 'proxy_jitter_over_ms', 'jitter_over_ms', 'ntp_offset_over_ms', 'lcp_over_ms', 'cls_over', 'inp_over_ms'));
