-- The scheduling core of the control plane, as plain SQL (tested on PostgreSQL 16).
-- Whatever language implements the control plane runs these. Sections start with "-- name: X".

-- name: schedule
-- Run every second. Creates a job for each enabled (check, agent) pair that is due: its last job was scheduled at least
-- interval_seconds ago and it has no open job. The due pairs are read from pair_last by next_due (an index range), so the cost
-- follows what is due, not how many checks and agents exist. pair_last is kept by a trigger on jobs. Browser checks only go to
-- agents that report browser capability, and only to one that is not already running or holding a browser check, or has someone recording on it: an agent runs one at a time,
-- so the due ones go in turn (the one waiting longest first) and their start times spread out instead of landing together.
INSERT INTO jobs (check_id, agent_id)
SELECT s.check_id, s.agent_id FROM (
SELECT c.id AS check_id, a.id AS agent_id, c.type, pl.next_due,
       row_number() OVER (PARTITION BY a.id, (c.type = 'browser') ORDER BY pl.next_due, c.id) AS lane_rank
FROM pair_last pl
JOIN checks c ON c.id = pl.check_id AND c.enabled AND c.type <> 'heartbeat'
JOIN agents a ON a.id = pl.agent_id AND a.enabled AND a.org_id = c.org_id
WHERE pl.next_due <= now()
  AND (c.type <> 'browser' OR a.browser)
  AND (c.all_agents
       OR EXISTS (SELECT 1 FROM check_agents ca WHERE ca.check_id = c.id AND ca.agent_id = a.id)
       OR EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = c.id AND cs.site = a.site AND cs.every_agent))
  AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.check_id = c.id AND j.agent_id = a.id AND j.status IN ('pending', 'leased'))
  AND (c.type <> 'browser' OR NOT EXISTS (SELECT 1 FROM jobs bj JOIN checks bc ON bc.id = bj.check_id WHERE bj.agent_id = a.id AND bc.type = 'browser' AND bj.status IN ('pending', 'leased'))
   AND NOT EXISTS (SELECT 1 FROM record_sessions rs WHERE rs.agent_id = a.id AND rs.status IN ('pending', 'running') AND rs.ui_seen_at > now() - interval '2 minutes'))
) s
WHERE s.type <> 'browser' OR s.lane_rank = 1
ON CONFLICT DO NOTHING;

-- name: schedule_new
-- Run every few seconds. Starts pairs that have never run (a new check, a new agent, a changed assignment): the pairs that
-- should run (view eligible_pairs) without a pair_last row. Does the one full walk of the assignments, so it runs less often.
INSERT INTO jobs (check_id, agent_id)
SELECT s.check_id, s.agent_id FROM (
SELECT e.check_id, e.agent_id, c.type,
       row_number() OVER (PARTITION BY e.agent_id, (c.type = 'browser') ORDER BY c.created_at, c.id) AS lane_rank
FROM eligible_pairs e
JOIN checks c ON c.id = e.check_id
JOIN agents a ON a.id = e.agent_id
WHERE NOT EXISTS (SELECT 1 FROM pair_last pl WHERE pl.check_id = e.check_id AND pl.agent_id = e.agent_id)
  AND (c.type <> 'browser' OR NOT EXISTS (SELECT 1 FROM jobs bj JOIN checks bc ON bc.id = bj.check_id WHERE bj.agent_id = a.id AND bc.type = 'browser' AND bj.status IN ('pending', 'leased'))
   AND NOT EXISTS (SELECT 1 FROM record_sessions rs WHERE rs.agent_id = a.id AND rs.status IN ('pending', 'running') AND rs.ui_seen_at > now() - interval '2 minutes'))
) s
WHERE s.type <> 'browser' OR s.lane_rank = 1
ON CONFLICT DO NOTHING;

-- name: schedule_prune
-- Run with schedule_new. Forgets pairs that stopped being eligible (a removed assignment, a disabled agent or check) once they have
-- been overdue for a while, so a tick never re-reads them. If the pair becomes eligible again, schedule_new starts it.
DELETE FROM pair_last pl
WHERE pl.next_due < now() - interval '15 minutes'
  AND NOT EXISTS (SELECT 1 FROM eligible_pairs e WHERE e.check_id = pl.check_id AND e.agent_id = pl.agent_id);

