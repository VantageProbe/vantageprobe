-- A notice is written here in the same transaction that changes an alert's state, then delivered. Before this, the state changed first
-- and the delivery followed, so a restart in between (or a receiver that was down) meant the team was never told, and a failed
-- "resolved" was never repeated. The worker retries what is left with a growing delay and gives up (status 'dead') after 7 tries.
-- dedup_key is rule:check:agent:state:since:channel, so the same change can never be queued twice.
CREATE TABLE alert_outbox (
  id              bigserial   PRIMARY KEY,
  dedup_key       text        NOT NULL UNIQUE,
  org_id          uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  rule_id         uuid        NOT NULL REFERENCES alert_rules (id) ON DELETE CASCADE,
  check_id        uuid        NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
  agent_id        uuid        NOT NULL,
  state           text        NOT NULL,
  reminder        boolean     NOT NULL DEFAULT false,
  since           timestamptz NOT NULL,
  channel         jsonb       NOT NULL,
  event           jsonb       NOT NULL,
  event_id        bigint,
  status          text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'dead', 'superseded')),
  attempts        int         NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX alert_outbox_due ON alert_outbox (next_attempt_at) WHERE status = 'pending';
CREATE INDEX alert_outbox_done ON alert_outbox (created_at) WHERE status <> 'pending';
CREATE INDEX alert_outbox_event ON alert_outbox (event_id) WHERE event_id IS NOT NULL;

DO $mig$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON alert_outbox TO vantageprobe_app;
    GRANT USAGE ON SEQUENCE alert_outbox_id_seq TO vantageprobe_app;
    ALTER TABLE alert_outbox ENABLE ROW LEVEL SECURITY;
    CREATE POLICY team_isolation ON alert_outbox TO vantageprobe_app USING (org_id = app_org()) WITH CHECK (org_id = app_org());
  END IF;
END
$mig$;
