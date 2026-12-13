-- The connection to a language model, per team: where it is, which model, and the name of the team secret that holds its key. Off until an admin
-- turns it on, because what is sent (failure details, a question about the checks) leaves the installation.
CREATE TABLE ai_settings (
    org_id     uuid        PRIMARY KEY REFERENCES orgs (id) ON DELETE CASCADE,
    enabled    boolean     NOT NULL DEFAULT false,
    endpoint   text        NOT NULL DEFAULT '',
    model      text        NOT NULL DEFAULT '',
    key_secret text        NOT NULL DEFAULT '',
    assistant  boolean     NOT NULL DEFAULT true,
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ai_settings TO vantageprobe_app;
    ALTER TABLE ai_settings ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON ai_settings TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
