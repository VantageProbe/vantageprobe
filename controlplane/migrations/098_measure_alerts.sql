-- Alerts on a measure (any Explore question over the last few minutes, against a limit, per group when split) and on a
-- network (loss starting at one network on several checks at once). The leader evaluates them every minute; a state row
-- exists while a group is over its limit.
CREATE TABLE measure_alerts (
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name           text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    kind           text        NOT NULL DEFAULT 'measure' CHECK (kind IN ('measure', 'network')),
    query          text        NOT NULL DEFAULT '',
    op             text        NOT NULL DEFAULT 'above' CHECK (op IN ('above', 'below')),
    threshold      double precision NOT NULL,
    window_minutes int         NOT NULL DEFAULT 15 CHECK (window_minutes BETWEEN 5 AND 1440),
    min_samples    int         NOT NULL DEFAULT 3 CHECK (min_samples BETWEEN 1 AND 100000),
    asn            bigint,
    severity       text        NOT NULL DEFAULT 'warning' CHECK (severity IN ('critical', 'error', 'warning', 'info')),
    channel_id     uuid        REFERENCES alert_channels (id) ON DELETE SET NULL,
    enabled        boolean     NOT NULL DEFAULT true,
    created_by     text,
    created_at     timestamptz NOT NULL DEFAULT now(),
    last_eval      timestamptz,
    last_error     text,
    UNIQUE (org_id, name)
);

CREATE TABLE measure_alert_state (
    alert_id uuid        NOT NULL REFERENCES measure_alerts (id) ON DELETE CASCADE,
    org_id   uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    key      text        NOT NULL,
    label    text        NOT NULL DEFAULT '',
    value    double precision,
    since    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (alert_id, key)
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON measure_alerts, measure_alert_state TO vantageprobe_app;
    ALTER TABLE measure_alerts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE measure_alert_state ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON measure_alerts TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    CREATE POLICY team_isolation ON measure_alert_state TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
