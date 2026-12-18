import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Db } from './db';
import type { Config } from './config';
import { evidenceFor, type EvidenceRun } from './evidence';
import { KINDS, type Kind } from './evidencekinds';
import {
  applyQuotas,
  growthPerDay,
  ownersOf,
  takeKinds,
  takeSnapshot,
  warningsFor,
} from './storagehealth';

/**
 * Keeps storage bounded without losing the story:
 *  - hourly rollups (small) outlive raw runs, so long-range trends survive RUN_RETENTION_DAYS;
 *  - evidence (videos, traces, screenshots) of passing runs expires early, failures keep it longer;
 *  - ARTIFACT_MAX_GB, when set, removes the oldest evidence first.
 */

/**
 * The summary kept beside each rollup row so a percentile of a day, or of any run of days, can be read instead of bounded: a count of runs per
 * logarithmic bucket of duration (bucket k holds 1.02^(k-1) to 1.02^k ms), which is within 1% of the true percentile and merges by adding counts.
 */
export const SKETCH_GAMMA = 1.02;
const LN_GAMMA = Math.log(SKETCH_GAMMA);

/** The bucket a duration falls in (durations under 1 ms share bucket 0). */
export function sketchBucket(ms: number): number {
  return Math.ceil(Math.log(Math.max(ms, 1)) / LN_GAMMA);
}

/**
 * The q-th quantile (0..1) of a summary, in ms: the middle of the bucket that holds the run at that rank, so it is off by at most 1%.
 * null when the summary holds no runs.
 */
export function sketchQuantile(buckets: Record<string, number | string>, q: number): number | null {
  const ks = Object.keys(buckets)
    .map(Number)
    .sort((a, b) => a - b);
  let total = 0;
  for (const k of ks) total += Number(buckets[String(k)]);
  if (total === 0) return null;
  const rank = q * (total - 1);
  let seen = 0;
  for (const k of ks) {
    seen += Number(buckets[String(k)]);
    if (seen > rank) return (2 * SKETCH_GAMMA ** k) / (SKETCH_GAMMA + 1);
  }
  return null;
}

/** The SQL that puts a duration in its bucket: the same arithmetic as sketchBucket. */
const BUCKET_SQL = `ceil(ln(GREATEST(duration_ms, 1)) / ln(${SKETCH_GAMMA}))::int`;

/**
 * Hourly rollups of the runs that passed: the times are of runs that passed, like every other time shown (a run that timed out is a failure, not a slow answer).
 * Writes the hours whose runs fall in [from, to) (to defaults to the start of this hour). Safe to run repeatedly: it upserts.
 */
async function rollupHours(db: Db, from: Date | null, to: Date | null): Promise<number> {
  const r = await db.query(
    `WITH base AS (
       SELECT c.org_id, r.check_id, r.agent_uuid, date_trunc('hour', r.ts) AS hour, r.status, r.retry, r.duration_ms
       FROM runs r JOIN checks c ON c.id = r.check_id
       WHERE r.check_id IS NOT NULL AND r.agent_uuid IS NOT NULL AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false)
         AND r.suite IS DISTINCT FROM 'agent-silent' -- the stand-in failure for "no agent is reporting" is not a run: sla.ts and slo.ts leave it out too
         AND r.ts < COALESCE($2::timestamptz, date_trunc('hour', now())) AND r.ts >= COALESCE($1::timestamptz, '-infinity')
     ), sk AS (
       SELECT check_id, agent_uuid, hour, jsonb_object_agg(k::text, n) AS s FROM (
         SELECT check_id, agent_uuid, hour, ${BUCKET_SQL} AS k, count(*) AS n FROM base
         WHERE status = 'passed' AND duration_ms IS NOT NULL GROUP BY check_id, agent_uuid, hour, k
       ) q GROUP BY check_id, agent_uuid, hour
     )
     INSERT INTO run_rollups (org_id, check_id, agent_uuid, hour, runs, passed, flaky, dur_avg_ms, dur_p95_ms, dur_max_ms, dur_sketch)
     SELECT b.org_id, b.check_id, b.agent_uuid, b.hour, count(*)::int, count(*) FILTER (WHERE b.status = 'passed')::int,
            count(*) FILTER (WHERE b.status = 'passed' AND b.retry > 0)::int, round(avg(b.duration_ms) FILTER (WHERE b.status = 'passed'))::int,
            round(percentile_cont(0.95) WITHIN GROUP (ORDER BY b.duration_ms) FILTER (WHERE b.status = 'passed'))::int, max(b.duration_ms) FILTER (WHERE b.status = 'passed'),
            COALESCE(sk.s, '{}'::jsonb)
     FROM base b LEFT JOIN sk ON sk.check_id = b.check_id AND sk.agent_uuid = b.agent_uuid AND sk.hour = b.hour
     GROUP BY b.org_id, b.check_id, b.agent_uuid, b.hour, sk.s
     ON CONFLICT (check_id, agent_uuid, hour) DO UPDATE SET runs = EXCLUDED.runs, passed = EXCLUDED.passed, flaky = EXCLUDED.flaky,
       dur_avg_ms = EXCLUDED.dur_avg_ms, dur_p95_ms = EXCLUDED.dur_p95_ms, dur_max_ms = EXCLUDED.dur_max_ms, dur_sketch = EXCLUDED.dur_sketch
     WHERE (run_rollups.runs, run_rollups.passed, run_rollups.flaky, run_rollups.dur_avg_ms, run_rollups.dur_p95_ms, run_rollups.dur_max_ms, run_rollups.dur_sketch)
       IS DISTINCT FROM (EXCLUDED.runs, EXCLUDED.passed, EXCLUDED.flaky, EXCLUDED.dur_avg_ms, EXCLUDED.dur_p95_ms, EXCLUDED.dur_max_ms, EXCLUDED.dur_sketch)`,
    [from, to],
  );
  return r.rowCount ?? 0;
}

