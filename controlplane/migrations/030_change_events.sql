-- Things that changed: deploys, configuration changes, incidents. Shown on charts, attached to alerts, and measured for impact.
CREATE TABLE change_events (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    ts         timestamptz NOT NULL DEFAULT now(),
    kind       text        NOT NULL CHECK (kind IN ('deploy', 'config', 'incident', 'other')),
    title      text        NOT NULL,
    detail     text,
    url        text,
    check_id   uuid        REFERENCES checks (id) ON DELETE CASCADE,   -- scope: one check,
    group_name text,                                                   -- or a group,
    tag        text,                                                   -- or a tag; none of them = everything the team monitors
    created_by text        NOT NULL,
    source     text        NOT NULL DEFAULT 'ui',
    CHECK (num_nonnulls(check_id, group_name, tag) <= 1)
);
CREATE INDEX change_events_org_ts ON change_events (org_id, ts DESC);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON change_events TO vantageprobe_app;
    ALTER TABLE change_events ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON change_events TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
