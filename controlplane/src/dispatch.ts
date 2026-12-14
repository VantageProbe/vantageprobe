import { hint } from './agentchannel';
import { dropFrames } from './framestore';
import type { Db } from './db';

export interface Requested {
  job_id: number;
  check_id: string;
  agent: string;
  online: boolean;
  /** queued: a new on-demand run was created. already_queued: an on-demand run of this check was already waiting or running on that agent, and this is it. */
  state: 'queued' | 'already_queued';
}

/**
 * Start a test now for the checks matched by `where` (an SQL condition on checks aliased `c`, using
 * $1...).
 * "Every agent" and explicit agents get a run each; a site targeted as "one agent" gets exactly one
 * run from the next online agent there. The runs are on-demand tests (jobs.manual): they never count
 * toward alerts or availability, and they sit beside the scheduled runs instead of taking them over: a
 * scheduled run that is waiting or already running is left exactly as it was, and the test goes first.
 * What was queued is returned so the person can watch it; a pair that already had an on-demand test
 * open is reported as such, not silently skipped.
 */
export interface RunOptions {
  /** Run on these agents (ids of the team's enabled agents) instead of the check's own: any agent, assigned to the check or not. */
  agents?: string[];
  /** This run's time limit in seconds, in place of the check's. */
  timeout?: number;
}

export async function enqueueNow(
  db: Db,
  where: string,
  params: unknown[],
  by?: string,
  opts: RunOptions = {},
): Promise<Requested[]> {
  const by$ = `$${params.length + 1}`;
  const made = new Set<number>();
  if (opts.agents) {
    // the person chose the agents: one test on each, whether or not the check normally runs there
    for (const r of (
      await db.query(
        `INSERT INTO jobs (check_id, agent_id, manual, requested_by, timeout_seconds)
      SELECT c.id, a.id, true, ${by$}, $${params.length + 3} FROM checks c JOIN agents a ON a.enabled AND a.org_id = c.org_id
      WHERE ${where} AND c.type <> 'heartbeat' AND (c.type <> 'browser' OR a.browser) AND a.id = ANY($${params.length + 2}::uuid[])
      ON CONFLICT DO NOTHING RETURNING id`,
        [...params, by ?? null, opts.agents, opts.timeout ?? null],
      )
    ).rows)
      made.add(Number(r.id));
    return openRuns(db, where, params, made, opts.agents);
  }
  const t$ = `$${params.length + 2}`;
  for (const r of (
    await db.query(
      `INSERT INTO jobs (check_id, agent_id, manual, requested_by, timeout_seconds)
    SELECT c.id, a.id, true, ${by$}, ${t$} FROM checks c JOIN agents a ON a.enabled AND a.org_id = c.org_id
    WHERE ${where} AND c.type <> 'heartbeat' AND (c.type <> 'browser' OR a.browser)
      AND (c.all_agents
           OR EXISTS (SELECT 1 FROM check_agents ca WHERE ca.check_id = c.id AND ca.agent_id = a.id)
           OR EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = c.id AND cs.site = a.site AND cs.every_agent))
    ON CONFLICT DO NOTHING RETURNING id`,
      [...params, by ?? null, opts.timeout ?? null],
    )
  ).rows)
    made.add(Number(r.id));
  for (const r of (
    await db.query(
      `INSERT INTO jobs (check_id, agent_id, manual, requested_by, timeout_seconds)
    SELECT DISTINCT ON (cs.check_id, cs.site) c.id, a.id, true, ${by$}, ${t$}
    FROM check_sites cs JOIN checks c ON c.id = cs.check_id
    JOIN agents a ON a.enabled AND a.org_id = c.org_id AND a.site = cs.site AND a.last_seen > now() - interval '90 seconds'
    WHERE ${where} AND c.type <> 'heartbeat' AND NOT cs.every_agent AND (c.type <> 'browser' OR a.browser)
      AND NOT EXISTS (SELECT 1 FROM jobs j JOIN agents ja ON ja.id = j.agent_id WHERE j.check_id = c.id AND ja.site = cs.site AND j.manual AND j.status IN ('pending', 'leased'))
    ORDER BY cs.check_id, cs.site,
             (SELECT max(j2.scheduled_for) FROM jobs j2 WHERE j2.check_id = c.id AND j2.agent_id = a.id) NULLS FIRST, a.name
    ON CONFLICT DO NOTHING RETURNING id`,
      [...params, by ?? null, opts.timeout ?? null],
    )
  ).rows)
    made.add(Number(r.id));
  return openRuns(db, where, params, made);
}

