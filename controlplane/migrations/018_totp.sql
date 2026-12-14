-- Two-factor sign-in (TOTP) for local accounts.
ALTER TABLE users ADD COLUMN totp_secret    text;                 -- encrypted with SECRETS_KEY
ALTER TABLE users ADD COLUMN totp_enabled   boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN totp_recovery  text[]  NOT NULL DEFAULT '{}';   -- sha256 of unused recovery codes
ALTER TABLE users ADD COLUMN totp_last_step bigint;               -- a code can be used once

-- Between the password and the code: a short-lived, single-purpose token.
CREATE TABLE login_challenges (
    token_hash text        PRIMARY KEY,
    user_id    uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    next       text,
    tries      int         NOT NULL DEFAULT 0,
    expires_at timestamptz NOT NULL
);
