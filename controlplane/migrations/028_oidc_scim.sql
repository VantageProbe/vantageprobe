-- Native single sign-on (OpenID Connect) and provisioning (SCIM 2.0).
ALTER TABLE users ADD COLUMN oidc_issuer text;
ALTER TABLE users ADD COLUMN oidc_sub    text;
ALTER TABLE users ADD COLUMN external_id text;                 -- the identity provider's id for the person (SCIM externalId)
CREATE UNIQUE INDEX users_oidc_identity ON users (oidc_issuer, oidc_sub) WHERE oidc_sub IS NOT NULL;

-- Who gave someone access to a team: a person (local), the identity provider's groups claim at sign-in (oidc), or SCIM provisioning (scim).
-- Each source only ever removes what it granted, so the three can be used together.
ALTER TABLE org_members ADD COLUMN source text NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'oidc', 'scim'));

CREATE TABLE scim_tokens (
    id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    name       text        NOT NULL,
    token_hash text        NOT NULL UNIQUE,
    created_by text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used  timestamptz,
    revoked    boolean     NOT NULL DEFAULT false
);

-- Between sending someone to the identity provider and their return: the one-time values that bind the two (state, nonce, PKCE verifier).
CREATE TABLE oidc_logins (
    state_hash text        PRIMARY KEY,
    verifier   text        NOT NULL,
    nonce      text        NOT NULL,
    next       text,
    expires_at timestamptz NOT NULL
);