/** Every on-demand test now open for these checks (on these agents, when chosen), including ones that were already there. Scheduled runs are not touched. */
async function openRuns(
  db: Db,
  where: string,
  params: unknown[],
  made: Set<number>,
  agents?: string[],
): Promise<Requested[]> {
  const open = (
    await db.query(
      `SELECT j.id, j.check_id, a.name, (a.last_seen > now() - interval '90 seconds') AS online
      FROM jobs j JOIN checks c ON c.id = j.check_id JOIN agents a ON a.id = j.agent_id
      WHERE j.status IN ('pending', 'leased') AND j.manual AND ${where}
        ${agents ? `AND a.id = ANY($${params.length + 1}::uuid[])` : ''} ORDER BY a.name`,
      agents ? [...params, agents] : params,
    )
  ).rows;
  return open.map((r) => ({
    job_id: Number(r.id),
    check_id: r.check_id as string,
    agent: r.name as string,
    online: !!r.online,
    state: made.has(Number(r.id)) ? ('queued' as const) : ('already_queued' as const),
  }));
}

/**
 * Cancel on-demand tests that are waiting or running. A waiting one is simply closed; a running one is closed here and the agent, which asks
 * whether its test was cancelled, stops it and drops whatever it had. Only a person's test can be cancelled: a scheduled run is not touched.
 * Returns the ids that were cancelled.
 */
export async function cancelRuns(db: Db, orgId: string, jobIds: number[]): Promise<number[]> {
  if (!jobIds.length) return [];
  const { rows } = await db.query(
    `UPDATE jobs j SET status = 'expired', finished_at = now(), cancelled_at = now()
      FROM checks c
      WHERE c.id = j.check_id AND c.org_id = $1 AND j.id = ANY($2::bigint[]) AND j.manual AND j.status IN ('pending', 'leased')
      RETURNING j.id, j.agent_id`,
    [orgId, jobIds],
  );
  const ids = rows.map((r) => Number(r.id));
  // the agent running it stops now instead of at its next look
  for (const r of rows)
    if (r.agent_id)
      await hint(db, { agent: r.agent_id as string }, { t: 'cancel', job: Number(r.id) });
  if (ids.length) {
    await db.query('DELETE FROM job_live WHERE job_id = ANY($1::bigint[])', [ids]);
    await dropFrames(
      db,
      ids.map((i) => `job:${i}` as const),
    );
  }
  return ids;
}

export interface RunProgress {
  job_id: number;
  /** Started by a person (Run now). A scheduled run can be watched but not cancelled. */
  manual: boolean;
  agent: string;
  /** finishing: the result is in and the video, trace and screenshots are still being stored. */
  state: 'waiting' | 'running' | 'finishing' | 'passed' | 'failed' | 'expired' | 'cancelled';
  duration_ms: number | null;
  error: string | null;
  uid: string | null;
  /** A scheduled run of the same check is going on this agent right now (this test runs beside it). */
  scheduled_running: boolean;
  /** When it was asked for, when the agent took it, when it closed (ISO; null when not yet). */
  queued_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  /** The run's time limit (the one chosen when it was started, else the check's): the agent stops the test after this long. */
  timeout_s: number;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);

/** How long after a result arrives its evidence may still be on the way before the run is called finished anyway. */
const EVIDENCE_GRACE_S = 90;

/** Where each of the given on-demand runs stands: waiting for the agent, running, saving its evidence, or finished with its result. */
export async function runProgress(db: Db, orgId: string, jobIds: number[]): Promise<RunProgress[]> {
  if (!jobIds.length) return [];
  const { rows } = await db.query(
    `SELECT j.id, j.status, j.cancelled_at, a.name AS agent, r.uid, j.scheduled_for, j.leased_at, j.finished_at, COALESCE(j.timeout_seconds, c.timeout_seconds) AS timeout_seconds, r.status AS result, r.duration_ms, r.error,
            (r.uid IS NOT NULL AND r.extra->>'has_artifacts' = 'true' AND r.results_path IS NULL
              AND r.ts > now() - make_interval(secs => $3)) AS evidence_pending,
            j.manual, EXISTS (SELECT 1 FROM jobs s WHERE s.id <> j.id AND s.check_id = j.check_id AND s.agent_id = j.agent_id AND NOT s.manual AND s.status = 'leased') AS scheduled_running
      FROM jobs j JOIN checks c ON c.id = j.check_id AND c.org_id = $1 JOIN agents a ON a.id = j.agent_id
      LEFT JOIN runs r ON r.uid = 'job-' || j.id
      WHERE j.id = ANY($2::bigint[]) ORDER BY a.name`,
    [orgId, jobIds, EVIDENCE_GRACE_S],
  );
  return rows.map((r) => ({
    job_id: Number(r.id),
    manual: r.manual === true,
    agent: r.agent as string,
    uid: (r.uid as string | null) ?? null,
    state: r.cancelled_at
      ? 'cancelled'
      : r.status === 'pending'
        ? 'waiting'
        : r.status === 'leased'
          ? 'running'
          : r.status === 'expired'
            ? 'expired'
            : r.evidence_pending
              ? 'finishing'
              : r.result === 'passed'
                ? 'passed'
                : 'failed',
    duration_ms: (r.duration_ms as number | null) ?? null,
    error: (r.error as string | null) ?? null,
    scheduled_running:
      r.scheduled_running === true && (r.status === 'pending' || r.status === 'leased'),
    queued_at: iso(r.scheduled_for),
    started_at: iso(r.leased_at),
    finished_at: iso(r.finished_at),
    timeout_s: Number(r.timeout_seconds),
  }));
}

