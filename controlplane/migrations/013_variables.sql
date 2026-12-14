-- Variables and environments. A variable is a plain, visible value shared by checks ({{var.baseUrl}}); an environment
-- (staging, production, ...) can override it. Checks pick an environment, and any variable it does not override uses its default.
CREATE TABLE environments (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name       text        NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$'),
    position   int         NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX environments_org_name ON environments (org_id, lower(name));

CREATE TABLE variables (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name       text        NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
    env_id     uuid        REFERENCES environments (id) ON DELETE CASCADE,    -- NULL = the default value
    value      text        NOT NULL CHECK (length(value) <= 4000),
    updated_by text        NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX variables_default ON variables (org_id, name) WHERE env_id IS NULL;
CREATE UNIQUE INDEX variables_override ON variables (org_id, name, env_id) WHERE env_id IS NOT NULL;

-- Deleting an environment that checks still use is refused by the application; this keeps the column honest if it ever happens anyway.
ALTER TABLE checks ADD COLUMN environment_id uuid REFERENCES environments (id) ON DELETE SET NULL;

DO $mig$
DECLARE t text;
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    FOREACH t IN ARRAY ARRAY['environments', 'variables'] LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO vantageprobe_app', t);
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('CREATE POLICY team_isolation ON %I TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
    END LOOP;
  END IF;
END
$mig$;
