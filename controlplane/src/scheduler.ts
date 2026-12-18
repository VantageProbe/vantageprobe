import { deadmanTick } from './deadman';
import { sweepFrames } from './framestore';
import fs from 'node:fs';
import path from 'node:path';
import { upgradeRuntime } from './builder';
import { getRepo, orgTestsDir } from './testrepo';
import type { Db } from './db';
import { measureAlertTick } from './measurealerts';
import { resolvePausedChecks } from './alerts';
import { Q } from './db';
import type { Config } from './config';
import {
  dropOldPartitions,
  dropOldRunPartitions,
  ensurePartitions,
  trimOldRunRows,
} from './partitions';
import { missTick } from './heartbeat';
import { silentTick } from './agentsilence';
import { pendingTick } from './pendingeval';
import { outboxTick } from './alertoutbox';
import type { Deps } from './ingest';
import { workflowTick } from './workflows';
import { evidenceTick, rollupRetention, rollupTick, sketchBackfillTick } from './storage';

/** The per-second work: start what is due. Reads only due rows (see migration 047). */
export async function dueTick(db: Db): Promise<void> {
  await db.query(Q.schedule);
  await db.query(Q.schedule_sites);
}

let walked = { gen: -1, at: 0 };

/**
 * The walk of the assignments: start pairs that have never run and forget pairs that no longer
 * apply. It runs when something that
 * can create a pair changed (sched_gen), and at least once a minute as a safety net; `force` skips
 * that check.
 */
export async function newPairsTick(db: Db, force = false): Promise<boolean> {
  const gen = Number((await db.query('SELECT gen FROM sched_gen')).rows[0]?.gen ?? 0);
  if (!force && gen === walked.gen && Date.now() - walked.at < 60_000) return false;
  walked = { gen, at: Date.now() };
  await db.query(Q.schedule_new);
  await db.query(Q.schedule_prune);
  return true;
}

/** Both, in order: new pairs first, then everything due. What tests and one-off callers use. */
export async function scheduleTick(db: Db): Promise<void> {
  await newPairsTick(db, true);
  await dueTick(db);
}

export async function expireTick(db: Db): Promise<void> {
  await db.query(Q.expire);
}

/** Drops old partitions, deletes old runs (a trigger takes their detail rows) and old artifact folders. */
export async function retentionTick(
  db: Db,
  cfg: Config,
): Promise<{ runs: number; artifacts: number }> {
  // Each step stands alone: one that fails is logged and the rest still run, so a single bad table does not stop the hour's cleanup.
  const failed: string[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      failed.push(name);
      console.error(`retention (${name}):`, (e as Error).message);
      return fallback;
    }
  };
  // Big tables go in slices, so one hour's cleanup is never a single long delete holding locks and bloating the table.
  const sliced = (table: string, where: string, params: unknown[]) => async () => {
    for (;;) {
      const r = await db.query(
        `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${where} LIMIT 10000)`,
        params,
      );
      if ((r.rowCount ?? 0) < 10000) return;
    }
  };
  await step('rollup', () => rollupTick(db), undefined); // before the raw rows go: the summary of the hours about to be deleted must exist first
  await step('sketch backfill', () => sketchBackfillTick(db), undefined); // gives hours written before the percentile summary existed theirs, while their runs last
  await step('partitions', () => ensurePartitions(db), undefined);
  const cutoff = new Date(Date.now() - cfg.runRetentionDays * 86400_000);
  const dropped = await step('run partitions', () => dropOldRunPartitions(db, cutoff), 0); // whole months first: no row-by-row delete
  const del = await step('runs', () => trimOldRunRows(db, cutoff), 0); // the rest of the cutoff month, and anything in the default partition
  await step(
    'jobs',
    sliced(
      'jobs',
      `status IN ('done','expired') AND finished_at < now() - make_interval(days => $1)`,
      [Math.min(cfg.jobRetentionDays, cfg.runRetentionDays)],
    ),
    undefined,
  );
  await step(
    'alert events',
    sliced('alert_events', 'ts < now() - make_interval(days => $1)', [cfg.runRetentionDays]),
    undefined,
  );
  await step(
    'sessions',
    () => db.query('DELETE FROM sessions WHERE expires_at < now()'),
    undefined,
  );
  await step(
    'unconfirmed subscribers',
    () =>
      db.query(
        "DELETE FROM status_subscribers WHERE NOT confirmed AND created_at < now() - interval '7 days'",
      ),
    undefined,
  ); // confirmation links nobody opened
  if (cfg.auditRetentionDays > 0)
    await step(
      'audit log',
      sliced(
        'audit_log',
        `ts < now() - make_interval(days => $1)${cfg.auditStreamUrl ? ' AND id <= coalesce((SELECT last_id FROM audit_stream WHERE id = 1), 0)' : ''}`,
        [cfg.auditRetentionDays],
      ),
      undefined,
    ); // the chain then starts at the oldest event kept; with a stream, nothing the receiver does not have yet is deleted
  await step(
    'live views',
    () => db.query("DELETE FROM job_live WHERE updated_at < now() - interval '1 hour'"),
    undefined,
  ); // a live view whose run never reported back
  await step('frames', () => sweepFrames(db), undefined); // pictures nobody has updated for ten minutes
  await step(
    'login challenges',
    () => db.query('DELETE FROM login_challenges WHERE expires_at < now()'),
    undefined,
  );
  await step(
    'snapshots',
    () =>
      db.query(
        `DELETE FROM snapshots WHERE (expires_at IS NOT NULL AND expires_at < now() - interval '30 days') OR (revoked AND created_at < now() - interval '30 days')`,
      ),
    undefined,
  );
  await step(
    'login failures',
    () => db.query('DELETE FROM login_failures WHERE until < now()'),
    undefined,
  );
  // Real-user and device rows are partitioned by day: whole days past retention are dropped, and only stray rows in the
  // default partition (a device with a wrong clock) are deleted one by one. A day is kept until all of it is past retention.
  const days = (n: number) => new Date(Date.now() - n * 86400_000);
  for (const [t, keep] of [
    ['rum_views', cfg.rumRetentionDays],
    ['rum_errors', cfg.rumRetentionDays],
    ['endpoint_samples', cfg.endpointRetentionDays],
    ['endpoint_app_minutes', cfg.endpointRetentionDays],
    ['endpoint_results', Math.max(cfg.endpointRetentionDays, 30)],
  ] as const) {
    await step(
      t,
      async () => {
        await dropOldPartitions(db, t, days(keep));
        await db.query(`DELETE FROM ${t}_default WHERE ts < $1`, [days(keep)]);
      },
      undefined,
    );
  }
  await step('rollups', () => rollupRetention(db, cfg), undefined);
  const ev = await step('evidence', () => evidenceTick(db, cfg), { removed: 0, bytes: 0 });
  if (failed.length)
    console.error(`retention: ${failed.length} step(s) failed: ${failed.join(', ')}`);
  return { runs: dropped + del, artifacts: ev.removed };
}

