-- Inboxes for codes sent by text message or email during a browser test (two-step sign-in). An SMS or email provider posts each message to the
-- inbox's secret address; a test step reads the newest code from it. Messages are kept for an hour at most: they exist to be read once.
CREATE TABLE message_inboxes (
    org_id      uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    name        text        NOT NULL,
    token       text        NOT NULL UNIQUE,
    created_by  text        NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, name)
);

CREATE TABLE inbox_messages (
    id          bigserial   PRIMARY KEY,
    org_id      uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
    inbox       text        NOT NULL,
    sender      text        NOT NULL DEFAULT '',
    subject     text        NOT NULL DEFAULT '',
    body        text        NOT NULL DEFAULT '',
    received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inbox_messages_lookup ON inbox_messages (org_id, inbox, id DESC);

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON message_inboxes, inbox_messages TO vantageprobe_app;
    GRANT USAGE, SELECT ON SEQUENCE inbox_messages_id_seq TO vantageprobe_app;
    ALTER TABLE message_inboxes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE inbox_messages ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON message_inboxes TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
    CREATE POLICY team_isolation ON inbox_messages TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