/** Recomputes finished hours that have raw runs: the last two hours already written, and everything after. */
export async function rollupTick(db: Db): Promise<number> {
  const last = (await db.query(`SELECT max(hour) AS h FROM run_rollups`)).rows[0]?.h as Date | null;
  return rollupHours(db, last ? new Date(last.getTime() - 2 * 3600_000) : null, null);
}

/**
 * Gives hourly rows written before the summary existed their summary, from the raw runs while those last, oldest first and a bounded
 * number of hours per pass, then does the same for the days those hours complete. A row whose runs are gone keeps NULL and so keeps its
 * upper-bound p95. Returns the rows it wrote.
 */
export async function sketchBackfillTick(db: Db, hours = 72): Promise<number> {
  const first = (
    await db.query<{ h: Date | null }>(
      `SELECT min(h.hour) AS h FROM run_rollups h
        WHERE h.dur_sketch IS NULL AND h.hour >= (SELECT date_trunc('hour', COALESCE(min(ts), now())) FROM runs)`,
    )
  ).rows[0]?.h;
  if (!first) return 0;
  const to = new Date(first.getTime() + hours * 3600_000);
  let wrote = await rollupHours(db, first, to);
  // days whose every hour is now summarised, and whose hourly rows still cover the whole day (the runs add up to the daily row's)
  const d = await db.query(
    `UPDATE run_rollups_daily d SET dur_sketch = m.s
     FROM (
       SELECT g.check_id, g.agent_uuid, g.day,
              COALESCE((SELECT jsonb_object_agg(z.k, z.n) FROM (
                 SELECT e.key AS k, sum(e.value::bigint) AS n FROM run_rollups h2, jsonb_each_text(h2.dur_sketch) e
                  WHERE h2.check_id = g.check_id AND h2.agent_uuid = g.agent_uuid AND (h2.hour AT TIME ZONE 'UTC')::date = g.day
                  GROUP BY e.key) z), '{}'::jsonb) AS s
       FROM (
         SELECT check_id, agent_uuid, (hour AT TIME ZONE 'UTC')::date AS day, sum(runs) AS runs, bool_and(dur_sketch IS NOT NULL) AS ok
         FROM run_rollups WHERE hour >= $1::timestamptz - interval '1 day' AND hour < $2::timestamptz + interval '1 day'
         GROUP BY check_id, agent_uuid, (hour AT TIME ZONE 'UTC')::date
       ) g JOIN run_rollups_daily dd ON dd.check_id = g.check_id AND dd.agent_uuid = g.agent_uuid AND dd.day = g.day
       WHERE g.ok AND g.runs = dd.runs AND dd.dur_sketch IS NULL
     ) m
     WHERE d.check_id = m.check_id AND d.agent_uuid = m.agent_uuid AND d.day = m.day`,
    [first, to],
  );
  wrote += d.rowCount ?? 0;
  return wrote;
}

