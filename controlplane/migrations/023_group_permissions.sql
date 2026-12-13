-- Per-group access: a team member can be limited to some groups ("folders") of checks.
-- Someone with no rows here sees everything their role allows, as before.
CREATE TABLE member_groups (
    org_id     uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    group_name text NOT NULL,
    PRIMARY KEY (org_id, user_id, group_name)
);

-- The groups the current request may see, set next to app.org_id; NULL means unrestricted.
CREATE FUNCTION app_groups() RETURNS text[] LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN nullif(current_setting('app.groups', true), '') IS NULL THEN NULL
              ELSE ARRAY(SELECT jsonb_array_elements_text(current_setting('app.groups')::jsonb)) END
$$;

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON member_groups TO vantageprobe_app;
    ALTER TABLE member_groups ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON member_groups TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());

    -- Checks outside the request's groups do not exist for it, and neither do their runs.
    DROP POLICY team_isolation ON checks;
    CREATE POLICY team_isolation ON checks TO vantageprobe_app
      USING (org_id = app_org() AND (app_groups() IS NULL OR group_name = ANY (app_groups())))
      WITH CHECK (org_id = app_org() AND (app_groups() IS NULL OR group_name = ANY (app_groups())));
    DROP POLICY team_isolation ON runs;
    CREATE POLICY team_isolation ON runs TO vantageprobe_app
      USING (org_id = app_org() AND (app_groups() IS NULL OR EXISTS (SELECT 1 FROM checks c WHERE c.id = runs.check_id)))
      WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
