-- New check types (api, ping), audit log, API tokens, email addresses and set/reset password links.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_type_check;
ALTER TABLE checks ADD CONSTRAINT checks_type_check CHECK (type IN ('http', 'tcp', 'dns', 'browser', 'traceroute', 'ssl', 'bgp', 'api', 'ping'));

-- Who did what. Rows outlive the team they belong to (org_id is not a foreign key; org_name keeps the label).
CREATE TABLE audit_log (
    id       bigserial   PRIMARY KEY,
    ts       timestamptz NOT NULL DEFAULT now(),
    org_id   uuid,
    org_name text,
    actor    text        NOT NULL,
    action   text        NOT NULL,
    target   text,
    detail   text,
    ip       text
);
CREATE INDEX audit_org_ts ON audit_log (org_id, ts DESC);
CREATE INDEX audit_ts ON audit_log (ts DESC);

CREATE TABLE api_tokens (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id     uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    name       text        NOT NULL,
    token_hash text        NOT NULL UNIQUE,
    role       text        NOT NULL CHECK (role IN ('admin', 'viewer')),
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used  timestamptz
);
CREATE INDEX api_tokens_org ON api_tokens (org_id);

ALTER TABLE users ADD COLUMN email text;
CREATE UNIQUE INDEX users_email_key ON users (lower(email)) WHERE email IS NOT NULL;

-- One-time links to set or reset a password (only the hash is stored).
CREATE TABLE password_tokens (
    token_hash text        PRIMARY KEY,
    user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    purpose    text        NOT NULL CHECK (purpose IN ('invite', 'reset')),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_tokens_user ON password_tokens (user_id);
