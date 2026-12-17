-- A passed browser result of a check that compares pictures is not final until its pictures arrive: a changed picture turns it into a failure.
-- Alert rules and SLOs wait for that, so a "resolved" is never sent for a run that is about to fail. A row here is one such wait; the sweep
-- evaluates what is left after its time (the agent never uploaded the pictures).
CREATE TABLE pending_evals (
  uid        text PRIMARY KEY,
  check_id   uuid NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
  slug       text NOT NULL,
  agent_uuid uuid NOT NULL,
  agent_id   text NOT NULL,
  due_at     timestamptz NOT NULL DEFAULT now() + interval '3 minutes'
);
CREATE INDEX pending_evals_due ON pending_evals (due_at);
