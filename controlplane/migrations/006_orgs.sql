-- Organizations (teams): each one has its own checks, agents, alerts, maintenance windows and tests repo.
-- Local users with passwords belong to orgs with a role per org.
CREATE TABLE orgs (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    slug       text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]*$'),
    name       text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO orgs (slug, name) VALUES ('main', 'Main');

-- Everything created without an explicit org lands in the oldest org (the one above on a fresh install).
CREATE FUNCTION default_org() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT id FROM orgs ORDER BY created_at, slug LIMIT 1';

CREATE TABLE users (
    id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    username      text        NOT NULL UNIQUE CHECK (username ~ '^[A-Za-z0-9][A-Za-z0-9._@-]*$'),
    password_hash text        NOT NULL,
    superadmin    boolean     NOT NULL DEFAULT false,   -- manages orgs and sees all of them
    disabled      boolean     NOT NULL DEFAULT false,
    created_at    timestamptz NOT NULL DEFAULT now(),
    last_login    timestamptz
);
CREATE TABLE org_members (
    org_id  uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role    text NOT NULL CHECK (role IN ('admin', 'viewer')),
    PRIMARY KEY (org_id, user_id)
);
CREATE TABLE sessions (
    token_hash text        PRIMARY KEY,
    user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expiry ON sessions (expires_at);

ALTER TABLE agents              ADD COLUMN org_id uuid REFERENCES orgs (id) ON DELETE CASCADE DEFAULT default_org();
ALTER TABLE checks              ADD COLUMN org_id uuid REFERENCES orgs (id) ON DELETE CASCADE DEFAULT default_org();
ALTER TABLE alert_channels      ADD COLUMN org_id uuid REFERENCES orgs (id) ON DELETE CASCADE DEFAULT default_org();
ALTER TABLE alert_rules         ADD COLUMN org_id uuid REFERENCES orgs (id) ON DELETE CASCADE DEFAULT default_org();
ALTER TABLE maintenance_windows ADD COLUMN org_id uuid REFERENCES orgs (id) ON DELETE CASCADE DEFAULT default_org();
ALTER TABLE runs                ADD COLUMN org_id uuid;
ALTER TABLE alert_events        ADD COLUMN org_id uuid DEFAULT default_org();

UPDATE agents SET org_id = default_org() WHERE org_id IS NULL;
UPDATE checks SET org_id = default_org() WHERE org_id IS NULL;
UPDATE alert_channels SET org_id = default_org() WHERE org_id IS NULL;
UPDATE alert_rules SET org_id = default_org() WHERE org_id IS NULL;
UPDATE maintenance_windows SET org_id = default_org() WHERE org_id IS NULL;
UPDATE runs r SET org_id = COALESCE((SELECT c.org_id FROM checks c WHERE c.id = r.check_id), default_org());
ALTER TABLE agents ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE checks ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE alert_channels ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE alert_rules ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE maintenance_windows ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE runs ALTER COLUMN org_id SET NOT NULL;
UPDATE alert_events SET org_id = default_org() WHERE org_id IS NULL;
ALTER TABLE alert_events ALTER COLUMN org_id SET NOT NULL;
CREATE INDEX alert_events_org_ts ON alert_events (org_id, ts DESC);

-- A run belongs to the org of its check (kept even if the check is deleted later).
CREATE FUNCTION runs_set_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS NULL THEN
    NEW.org_id := COALESCE((SELECT org_id FROM checks WHERE id = NEW.check_id), default_org());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER runs_org BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION runs_set_org();

-- Check slugs are unique per org, not globally.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_slug_key;
ALTER TABLE checks ADD CONSTRAINT checks_org_slug_key UNIQUE (org_id, slug);

CREATE INDEX checks_org_idx ON checks (org_id);
CREATE INDEX agents_org_idx ON agents (org_id);
CREATE INDEX runs_org_ts_idx ON runs (org_id, ts DESC);
