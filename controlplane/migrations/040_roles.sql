-- Roles: what each person in a team may see and change, chosen per team. Admin and Viewer exist in every team and cannot be edited or
-- deleted; everything else is the team's own. A member's role is the slug of one of these.
CREATE TABLE roles (
    id          uuid        NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    slug        text        NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    description text        NOT NULL DEFAULT '',
    permissions text[]      NOT NULL DEFAULT '{}',          -- permission keys; '*' = everything, now and in the future
    builtin     boolean     NOT NULL DEFAULT false,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, slug)
);

-- Every team gets the two built-in roles, whichever way it is created.
CREATE FUNCTION add_builtin_roles() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $f$
BEGIN
  INSERT INTO roles (org_id, slug, name, description, permissions, builtin) VALUES
    (NEW.id, 'admin',  'Admin',  'Everything, including people, roles, API tokens and secrets', ARRAY['*'], true),
    (NEW.id, 'viewer', 'Viewer', 'Sees checks, results, alerts, agents and configuration; changes nothing',
      ARRAY['checks.view','alerts.view','agents.view','endpoints.view','tests.view','variables.view','maintenance.view','slos.view','statuspages.view','snapshots.view','changes.view'], true)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END $f$;
CREATE TRIGGER orgs_builtin_roles AFTER INSERT ON orgs FOR EACH ROW EXECUTE FUNCTION add_builtin_roles();

INSERT INTO roles (org_id, slug, name, description, permissions, builtin)
SELECT o.id, 'admin', 'Admin', 'Everything, including people, roles, API tokens and secrets', ARRAY['*'], true FROM orgs o ON CONFLICT DO NOTHING;
INSERT INTO roles (org_id, slug, name, description, permissions, builtin)
SELECT o.id, 'viewer', 'Viewer', 'Sees checks, results, alerts, agents and configuration; changes nothing',
  ARRAY['checks.view','alerts.view','agents.view','endpoints.view','tests.view','variables.view','maintenance.view','slos.view','statuspages.view','snapshots.view','changes.view'], true FROM orgs o ON CONFLICT DO NOTHING;

ALTER TABLE org_members DROP CONSTRAINT IF EXISTS org_members_role_check;
ALTER TABLE org_members ADD CONSTRAINT org_members_role_fk FOREIGN KEY (org_id, role) REFERENCES roles (org_id, slug) ON UPDATE CASCADE ON DELETE RESTRICT;

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON roles TO vantageprobe_app;
    ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON roles TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
