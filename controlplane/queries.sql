-- The scheduling core of the control plane, as plain SQL (tested on PostgreSQL 16).
-- Whatever language implements the control plane runs these. Sections start with "-- name: X".

-- name: schedule
-- Run every second. Creates a job for each enabled (check, agent) pair that is due: its last job was scheduled at least
-- interval_seconds ago and it has no open job. The due pairs are read from pair_last by next_due (an index range), so the cost
-- follows what is due, not how many checks and agents exist. pair_last is kept by a trigger on jobs. Browser checks only go to
-- agents that report browser capability, and only to one that is not already running or holding a browser check, or has someone recording on it: an agent runs one at a time,
-- so the due ones go in turn (the one waiting longest first) and their start times spread out instead of landing together.
INSERT INTO jobs (check_id, agent_id, org_id, lane)
SELECT s.check_id, s.agent_id, s.org_id, CASE s.type WHEN 'browser' THEN 'browser' ELSE 'check' END FROM (
SELECT c.id AS check_id, a.id AS agent_id, c.org_id, c.type, pl.next_due,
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
  AND (c.type <> 'browser' OR NOT EXISTS (SELECT 1 FROM jobs bj WHERE bj.agent_id = a.id AND bj.lane = 'browser' AND bj.status = 'pending')
   AND NOT EXISTS (SELECT 1 FROM jobs bj WHERE bj.agent_id = a.id AND bj.lane = 'browser' AND bj.status = 'leased')
   AND NOT EXISTS (SELECT 1 FROM record_sessions rs WHERE rs.agent_id = a.id AND rs.status IN ('pending', 'running') AND rs.ui_seen_at > now() - interval '2 minutes'))
) s
WHERE s.type <> 'browser' OR s.lane_rank = 1
ON CONFLICT DO NOTHING;

