-- Named proxy settings a team defines once and checks refer to by name ("@corp"), so a proxy that
-- changes is changed in one place.
CREATE TABLE proxy_profiles (
    org_id      uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name        text        NOT NULL,
    url         text        NOT NULL,
    updated_by  text,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, name)
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON proxy_profiles TO vantageprobe_app;
    ALTER TABLE proxy_profiles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON proxy_profiles TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
