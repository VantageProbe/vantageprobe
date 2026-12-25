-- Alert rules are judged for many results at once, and telling people is separate from judging.
--
-- Judging reads the newest results of a check on one agent. The only index for that was by check, so with 50 agents finding three results
-- meant reading some 200 entries. The new index has them side by side. It costs about 0.6 seconds per million stored runs to build, during
-- which results wait (agents keep and repeat them). The index by test name, which only finds runs whose check was deleted, now holds only
-- those, so a new run costs less to store than before although there is an index more.
CREATE INDEX runs_check_agent_ts_idx ON runs (check_id, agent_uuid, ts DESC);
DROP INDEX runs_test_ts_idx;
CREATE INDEX runs_orphan_test_ts_idx ON runs (test_id, ts DESC) WHERE check_id IS NULL;

CREATE INDEX alert_state_firing ON alert_state (check_id) WHERE state = 'firing';
--   reminded_at    when the last reminder was made (last_notified is when somebody was last reached)
--   told_at        when people were told of it, if that was not when it started: at the end of a mute, say. Escalating counts from there
ALTER TABLE alert_state
  ADD COLUMN reminded_at timestamptz,
  ADD COLUMN told_at timestamptz;

-- An event is written in the same transaction as the change it is about. tell_at says that people are still to be told of it, from that
-- moment on; whoever tells them pushes it forward for as long as that takes, so an event whose teller stopped half way comes up again.
ALTER TABLE alert_events ADD COLUMN tell_at timestamptz;
CREATE INDEX alert_events_untold ON alert_events (tell_at) WHERE tell_at IS NOT NULL;

-- Notices of every kind of alert go through the outbox, and it outlives what it is about, so an incident opened elsewhere can still be
-- closed when its rule, its check or its agent is deleted.
--   alert_key      which alert: rule:check:agent, slo:<id>, measure:<id>:<group> or endpoint:<id> (what receivers get as the dedup key)
--   channel_id     where to: the channel is read again when the notice is sent, so a corrected address is used by what is still waiting
--   sending_until  it is being sent now; the next notice of the same alert to the same channel waits, so they arrive in order
--   open           it told this channel that the alert is firing, and the channel has not been told yet that it ended
--   reached        the phone numbers of a text message that have it already: sent again, it leaves them out
ALTER TABLE alert_outbox
  ALTER COLUMN rule_id DROP NOT NULL,
  ALTER COLUMN check_id DROP NOT NULL,
  ALTER COLUMN agent_id DROP NOT NULL,
  DROP CONSTRAINT alert_outbox_rule_id_fkey,
  DROP CONSTRAINT alert_outbox_check_id_fkey,
  ADD CONSTRAINT alert_outbox_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES alert_rules (id) ON DELETE SET NULL,
  ADD CONSTRAINT alert_outbox_check_id_fkey FOREIGN KEY (check_id) REFERENCES checks (id) ON DELETE SET NULL,
  ADD COLUMN alert_key text,
  ADD COLUMN channel_id uuid,
  ADD COLUMN sending_until timestamptz,
  ADD COLUMN open boolean NOT NULL DEFAULT false,
  ADD COLUMN reached text[];
CREATE INDEX alert_outbox_lane ON alert_outbox (alert_key, channel_id, id) WHERE status = 'pending';
CREATE INDEX alert_outbox_open ON alert_outbox (alert_key) WHERE open;

-- A run whose rules could not be looked at (the database was busy, say) waits here too, next to the ones that wait for their pictures (held:
-- all that are there now, and all that a server of the version before adds during an upgrade). The names are not read any more.
ALTER TABLE pending_evals
  ALTER COLUMN slug DROP NOT NULL,
  ALTER COLUMN agent_id DROP NOT NULL,
  ADD COLUMN tries int NOT NULL DEFAULT 0,
  ADD COLUMN held boolean NOT NULL DEFAULT true;