export interface ScheduleState {
  enabled: boolean;
  interval_s: number;
  timeout_s: number;
  /** When the next scheduled run is due on any agent (the earliest); null when nothing is scheduled (paused, no agent). */
  next_due: string | null;
  /** Scheduled runs open right now: waiting for their agent or running on it. On-demand tests are not in it. */
  open: { job_id: number; agent: string; state: 'waiting' | 'running'; since: string }[];
  /** When each agent runs it next, soonest first. */
  agents: { agent: string; next_due: string }[];
  /** True when every agent that would run it is offline, so nothing will start until one is back. */
  offline?: boolean;
}

/** Where the schedule of one check stands: the next scheduled run, and the scheduled runs open now. */
export async function scheduleOf(
  db: Db,
  orgId: string,
  checkId: string,
): Promise<ScheduleState | null> {
  const c = (
    await db.query<{
      enabled: boolean;
      interval_seconds: number;
      timeout_seconds: number;
      type: string;
    }>(
      'SELECT enabled, interval_seconds, timeout_seconds, type FROM checks WHERE id = $1 AND org_id = $2',
      [checkId, orgId],
    )
  ).rows[0];
  if (!c) return null;
  const iso = (d: Date | string) => new Date(d).toISOString();
  const open = (
    await db.query<{ job_id: string; agent: string; status: string; since: Date }>(
      `SELECT j.id AS job_id, a.name AS agent, j.status, COALESCE(j.leased_at, j.scheduled_for) AS since
         FROM jobs j JOIN agents a ON a.id = j.agent_id
        WHERE j.check_id = $1 AND NOT j.manual AND j.status IN ('pending', 'leased') ORDER BY a.name`,
      [checkId],
    )
  ).rows.map((r) => ({
    job_id: Number(r.job_id),
    agent: r.agent,
    state: r.status === 'leased' ? ('running' as const) : ('waiting' as const),
    since: iso(r.since),
  }));
  if (!c.enabled || c.type === 'heartbeat')
    return {
      enabled: c.enabled,
      interval_s: c.interval_seconds,
      timeout_s: c.timeout_seconds,
      next_due: null,
      open,
      agents: [],
    };
  // Per agent: the due time the scheduler reads (pair_last), or now for a pair that has never run. A check aimed at a site runs on
  // one agent there, so the site's due time counts once, under the agent that ran it last.
  const rows = (
    await db.query<{ agent: string; due: Date; online: boolean }>(
      `SELECT a.name AS agent, GREATEST(COALESCE(pl.next_due, now()), now()) AS due,
              a.last_seen > now() - interval '90 seconds' AS online
         FROM eligible_pairs e JOIN agents a ON a.id = e.agent_id
         LEFT JOIN pair_last pl ON pl.check_id = e.check_id AND pl.agent_id = e.agent_id
        WHERE e.check_id = $1
       UNION ALL
       SELECT cs.site || ' (one agent)', GREATEST(cs.next_due, now()),
              EXISTS (SELECT 1 FROM agents a WHERE a.org_id = $2 AND a.site = cs.site AND a.enabled
                        AND a.last_seen > now() - interval '90 seconds')
         FROM check_sites cs WHERE cs.check_id = $1 AND NOT cs.every_agent
        ORDER BY 2, 1 LIMIT 50`,
      [checkId, orgId],
    )
  ).rows;
  const agents = rows.map((r) => ({ agent: r.agent, next_due: iso(r.due) }));
  return {
    enabled: true,
    interval_s: c.interval_seconds,
    timeout_s: c.timeout_seconds,
    next_due: agents[0]?.next_due ?? null,
    open,
    agents,
    offline: rows.length > 0 && !rows.some((r) => r.online),
  };
}

/**
 * The options of a Run now from a form or the API: the agents to run on (ids or names of the team's agents; none means the check's own) and
 * a time limit for this run (1 to 1800 seconds; none or invalid means the check's). Names are looked up in the team.
 */
export async function runOptions(
  db: Db,
  orgId: string,
  agents: string[],
  timeout: unknown,
): Promise<RunOptions> {
  const out: RunOptions = {};
  const t = Number(timeout);
  if (timeout !== undefined && timeout !== '' && Number.isInteger(t) && t >= 1 && t <= 1800)
    out.timeout = t;
  const want = agents
    .map((a) => a.trim())
    .filter(Boolean)
    .slice(0, 200);
  if (want.length)
    out.agents = (
      await db.query<{ id: string }>(
        `SELECT id FROM agents WHERE org_id = $1 AND enabled AND (id::text = ANY($2) OR name = ANY($2))`,
        [orgId, want],
      )
    ).rows.map((r) => r.id);
  return out;
}