-- name: schedule_sites
-- Checks aimed at a site (not "every agent at the site"): exactly one online agent per site runs each scheduled run.
-- The agent that has gone longest without running this check goes next, so load rotates; an offline agent is
-- skipped, so another one at the site takes over. The interval is counted across the whole site (check_sites.next_due,
-- kept by the trigger on jobs), and only the sites that are due are read.
INSERT INTO jobs (check_id, agent_id)
SELECT DISTINCT ON (cs.check_id, cs.site) c.id, a.id
FROM check_sites cs
JOIN checks c ON c.id = cs.check_id AND c.enabled AND c.type <> 'heartbeat'
JOIN agents a ON a.enabled AND a.org_id = c.org_id AND a.site = cs.site AND a.last_seen > now() - interval '90 seconds'
WHERE NOT cs.every_agent AND cs.next_due <= now()
  AND (c.type <> 'browser' OR (a.browser AND NOT EXISTS (SELECT 1 FROM jobs bj JOIN checks bc ON bc.id = bj.check_id WHERE bj.agent_id = a.id AND bc.type = 'browser' AND bj.status IN ('pending', 'leased'))
   AND NOT EXISTS (SELECT 1 FROM record_sessions rs WHERE rs.agent_id = a.id AND rs.status IN ('pending', 'running') AND rs.ui_seen_at > now() - interval '2 minutes')))
  AND NOT EXISTS (
        SELECT 1 FROM jobs j JOIN agents ja ON ja.id = j.agent_id
        WHERE j.check_id = c.id AND ja.site = cs.site AND j.status IN ('pending', 'leased'))
ORDER BY cs.check_id, cs.site,
         (SELECT pl.last_at FROM pair_last pl WHERE pl.check_id = c.id AND pl.agent_id = a.id) NULLS FIRST, a.name
ON CONFLICT DO NOTHING;

-- name: expire
-- Run every few seconds. Frees pairs whose agent is offline or died mid-job, so scheduling resumes.
UPDATE jobs j
SET status = 'expired', finished_at = now()
FROM checks c
WHERE c.id = j.check_id
  AND j.status IN ('pending', 'leased')   -- only open jobs: lets the planner use the small partial index instead of reading the history
  AND ((j.status = 'pending' AND j.scheduled_for < now() - make_interval(secs => GREATEST(60, 3 * c.interval_seconds)))
    -- a site run waiting on an agent that has since gone offline is freed quickly so another agent at the site can take it
    OR (j.status = 'pending' AND j.scheduled_for < now() - interval '60 seconds'
        AND EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = j.check_id AND NOT cs.every_agent)
        AND EXISTS (SELECT 1 FROM agents a WHERE a.id = j.agent_id AND (a.last_seen IS NULL OR a.last_seen < now() - interval '90 seconds')))
    OR (j.status = 'leased'  AND j.lease_expires < now())
    -- a job leased to an agent that has since stopped checking in is freed after a short wait, not after its whole timeout plus a minute: until then
    -- that agent's other browser tests stay blocked. A result that arrives later is still accepted (see complete).
    OR (j.status = 'leased' AND j.leased_at < now() - interval '90 seconds'
        AND EXISTS (SELECT 1 FROM agents a WHERE a.id = j.agent_id AND (a.last_seen IS NULL OR a.last_seen < now() - interval '90 seconds'))));

-- name: lease
-- $1 = agent id, $2 = whether the agent has a free browser slot, $3 = whether it only has room for browser tests (its other slots are all
-- taken, so anything else would only wait with its lease running). Returns zero or one row; safe with many concurrent pollers.
-- A browser test stays queued (pending) while the agent is busy with another, instead of starting at the same time and slowing both.
UPDATE jobs
SET status = 'leased', leased_at = now(),
    lease_expires = now() + make_interval(secs => COALESCE(jobs.timeout_seconds, c.timeout_seconds) + 60)
FROM (SELECT j.id FROM jobs j JOIN checks c2 ON c2.id = j.check_id
      WHERE j.agent_id = $1 AND j.status = 'pending' AND ($2::boolean OR c2.type <> 'browser') AND (NOT $3::boolean OR c2.type = 'browser' OR j.manual)
      ORDER BY j.manual DESC, j.scheduled_for LIMIT 1
      FOR UPDATE OF j SKIP LOCKED) s, checks c
WHERE jobs.id = s.id AND c.id = jobs.check_id
RETURNING jobs.id AS job_id, jobs.manual, c.id AS check_id, c.slug, c.type, c.target, COALESCE(jobs.timeout_seconds, c.timeout_seconds) AS timeout_seconds, c.config, c.environment_id;

-- name: complete
-- $1 = job id, $2 = agent id. 1 row = accepted. 0 rows = unknown job, someone else's job, or a duplicate
-- (answer 404/409). An expired job still counts, so a slow agent's result is not lost.
UPDATE jobs SET status = 'done', finished_at = now()
WHERE id = $1 AND agent_id = $2 AND status IN ('leased', 'expired') AND cancelled_at IS NULL
RETURNING check_id;

-- name: agents_online
SELECT id, name, site, version, last_seen,
       (enabled AND last_seen > now() - interval '90 seconds') AS online
FROM agents ORDER BY name;