/** Starts the background loops. With a leader, they only run while this replica holds the lock (see leader.ts). */
/**
 * Brings VantageProbe's own files (the fixture, quality.ts, the step runner) up to date in every team's tests repository that exists, and commits
 * just those. A repository made before page quality was added otherwise keeps a fixture that never measures it.
 */
export async function upgradeTestRuntimes(db: Db, cfg: Config): Promise<string[]> {
  const done: string[] = [];
  for (const { slug } of (await db.query<{ slug: string }>('SELECT slug FROM orgs ORDER BY slug'))
    .rows) {
    const dir = orgTestsDir(cfg.testsDir, slug);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    try {
      const wrote = await upgradeRuntime(await getRepo(dir), cfg.testsRemote);
      if (wrote.length) {
        console.log(`tests runtime: brought ${wrote.join(', ')} up to date for team ${slug}`);
        done.push(slug);
      }
    } catch (e) {
      console.error(`tests runtime (${slug}):`, (e as Error).message);
    }
  }
  return done;
}

/**
 * Wraps a loop body for a timer. A loop that is still working when its timer fires again is not started a second time: two copies of a slow
 * sweep (retention, the schedule walk) would only fight over the same rows. Errors are logged, never thrown into the timer.
 */
export function loopGuard(on: () => boolean) {
  const running = new Set<string>();
  return (name: string, fn: () => Promise<unknown>) => () => {
    if (!on() || running.has(name)) return;
    running.add(name);
    fn()
      .catch((e) => console.error(`${name}:`, (e as Error).message))
      .finally(() => running.delete(name));
  };
}

export function startLoops(
  db: Db,
  cfg: Config,
  leader?: { isLeader(): boolean },
  deps?: Deps,
): () => void {
  const on = () => !leader || leader.isLeader();
  const safe = loopGuard(on);
  const timers = [
    setInterval(
      safe('schedule', () => dueTick(db)),
      1000,
    ),
    setInterval(
      safe('schedule-new', () => newPairsTick(db)),
      1000,
    ),
    setInterval(
      safe('expire', () => expireTick(db)),
      5000,
    ),
    ...(cfg.deadmanUrl
      ? [
          setInterval(
            safe('deadman', () => deadmanTick(db, cfg)),
            cfg.deadmanIntervalSeconds * 1000,
          ),
        ]
      : []),
    setInterval(
      safe('paused-alerts', () => resolvePausedChecks(db)),
      15_000,
    ),
    setInterval(
      safe('retention', () => retentionTick(db, cfg)),
      3600_000,
    ),
    ...(deps
      ? [
          setInterval(
            safe('heartbeats', () => missTick(deps)),
            10_000,
          ),
          setInterval(
            safe('pending-evaluations', () => pendingTick(deps)),
            15_000,
          ),
          setInterval(
            safe('alert-outbox', () =>
              outboxTick({
                db: deps.db,
                cfg: deps.cfg,
                fetch: deps.fetch as never, // undefined in production: the outbox then uses the guarded outbound fetch
                mail: deps.mail,
              }),
            ),
            15_000,
          ),
          setInterval(
            safe('agent-silence', () => silentTick(deps)),
            30_000,
          ),
          setInterval(
            safe('measure-alerts', () => measureAlertTick(deps)),
            15_000,
          ),
          setInterval(
            safe('workflows', () =>
              workflowTick({ db, cfg, fetch: deps.fetch as never, mail: deps.mail }),
            ),
            5_000,
          ),
        ]
      : []),
  ];
  // Retention shortly after start, and again as soon as this replica becomes leader after another
  // one stopped.
  let was = false;
  timers.push(
    setInterval(() => {
      const now = on();
      if (now && !was) {
        safe('retention', () => retentionTick(db, cfg))();
        // every team's tests repository gets the current fixture, quality.ts and step runner
        safe('tests-runtime', () => upgradeTestRuntimes(db, cfg))();
      }
      was = now;
    }, 2000),
  );
  return () => timers.forEach(clearInterval);
}