/**
 * Builds daily rows from finished days of hourly rows. Safe to repeat. A day is rebuilt only while it is new or some
 * of its hours can still change: the hourly pass redoes the two hours before its newest hour and nothing older. It
 * never goes back past the newest daily row, so a day whose oldest hours were already dropped by hourly retention is
 * not recomputed smaller, and a pass with nothing new reads nothing.
 * The day's summary is the hours' summaries added; a day with any hour that has none gets none (and keeps the upper-bound p95).
 */
export async function dailyRollupTick(db: Db): Promise<number> {
  const { d: last, h: newestHour } = (
    await db.query<{ d: Date | null; h: Date | null }>(
      `SELECT (SELECT max(day) FROM run_rollups_daily) AS d, (SELECT max(hour) FROM run_rollups) AS h`,
    )
  ).rows[0];
  const r = await db.query(
    `WITH h AS (
       SELECT * FROM run_rollups
       WHERE hour < (date_trunc('day', now() AT TIME ZONE 'UTC')) AT TIME ZONE 'UTC'
         AND hour >= CASE WHEN $1::date IS NULL THEN '-infinity'::timestamptz
                          ELSE (LEAST($1::date + 1, (($2::timestamptz - interval '2 hours') AT TIME ZONE 'UTC')::date)::timestamp) AT TIME ZONE 'UTC' END
     ), merged AS (
       SELECT check_id, agent_uuid, day, jsonb_object_agg(k, n) AS s FROM (
         SELECT check_id, agent_uuid, (hour AT TIME ZONE 'UTC')::date AS day, e.key AS k, sum(e.value::bigint) AS n
         FROM h, jsonb_each_text(h.dur_sketch) e WHERE h.dur_sketch IS NOT NULL GROUP BY 1, 2, 3, 4
       ) q GROUP BY check_id, agent_uuid, day
     )
     INSERT INTO run_rollups_daily (org_id, check_id, agent_uuid, day, runs, passed, flaky, dur_avg_ms, dur_p95_ms, dur_max_ms, dur_sketch)
     SELECT h.org_id, h.check_id, h.agent_uuid, (h.hour AT TIME ZONE 'UTC')::date, sum(h.runs)::int, sum(h.passed)::int, sum(h.flaky)::int,
            round(sum(h.dur_avg_ms::numeric * h.runs) / NULLIF(sum(h.runs), 0))::int, max(h.dur_p95_ms), max(h.dur_max_ms),
            CASE WHEN bool_and(h.dur_sketch IS NOT NULL) THEN COALESCE(m.s, '{}'::jsonb) END
     FROM h LEFT JOIN merged m ON m.check_id = h.check_id AND m.agent_uuid = h.agent_uuid AND m.day = (h.hour AT TIME ZONE 'UTC')::date
     GROUP BY h.org_id, h.check_id, h.agent_uuid, (h.hour AT TIME ZONE 'UTC')::date, m.s
     ON CONFLICT (check_id, agent_uuid, day) DO UPDATE SET runs = EXCLUDED.runs, passed = EXCLUDED.passed, flaky = EXCLUDED.flaky,
       dur_avg_ms = EXCLUDED.dur_avg_ms, dur_p95_ms = EXCLUDED.dur_p95_ms, dur_max_ms = EXCLUDED.dur_max_ms, dur_sketch = EXCLUDED.dur_sketch
     WHERE (run_rollups_daily.runs, run_rollups_daily.passed, run_rollups_daily.flaky, run_rollups_daily.dur_avg_ms, run_rollups_daily.dur_p95_ms, run_rollups_daily.dur_max_ms, run_rollups_daily.dur_sketch)
       IS DISTINCT FROM (EXCLUDED.runs, EXCLUDED.passed, EXCLUDED.flaky, EXCLUDED.dur_avg_ms, EXCLUDED.dur_p95_ms, EXCLUDED.dur_max_ms, EXCLUDED.dur_sketch)`,
    [last, newestHour],
  );
  return r.rowCount ?? 0;
}

export interface TrendDay {
  day: Date;
  runs: number;
  passed: number;
  flaky: number;
  avg_ms: number | null;
  p95_ms: number | null;
  max_ms: number | null;
  /** How p95_ms was found: read from the summaries of the day's runs (within 1%), or, for a day with no summary, the highest hourly p95 (an upper bound). */
  p95_method: 'sketch' | 'upper_bound';
}

/**
 * One row per UTC day for a check. Days before the first complete day of hourly rows come from the daily tier, the
 * rest from the hourly rows, so the series has no gap whichever tier a day is still in.
 */
