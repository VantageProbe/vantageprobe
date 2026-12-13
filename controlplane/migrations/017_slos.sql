-- Service level objectives with error budgets and burn-rate alerts.
CREATE TABLE slos (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name        text        NOT NULL,
    check_id    uuid        REFERENCES checks (id) ON DELETE CASCADE,   -- scope: one check,
    group_name  text,                                                   -- or a group,
    tag         text,                                                   -- or a tag; none of them = every check
    objective   numeric     NOT NULL CHECK (objective > 0 AND objective < 100),   -- percent of runs that should pass
    window_days int         NOT NULL CHECK (window_days BETWEEN 1 AND 90),
    channel_id  uuid        REFERENCES alert_channels (id) ON DELETE SET NULL,
    enabled     boolean     NOT NULL DEFAULT true,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(check_id, group_name, tag) <= 1)
);
CREATE UNIQUE INDEX slos_name ON slos (org_id, lower(name));

CREATE TABLE slo_state (
    slo_id uuid        PRIMARY KEY REFERENCES slos (id) ON DELETE CASCADE,
    level  text        NOT NULL CHECK (level IN ('ok', 'slow', 'fast')),
    since  timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON slos, slo_state TO vantageprobe_app;
    ALTER TABLE slos ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON slos TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE slo_state ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON slo_state TO vantageprobe_app USING (EXISTS (SELECT 1 FROM slos p WHERE p.id = slo_state.slo_id)) WITH CHECK (EXISTS (SELECT 1 FROM slos p WHERE p.id = slo_state.slo_id));
  END IF;
END
$mig$;
