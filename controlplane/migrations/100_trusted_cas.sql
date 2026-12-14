-- The team's certificate store: CA certificates (or a single server's certificate) the team's agents trust, beside the
-- system's own and EXTRA_CA_CERTS on each agent. Agents fetch the set from /api/v1/agent/trust and keep it up to date, so a
-- company CA is added once here instead of on every agent's server.
CREATE TABLE trusted_cas (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    pem         text        NOT NULL,
    fingerprint text        NOT NULL,   -- SHA-256 of the certificate, hex with colons, as browsers show it
    subject     text        NOT NULL,
    issuer      text        NOT NULL,
    not_before  timestamptz NOT NULL,
    not_after   timestamptz NOT NULL,
    is_ca       boolean     NOT NULL,
    created_by  text,
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, fingerprint)
);
CREATE INDEX trusted_cas_org ON trusted_cas (org_id);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON trusted_cas TO vantageprobe_app;
    ALTER TABLE trusted_cas ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON trusted_cas TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