export async function trendSeries(db: Db, checkId: string, days: number): Promise<TrendDay[]> {
  const { rows } = await db.query(
    `WITH edge AS (
       SELECT COALESCE(date_trunc('day', min(hour) AT TIME ZONE 'UTC' - interval '1 microsecond') + interval '1 day', 'infinity'::timestamp) AS d
       FROM run_rollups WHERE check_id = $1
     ), since AS (SELECT ((now() AT TIME ZONE 'UTC') - make_interval(days => $2))::date AS d),
     u AS (
       SELECT day::date AS day, runs, passed, flaky, dur_avg_ms, dur_p95_ms, dur_max_ms, dur_sketch FROM run_rollups_daily, edge, since
        WHERE check_id = $1 AND day >= since.d AND day::timestamp < edge.d
       UNION ALL
       SELECT (hour AT TIME ZONE 'UTC')::date, runs, passed, flaky, dur_avg_ms, dur_p95_ms, dur_max_ms, dur_sketch FROM run_rollups, edge, since
        WHERE check_id = $1 AND (hour AT TIME ZONE 'UTC')::date >= since.d AND (hour AT TIME ZONE 'UTC') >= edge.d
     )
     SELECT (day::timestamp AT TIME ZONE 'UTC') AS day, sum(runs)::int AS runs, sum(passed)::int AS passed, sum(flaky)::int AS flaky,
            round(sum(dur_avg_ms::numeric * runs) / NULLIF(sum(runs), 0))::int AS avg_ms, max(dur_p95_ms) AS p95_ms, max(dur_max_ms) AS max_ms,
            bool_and(dur_sketch IS NOT NULL) AS sketched,
            (SELECT jsonb_object_agg(z.k, z.n) FROM (
               SELECT e.key AS k, sum(e.value::bigint) AS n FROM u u2, jsonb_each_text(u2.dur_sketch) e
                WHERE u2.day = u.day AND u2.dur_sketch IS NOT NULL GROUP BY e.key) z) AS sketch
     FROM u GROUP BY day ORDER BY day`,
    [checkId, days],
  );
  return rows.map((r) => {
    const t = {
      ...r,
      sketched: undefined,
      sketch: undefined,
      p95_method: 'upper_bound',
    } as TrendDay;
    if (r.sketched && r.sketch) {
      const v = sketchQuantile(r.sketch, 0.95);
      if (v !== null) {
        // never above the slowest run of the day: the middle of a bucket can sit above a maximum that is at the bucket's lower end
        t.p95_ms = Math.round(r.max_ms === null ? v : Math.min(v, r.max_ms));
        t.p95_method = 'sketch';
      }
    }
    return t;
  });
}

/** Removes evidence by policy. Returns what it removed. */
export async function evidenceTick(
  db: Db,
  cfg: Config,
): Promise<{ removed: number; bytes: number }> {
  const store = evidenceFor(cfg);
  const now = Date.now();
  let removed = 0,
    bytes = 0;
  // Half-finished uploads in the local scratch folder.
  try {
    for (const name of await fsp.readdir(cfg.artifactDir)) {
      if (!name.startsWith('.incoming-')) continue;
      const p = path.join(cfg.artifactDir, name);
      const st = await fsp.stat(p).catch(() => null);
      if (st?.isDirectory() && st.mtimeMs < now - 3600_000) {
        await fsp.rm(p, { recursive: true, force: true });
        removed++;
      }
    }
  } catch {
    /* the folder may not exist yet */
  }
  const all = (await store.usage()).filter((e) => !e.uid.startsWith('.'));
  const cleared: string[] = [];
  const drop = async (e: EvidenceRun) => {
    await store.remove(e.uid);
    cleared.push(e.uid);
    removed++;
    bytes += e.bytes;
  };
  const live: EvidenceRun[] = [];
  const passedCut = now - cfg.artifactKeepPassedDays * 86400_000,
    failedCut = now - cfg.artifactRetentionDays * 86400_000;
  // Only runs old enough to be candidates need their status looked up.
  const maybe = all.filter((e) => e.mtime < passedCut);
  const status = new Map<string, string>();
  if (maybe.length)
    for (const r of (
      await db.query(`SELECT uid, status FROM runs WHERE uid = ANY($1)`, [maybe.map((e) => e.uid)])
    ).rows)
      status.set(r.uid, r.status);
  for (const e of all) {
    const old =
      e.mtime < failedCut || (e.mtime < passedCut && (status.get(e.uid) ?? 'passed') === 'passed');
    if (old) await drop(e);
    else live.push(e);
  }
  const gone = new Set<string>();
  const dropLive = async (e: EvidenceRun) => {
    gone.add(e.uid);
    await drop(e);
  };
  if (cfg.artifactMaxGb > 0) {
    const cap = cfg.artifactMaxGb * 1024 ** 3;
    let total = live.reduce((n, e) => n + e.bytes, 0);
    if (total > cap) {
      // over: trim oldest first down to 90%, so it does not trim again on the next pass
      for (const e of [...live].sort((a, b) => a.mtime - b.mtime)) {
        if (total <= cap * 0.9) break;
        await dropLive(e);
        total -= e.bytes;
      }
    }
  }
  const owner = await ownersOf(
    db,
    all.map((e) => e.uid),
  );
  await applyQuotas(
    db,
    live.filter((e) => !gone.has(e.uid)),
    owner,
    dropLive,
  );
  // Paths live in Postgres; the bytes live in the store. Clear both so "Open report" never links to a gone folder.
  // No ts bound: uid alone does not prune runs partitions (same pattern as other uid-only updates). Cleared lists stay small.
  if (cleared.length)
    await db.query(
      `UPDATE runs SET report_path = NULL, results_path = NULL WHERE uid = ANY($1::text[])`,
      [cleared],
    );
  await takeSnapshot(
    db,
    cfg,
    all,
    live.filter((e) => !gone.has(e.uid)),
    owner,
    store.kind === 'fs',
  );
  await takeKinds(db, store);
  return { removed, bytes };
}

