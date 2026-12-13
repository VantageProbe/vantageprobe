-- The team/time index carries the columns the summary pages count and rank by (check, agent, status, time taken,
-- retries, maintenance, manual, site), so the overview, dashboards, SLA report, incidents and the runs summary read
-- the index alone instead of every wide run row; runs are rarely updated after they are written, so their pages stay all-visible to vacuum.
-- It replaces the plain team/time index, and with the uid index gone a run writes one index entry fewer than before.
-- runs_uid_idx goes: the primary key (uid, ts) already finds a run by uid.
-- Building the index holds writes to runs for its duration (seconds per million runs): run it in a quiet period on a large table.
CREATE INDEX runs_org_ts_cover_idx ON runs (org_id, ts DESC)
  INCLUDE (check_id, agent_uuid, status, duration_ms, retry, maintenance, manual, agent_site);
DROP INDEX IF EXISTS runs_org_ts_idx;
DROP INDEX IF EXISTS runs_uid_idx;
