-- The team's defaults for how browser tests run: whether to keep a video and a trace, which screenshots, how long things may take, and the browser's
-- language, time zone and colour scheme. A check can override each; what a check does not say is taken from here, then from the built-in value.
-- Before, these lived in playwright.config.ts, a file to edit by hand.
CREATE TABLE browser_defaults (
    org_id     uuid        PRIMARY KEY REFERENCES orgs (id) ON DELETE CASCADE,
    settings   jsonb       NOT NULL DEFAULT '{}',
    updated_by text        NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON browser_defaults TO vantageprobe_app;
    ALTER TABLE browser_defaults ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON browser_defaults TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
