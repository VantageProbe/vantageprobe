-- Shareable snapshots of a check, and subscribers to a status page's incidents.
CREATE TABLE snapshots (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    token_hash text        NOT NULL UNIQUE,
    title      text        NOT NULL,
    check_id   uuid        REFERENCES checks (id) ON DELETE SET NULL,
    payload    jsonb       NOT NULL,           -- frozen when it was created: later changes to the check do not alter what was shared
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    revoked    boolean     NOT NULL DEFAULT false,
    views      int         NOT NULL DEFAULT 0,
    last_viewed timestamptz
);
CREATE INDEX snapshots_org ON snapshots (org_id, created_at DESC);

CREATE TABLE status_subscribers (
    id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    page_id        uuid        NOT NULL REFERENCES status_pages (id) ON DELETE CASCADE,
    kind           text        NOT NULL CHECK (kind IN ('email', 'webhook')),
    target         text        NOT NULL,
    confirmed      boolean     NOT NULL DEFAULT false,
    confirm_token  text        NOT NULL,
    unsub_token    text        NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    confirmed_at   timestamptz,
    last_error     text
);
CREATE UNIQUE INDEX status_subscribers_target ON status_subscribers (page_id, kind, lower(target));

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON snapshots, status_subscribers TO vantageprobe_app;
    ALTER TABLE snapshots ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON snapshots TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    ALTER TABLE status_subscribers ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON status_subscribers TO vantageprobe_app USING (EXISTS (SELECT 1 FROM status_pages p WHERE p.id = status_subscribers.page_id)) WITH CHECK (EXISTS (SELECT 1 FROM status_pages p WHERE p.id = status_subscribers.page_id));
  END IF;
END
$mig$;
