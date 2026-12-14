-- Check version history: every change to a check's settings is kept, so it can be compared, restored or cloned,
-- and so a change in behaviour can be lined up with the change that caused it.
CREATE TABLE check_versions (
    id         bigserial   PRIMARY KEY,
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    check_id   uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    version    int         NOT NULL,
    snapshot   jsonb       NOT NULL,                   -- everything needed to recreate the check
    changes    jsonb       NOT NULL DEFAULT '[]',      -- [{field, from, to}] against the previous version
    cause      text        NOT NULL,                   -- created, edited, paused, resumed, restored v3, ...
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (check_id, version)
);
CREATE INDEX check_versions_org_ts ON check_versions (org_id, created_at DESC);

-- Each run remembers which version of its check produced it.
ALTER TABLE runs ADD COLUMN check_version int;

-- Existing checks start at version 1, so history is never empty.
INSERT INTO check_versions (org_id, check_id, version, snapshot, cause, created_by)
SELECT c.org_id, c.id, 1,
       jsonb_build_object('name', c.name, 'slug', c.slug, 'type', c.type, 'target', c.target, 'config', c.config,
         'interval_seconds', c.interval_seconds, 'timeout_seconds', c.timeout_seconds, 'enabled', c.enabled, 'all_agents', c.all_agents, 'group_name', c.group_name,
         'agent_ids', COALESCE((SELECT jsonb_agg(ca.agent_id::text ORDER BY ca.agent_id) FROM check_agents ca WHERE ca.check_id = c.id), '[]'::jsonb),
         'sites', COALESCE((SELECT jsonb_agg(jsonb_build_object('site', s.site, 'every_agent', s.every_agent) ORDER BY s.site) FROM check_sites s WHERE s.check_id = c.id), '[]'::jsonb)),
       'baseline', 'system'
FROM checks c;
UPDATE runs r SET check_version = 1 WHERE r.check_id IS NOT NULL;

-- Team isolation, as for every table that holds team data (see 011).
DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON check_versions TO vantageprobe_app;
    GRANT USAGE, SELECT ON SEQUENCE check_versions_id_seq TO vantageprobe_app;
    ALTER TABLE check_versions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON check_versions TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