-- name: schedule_new
-- Run every few seconds. Starts pairs that have never run (a new check, a new agent, a changed assignment): the pairs that
-- should run (view eligible_pairs) without a pair_last row. Does the one full walk of the assignments, so it runs less often.
INSERT INTO jobs (check_id, agent_id, org_id, lane)
SELECT s.check_id, s.agent_id, s.org_id, CASE s.type WHEN 'browser' THEN 'browser' ELSE 'check' END FROM (
SELECT e.check_id, e.agent_id, c.org_id, c.type,
       row_number() OVER (PARTITION BY e.agent_id, (c.type = 'browser') ORDER BY c.created_at, c.id) AS lane_rank
FROM eligible_pairs e
JOIN checks c ON c.id = e.check_id
JOIN agents a ON a.id = e.agent_id
WHERE NOT EXISTS (SELECT 1 FROM pair_last pl WHERE pl.check_id = e.check_id AND pl.agent_id = e.agent_id)
  AND (c.type <> 'browser' OR NOT EXISTS (SELECT 1 FROM jobs bj WHERE bj.agent_id = a.id AND bj.lane = 'browser' AND bj.status = 'pending')
   AND NOT EXISTS (SELECT 1 FROM jobs bj WHERE bj.agent_id = a.id AND bj.lane = 'browser' AND bj.status = 'leased')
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
INSERT INTO jobs (check_id, agent_id, org_id, lane)
SELECT DISTINCT ON (cs.check_id, cs.site) c.id, a.id, c.org_id, CASE c.type WHEN 'browser' THEN 'browser' ELSE 'check' END
FROM check_sites cs
JOIN checks c ON c.id = cs.check_id AND c.enabled AND c.type <> 'heartbeat'
JOIN agents a ON a.enabled AND a.org_id = c.org_id AND a.site = cs.site AND a.last_seen > now() - interval '90 seconds'
WHERE NOT cs.every_agent AND cs.next_due <= now()
  AND (c.type <> 'browser' OR (a.browser AND NOT EXISTS (SELECT 1 FROM jobs bj WHERE bj.agent_id = a.id AND bj.lane = 'browser' AND bj.status = 'pending')
   AND NOT EXISTS (SELECT 1 FROM jobs bj WHERE bj.agent_id = a.id AND bj.lane = 'browser' AND bj.status = 'leased')
   AND NOT EXISTS (SELECT 1 FROM record_sessions rs WHERE rs.agent_id = a.id AND rs.status IN ('pending', 'running') AND rs.ui_seen_at > now() - interval '2 minutes')))
  AND NOT EXISTS (
        SELECT 1 FROM jobs j JOIN agents ja ON ja.id = j.agent_id
        WHERE j.check_id = c.id AND ja.site = cs.site AND j.status IN ('pending', 'leased'))
ORDER BY cs.check_id, cs.site,
         (SELECT pl.last_at FROM pair_last pl WHERE pl.check_id = c.id AND pl.agent_id = a.id) NULLS FIRST, a.name
ON CONFLICT DO NOTHING;

-- name: expire
-- Run every few seconds. Frees pairs whose agent is offline or died mid-job, so scheduling resumes. The two halves each read the open jobs of
-- one kind, by the index that holds only those. A job that is being handed out or answered at this moment is left alone.
WITH gone AS (
  SELECT id FROM agents WHERE last_seen IS NULL OR last_seen < now() - interval '90 seconds'
)
UPDATE jobs SET status = 'expired', finished_at = now()
 WHERE id = ANY (ARRAY(
     -- A job whose agent has stopped checking in is freed after a short wait, not after its whole timeout plus a minute: until then that agent's
     -- other browser tests stay blocked. A result that arrives later is still accepted (see complete).
     SELECT id FROM jobs
      WHERE status = 'leased' AND (lease_expires < now() OR (leased_at < now() - interval '90 seconds' AND agent_id IN (SELECT id FROM gone)))
        FOR UPDATE SKIP LOCKED)
   || ARRAY(
     -- A job nobody has asked for, for three intervals. One that any agent at the site may do goes to another as soon as its agent is gone.
     SELECT j.id FROM jobs j JOIN checks c ON c.id = j.check_id
      WHERE j.status = 'pending' AND j.scheduled_for < now() - interval '60 seconds'
        AND (j.scheduled_for < now() - make_interval(secs => 3 * c.interval_seconds)
          OR (j.agent_id IN (SELECT id FROM gone)
              AND EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = j.check_id AND NOT cs.every_agent)))
        FOR UPDATE OF j SKIP LOCKED));

-- name: lease
-- Hands out jobs to many agents at once (see leasing.ts). One row per agent and lane it has room in: $1 = which ask it belongs to, $2 = the
-- agent, $3 = the lane (check, browser or manual, see migration 111), $4 = how many more of that lane it can start, $5 = how many jobs the ask
-- takes in all. Tests a person started go first, then the job waiting longest. Safe with any number of these running at the same time.
-- A browser test stays queued while its agent is busy with another, instead of starting at the same time and slowing both.
-- The picked ids are put in an array first, so Postgres always looks the jobs up one by one, whatever it expects to find.
UPDATE jobs
SET status = 'leased', leased_at = now(),
    lease_expires = now() + make_interval(secs => COALESCE(timeout_seconds, (SELECT c.timeout_seconds FROM checks c WHERE c.id = check_id)) + 60)
WHERE id = ANY (ARRAY(
  SELECT p.id FROM (
    SELECT j.id, r.most, row_number() OVER (PARTITION BY r.ask ORDER BY j.manual DESC, j.scheduled_for) AS place
      FROM unnest($1::int[], $2::uuid[], $3::text[], $4::int[], $5::int[]) AS r (ask, agent_id, lane, free, most)
     CROSS JOIN LATERAL (
       SELECT id, manual, scheduled_for FROM jobs
        WHERE agent_id = r.agent_id AND lane = r.lane AND status = 'pending'
        ORDER BY manual DESC, scheduled_for LIMIT r.free
          FOR UPDATE SKIP LOCKED) j
  ) p WHERE p.place <= p.most))
RETURNING id, agent_id, lane, check_id, manual, scheduled_for, leased_at::text AS leased_at,
          COALESCE(timeout_seconds, (SELECT c.timeout_seconds FROM checks c WHERE c.id = check_id)) AS timeout_seconds;

-- name: give_back
-- $1 = job ids, $2 = the agent they were handed to, $3 = when they were. It never received them: they wait for it again, and it is told so. One
-- that has been handed out once more since is left alone.
WITH back AS (
  UPDATE jobs SET status = 'pending', leased_at = NULL, lease_expires = NULL
   WHERE id = ANY ($1::bigint[]) AND agent_id = $2 AND leased_at = $3::timestamptz AND status = 'leased' AND cancelled_at IS NULL
  RETURNING agent_id
)
SELECT pg_notify('vantageprobe_jobs', agent_id || ',') FROM back LIMIT 1;

-- name: take_back
-- For agents that were handed something in an answer that never reached them (see lostOf in leasing.ts): it waits for them again. One row per
-- agent and lane it had asked for: $1 = the agent, $2 = the lane, $3 = the name of the question that says so. What they do hold is left alone:
-- $4 and $5 = the agent and one of its jobs, $6 = recordings. A question of theirs from before, which may still be waiting on some server, is
-- dropped, or the next job would go the same way.
WITH lost AS (
  SELECT * FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS l (agent_id, lane, question)
), jobs_back AS (
  UPDATE jobs SET status = 'pending', leased_at = NULL, lease_expires = NULL
   WHERE id = ANY (ARRAY(
     SELECT j.id FROM lost l CROSS JOIN LATERAL (
       SELECT id FROM jobs WHERE agent_id = l.agent_id AND lane = l.lane AND status = 'leased' AND cancelled_at IS NULL FOR UPDATE SKIP LOCKED) j
      WHERE NOT EXISTS (SELECT 1 FROM unnest($4::uuid[], $5::bigint[]) AS h (agent_id, id) WHERE h.agent_id = l.agent_id AND h.id = j.id)))
), recordings_back AS (
  UPDATE record_sessions SET status = 'pending'
   WHERE agent_id = ANY ($1::uuid[]) AND status = 'running' AND frame_seq = 0 AND NOT id = ANY ($6::uuid[])
)
SELECT pg_notify('vantageprobe_jobs', '!' || agent_id || '!' || question) FROM lost GROUP BY agent_id, question;

-- name: release
-- $1 = job id, $2 = the agent. It is stopping and will not finish the job, which waits for it to come back. When any agent at its site may
-- do the run, it does not wait: the run is due at once, and the scheduler gives it to the one that has gone longest without it.
WITH mine AS (
  SELECT j.id, j.check_id, cs.site
    FROM jobs j JOIN agents a ON a.id = j.agent_id
    LEFT JOIN check_sites cs ON cs.check_id = j.check_id AND cs.site = a.site AND NOT cs.every_agent AND NOT j.manual
   WHERE j.id = $1 AND j.agent_id = $2 AND j.status = 'leased' AND j.cancelled_at IS NULL
     FOR UPDATE OF j
), due AS (
  UPDATE check_sites cs SET next_due = now() FROM mine m WHERE cs.check_id = m.check_id AND cs.site = m.site
)
UPDATE jobs SET leased_at = NULL, lease_expires = NULL,
       status = CASE WHEN m.site IS NULL THEN 'pending' ELSE 'expired' END,
       finished_at = CASE WHEN m.site IS NULL THEN NULL ELSE now() END
  FROM mine m WHERE jobs.id = m.id
RETURNING jobs.id;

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