export async function rollupRetention(db: Db, cfg: Config): Promise<void> {
  await dailyRollupTick(db); // before the hourly rows it summarises are dropped
  await db.query(`DELETE FROM run_rollups WHERE hour < now() - make_interval(days => $1)`, [
    cfg.rollupRetentionDays,
  ]);
  await db.query(
    `DELETE FROM run_rollups_daily WHERE day < (now() - make_interval(days => $1))::date`,
    [cfg.rollupDailyRetentionDays],
  );
}

export interface StorageReport {
  runs: number;
  oldestRun: string | null;
  rollups: number;
  oldestRollup: string | null;
  checks: number;
  avgRunsPerDay: number;
  evidenceBytes: number | null;
  evidenceRuns: number | null;
  capBytes: number;
  dbBytes: number | null;
  /** The current team's evidence and its quota (GB), from the last pass. */
  teamEvidenceBytes: number | null;
  teamQuotaGb: number | null;
  /** Every team, for site administrators. */
  teams:
    | {
        id: string;
        slug: string;
        name: string;
        bytes: number;
        runs: number;
        quotaGb: number | null;
      }[]
    | null;
  growth: {
    evidencePerDay: number | null;
    dbPerDay: number | null;
    daysToCap: number | null;
  } | null;
  disk: { free: number; total: number } | null;
  orphans: { runs: number; bytes: number } | null;
  missingEvidence: number | null;
  snapshotAt: Date | null;
  /** What the evidence is made of (site administrators), from the last listing. */
  kinds: { kind: Kind; label: string; bytes: number; files: number; dupBytes: number }[] | null;
  kindsAt: Date | null;
  /** What needs attention, in plain sentences. */
  warnings: string[];
}

