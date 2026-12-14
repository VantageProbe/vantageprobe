-- Audit events pushed to a receiver outside VantageProbe (AUDIT_STREAM_URL), and the heads of the chain sent there as anchors.
-- One cursor row: the last event the receiver has. It lives in the database so a restart or a new leader carries on where the
-- last one stopped, and nothing is sent twice or skipped while the receiver is down.
CREATE TABLE audit_stream (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  target text NOT NULL,             -- where the events go, without credentials; a new target starts again from the first event
  last_id bigint NOT NULL DEFAULT 0,
  last_ok timestamptz,
  last_error text,
  failing_since timestamptz
);

-- Every chain head sent out. The copy that proves something is the receiver's; this one says what was sent and when.
CREATE TABLE audit_anchors (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  event_id bigint NOT NULL,
  hash text NOT NULL,
  checked bigint NOT NULL,          -- events verified since the anchor before it
  target text NOT NULL
);
CREATE INDEX audit_anchors_ts ON audit_anchors (ts DESC);
