import { bulkInsert } from './bulk';
import { Coalescer, inHalves } from './coalesce';
import { asTeam, inTransaction, type Db } from './db';
import { inWindow, windowsBetween } from './maintenance';
import { recordHist } from './promhist';
import {
  HOPS,
  PAGES,
  REQUESTS,
  RUNS,
  STEPS,
  weightOf,
  withoutDetails,
  type PreparedRun,
} from './resultrows';

/** What became of one run: stored, or not and why. A run whose job is closed was answered before, or cancelled. */
export type Stored = 'stored' | 'closed' | { refused: string };

/** Most runs, and most rows, written by one transaction. A single run with more rows than that goes alone. */
const MAX_RUNS = 200;
const MAX_ROWS = 5000;
/** How long the oldest waiting run may have waited before new ones are turned away: the agent keeps those and sends them again. */
const MAX_WAIT_MS = 10_000;

/**
 * Writes finished runs, many in one transaction. Runs that arrive while a transaction of their team is going wait for the next one, so the
 * number of statements stays about the same however many agents report at once. `add` answers only after the commit.
 */
export function runStore(db: Db, poolMax: number): Coalescer<PreparedRun, Stored> {
  const round = async (org: string, runs: PreparedRun[]): Promise<Stored[]> => {
    try {
      return await asTeam(org, () => storeRound(db, org, runs));
    } catch (e) {
      // once for the round: each of its runs is answered "try again", and the agents keep them until then
      console.error(
        `${runs.length} result(s) not stored, the agents send them again:`,
        (e as Error).message,
      );
      throw e;
    }
  };
  return new Coalescer(round, {
    perKey: 2, // one team's agents: one transaction reads its next batch while the other commits
    overall: Math.max(2, Math.floor(poolMax * 0.4)), // the rest of the connections are for pages and leases
    maxItems: MAX_RUNS,
    maxWeight: MAX_ROWS,
    maxWaitMs: MAX_WAIT_MS,
  });
}

/** Adds a run to the ones to be written. */
export const store = (s: Coalescer<PreparedRun, Stored>, run: PreparedRun): Promise<Stored> =>
  s.add(run.job.org_id, run, weightOf(run));

/**
 * Stores the runs of one team, all together when that works. A run the database refuses is stored without its details, and turned down only if
 * even its outcome cannot be.
 */
const storeRound = (db: Db, org: string, runs: PreparedRun[]): Promise<Stored[]> =>
  inHalves(
    runs,
    (some) => storeTogether(db, org, some),
    async (run, why): Promise<Stored> => {
      const { data, network, console: said } = run.run.extra;
      if (weightOf(run) > 1 || data || network || said) {
        console.error(
          `${run.uid}: stored without its details, which the database refused (${why})`,
        );
        return (await storeRound(db, org, [withoutDetails(run)]))[0];
      }
      console.error(`${run.uid}: the result was refused by the database (${why})`);
      return { refused: `the result could not be stored: ${why}` };
    },
  );

/**
 * Closes the jobs these runs answer and returns the ids of those that were open. The jobs are locked in the order of their ids, so two
 * batches cannot wait for each other. An expired job still counts, so a slow agent's result is not lost; a cancelled one does not. The live
 * view of a run ends with it.
 */
const CLOSE_JOBS = `
  WITH open AS (
    SELECT j.id FROM jobs j
      JOIN unnest($1::bigint[], $2::uuid[]) AS w(id, agent_id) ON w.id = j.id AND w.agent_id = j.agent_id
     WHERE j.status IN ('leased', 'expired') AND j.cancelled_at IS NULL
     ORDER BY j.id FOR UPDATE OF j
  ), done AS (
    UPDATE jobs SET status = 'done', finished_at = now() FROM open WHERE jobs.id = open.id RETURNING jobs.id
  ), live AS (
    DELETE FROM job_live WHERE job_id IN (SELECT id FROM done)
  ), pictures AS (
    DELETE FROM live_frames WHERE key IN (SELECT 'job:' || id FROM done)
  )
  SELECT id FROM done`;

/** One transaction for all of them: the runs, their details, the counters, and what is still to be judged. */
const storeTogether = (db: Db, org: string, runs: PreparedRun[]): Promise<Stored[]> =>
  inTransaction(db, async (client) => {
    const windows = await windowsBetween(
      client,
      org,
      new Date(Math.min(...runs.map((r) => r.started.getTime()))),
      new Date(Math.max(...runs.map((r) => r.ended.getTime()))),
    );
    const { rows } = await client.query<{ id: string }>(CLOSE_JOBS, [
      runs.map((r) => r.job.id),
      runs.map((r) => r.agent.id),
    ]);
    const open = new Set(rows.map((r) => r.id));
    const taken = runs
      .filter((r) => open.has(r.job.id))
      .map((r) => ({
        ...r,
        // An on-demand test is kept out of every availability and alert calculation the same way maintenance runs are. What counts is when the
        // run happened, not when its result arrived.
        maintenance:
          r.job.manual === true ||
          inWindow(windows, r.job.check_id, r.agent.id, r.started, r.ended),
      }));
    await bulkInsert(
      client,
      'runs',
      RUNS,
      taken.map((r) => ({ ...r.run, maintenance: r.maintenance })),
    );
    await bulkInsert(
      client,
      'run_steps',
      STEPS,
      taken.flatMap((r) => r.steps),
    );
    await bulkInsert(
      client,
      'page_perf',
      PAGES,
      taken.flatMap((r) => r.pages),
    );
    await bulkInsert(
      client,
      'hops',
      HOPS,
      taken.flatMap((r) => r.hops),
    );
    await bulkInsert(
      client,
      'run_requests',
      REQUESTS,
      taken.flatMap((r) => r.requests),
    );
    // Prometheus counters: runs on demand and in maintenance are not counted, as in availability
    await recordHist(
      client,
      taken.filter((r) => !r.maintenance).map((r) => r.hist),
    );
    // a passed browser result that is still to be compared with its baseline pictures is not final: a changed picture fails it
    await bulkInsert(
      client,
      'pending_evals',
      { uid: 'text', check_id: 'uuid', agent_uuid: 'uuid', held: 'bool' },
      taken
        .filter((r) => r.held)
        .map((r) => ({ uid: r.uid, check_id: r.job.check_id, agent_uuid: r.agent.id, held: true })),
    );
    return runs.map((r) => (open.has(r.job.id) ? 'stored' : 'closed'));
  });
