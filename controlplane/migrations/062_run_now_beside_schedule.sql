-- Run now no longer takes over a scheduled run. A check and agent can have one open scheduled job and one open on-demand job at the same
-- time, so a person's test is never mistaken for the scheduled run (which counts toward alerts and availability) and never waits for it.
DROP INDEX IF EXISTS jobs_one_open;
CREATE UNIQUE INDEX jobs_one_open ON jobs (check_id, agent_id, manual) WHERE status IN ('pending', 'leased');

-- When a person cancelled an on-demand test. The job is closed (status 'expired', so the pair is free) and a result that still arrives for it is refused.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