/** Numbers for the Settings page. Row counts are the current team's (row-level security applies); disk numbers are site-wide, so pass site = true only for site administrators. */
export async function storageReport(
  db: Db,
  cfg: Config,
  site: boolean,
  orgId: string | null = null,
): Promise<StorageReport> {
  const r = (await db.query(`SELECT count(*)::int AS n, min(ts) AS oldest FROM runs`)).rows[0];
  const ru = (await db.query(`SELECT count(*)::int AS n, min(hour) AS oldest FROM run_rollups`))
    .rows[0];
  const checks = (await db.query(`SELECT count(*)::int AS n FROM checks`)).rows[0].n;
  const perDay = (
    await db.query(`SELECT count(*)::int AS n FROM runs WHERE ts > now() - interval '24 hours'`)
  ).rows[0].n;
  let evidenceBytes: number | null = null,
    evidenceRuns: number | null = null,
    dbBytes: number | null = null;
  if (site) {
    const ev = (await evidenceFor(cfg).usage()).filter((e) => !e.uid.startsWith('.'));
    evidenceBytes = ev.reduce((n, e) => n + e.bytes, 0);
    evidenceRuns = ev.length;
    dbBytes = Number(
      (await db.query(`SELECT pg_database_size(current_database()) AS b`)).rows[0].b,
    );
  }
  let teamEvidenceBytes: number | null = null,
    teamQuotaGb: number | null = null,
    teams: StorageReport['teams'] = null,
    growth: StorageReport['growth'] = null,
    disk: StorageReport['disk'] = null,
    orphans: StorageReport['orphans'] = null,
    missingEvidence: number | null = null,
    snapshotAt: Date | null = null,
    kinds: StorageReport['kinds'] = null,
    kindsAt: Date | null = null;
  const q = (
    await db.query(
      `SELECT o.id, o.slug, o.name, o.evidence_quota_gb AS quota, COALESCE(u.evidence_bytes, 0)::float8 AS bytes, COALESCE(u.evidence_runs, 0)::int AS runs
         FROM orgs o LEFT JOIN storage_usage u ON u.org_id = o.id
          AND u.day = (SELECT max(day) FROM storage_usage x WHERE x.org_id = o.id)
        ORDER BY o.name`,
    )
  ).rows;
  const mine = orgId ? q.find((t) => t.id === orgId) : undefined;
  if (mine) {
    teamEvidenceBytes = mine.bytes;
    teamQuotaGb = mine.quota === null ? null : Number(mine.quota);
  }
  if (site) {
    teams = q.map((t) => ({
      id: t.id,
      slug: t.slug,
      name: t.name,
      bytes: t.bytes,
      runs: t.runs,
      quotaGb: t.quota === null ? null : Number(t.quota),
    }));
    const hist = (
      await db.query(
        `SELECT extract(epoch FROM day)::float8 / 86400 AS d, evidence_bytes::float8 AS e, db_bytes::float8 AS b
           FROM storage_site WHERE day > now() - interval '30 days' ORDER BY day`,
      )
    ).rows;
    const kr = (await db.query(`SELECT kind, bytes, files, dup_bytes, taken_at FROM storage_kinds`))
      .rows;
    if (kr.length) kindsAt = kr[0].taken_at;
    if (kr.length)
      kinds = KINDS.map((k) => {
        const r = kr.find((x) => x.kind === k.kind);
        return {
          ...k,
          bytes: Number(r?.bytes ?? 0),
          files: r?.files ?? 0,
          dupBytes: Number(r?.dup_bytes ?? 0),
        };
      });
    const last = (await db.query(`SELECT * FROM storage_site ORDER BY day DESC LIMIT 1`)).rows[0];
    const evPer = growthPerDay(hist.map((h) => ({ day: h.d, value: h.e })));
    const cap = cfg.artifactMaxGb * 1024 ** 3;
    growth = {
      evidencePerDay: evPer,
      dbPerDay: growthPerDay(
        hist.filter((h) => h.b !== null).map((h) => ({ day: h.d, value: h.b })),
      ),
      daysToCap:
        cap && evPer && evPer > 0 && last
          ? Math.max(0, (cap - Number(last.evidence_bytes)) / evPer)
          : null,
    };
    if (last) {
      snapshotAt = last.taken_at;
      if (last.disk_total_bytes !== null)
        disk = { free: Number(last.disk_free_bytes), total: Number(last.disk_total_bytes) };
      orphans = { runs: last.orphan_runs, bytes: Number(last.orphan_bytes) };
      missingEvidence = last.missing_evidence;
    }
  }
  const warnings = warningsFor({
    evidenceBytes,
    capBytes: cfg.artifactMaxGb * 1024 ** 3,
    evidencePerDay: growth?.evidencePerDay ?? null,
    daysToCap: growth?.daysToCap ?? null,
    disk,
    orphans,
    missingEvidence,
    teams: site
      ? (teams ?? []).map((t) => ({ name: t.name, bytes: t.bytes, quotaGb: t.quotaGb }))
      : mine
        ? [{ name: 'This team', bytes: mine.bytes, quotaGb: teamQuotaGb }]
        : [],
  });
  return {
    runs: r.n,
    oldestRun: r.oldest,
    rollups: ru.n,
    oldestRollup: ru.oldest,
    checks,
    avgRunsPerDay: perDay,
    evidenceBytes,
    evidenceRuns,
    capBytes: cfg.artifactMaxGb * 1024 ** 3,
    dbBytes,
    teamEvidenceBytes,
    teamQuotaGb,
    teams,
    growth,
    disk,
    orphans,
    missingEvidence,
    snapshotAt,
    kinds,
    kindsAt,
    warnings,
  };
}
