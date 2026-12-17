import type { Db } from './db';

/**
 * Availability and outage numbers shared by SLA reports, status pages, the metrics endpoint and the
 * API.
 *
 * - Availability is the share of runs that passed. Runs during maintenance windows are left out of
 * both sides.
 * - An outage is two or more failed runs in a row for a check (a single failed run is a blip, as in
 * alert rules).
 *   It lasts from the first failed run until the next passing run, or until now if that has not
 * happened yet.
 * - Every team sees only its own checks: every query is scoped by org_id.
 */
export interface SlaRow {
  id: string;
  name: string;
  slug: string;
  type: string;
  group_name: string | null;
  total: number;
  passed: number;
  excluded: number;
  flaky_runs: number;
  flaky_pct: number | null; // runs that passed only after a retry
  availability: number | null; // percent, null when there are no runs
  p50_ms: number | null;
  p95_ms: number | null;
  outages: number;
  outage_minutes: number;
  longest_outage_minutes: number;
  target: number | null;
  met: boolean | null;
}

export interface Outage {
  check_id: string;
  started: Date;
  ended: Date | null;
  failed_runs: number;
}

const round = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;

export async function outages(
  db: Db,
  orgId: string,
  checkIds: string[],
  from: Date,
  to: Date,
): Promise<Outage[]> {
  if (!checkIds.length) return [];
  const { rows } = await db.query(
    `WITH r AS (
       SELECT check_id, ts, status, lag(status) OVER w AS prev, lead(ts) OVER w AS next_ts
       FROM runs WHERE org_id = $1 AND check_id = ANY($2) AND ts >= $3 AND ts < $4 AND NOT maintenance AND NOT manual AND suite IS DISTINCT FROM 'agent-silent'
       WINDOW w AS (PARTITION BY check_id ORDER BY ts)),
     g AS (SELECT *, sum((status IS DISTINCT FROM prev)::int) OVER (PARTITION BY check_id ORDER BY ts) AS grp FROM r)
     SELECT check_id, min(ts) AS started, (array_agg(next_ts ORDER BY ts DESC))[1] AS ended, count(*)::int AS failed_runs
     FROM g WHERE status = 'failed' GROUP BY check_id, grp HAVING count(*) >= 2 ORDER BY started`,
    [orgId, checkIds, from, to],
  );
  return rows.map((r) => ({
    check_id: r.check_id,
    started: r.started,
    ended: r.ended,
    failed_runs: r.failed_runs,
  }));
}

export async function slaReport(
  db: Db,
  orgId: string,
  from: Date,
  to: Date,
  opts: { checkIds?: string[]; group?: string; target?: number } = {},
): Promise<SlaRow[]> {
  const { rows } = await db.query(
    `SELECT c.id, c.name, c.slug, c.type, c.group_name,
            count(r.ts) FILTER (WHERE NOT r.maintenance AND NOT r.manual)::int AS total,
            count(r.ts) FILTER (WHERE NOT r.maintenance AND NOT r.manual AND r.status = 'passed')::int AS passed,
            count(r.ts) FILTER (WHERE r.maintenance)::int AS excluded,
            count(r.ts) FILTER (WHERE NOT r.maintenance AND NOT r.manual AND r.status = 'passed' AND r.retry > 0)::int AS flaky,
            percentile_cont(0.5)  WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND NOT r.maintenance AND NOT r.manual) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed' AND NOT r.maintenance AND NOT r.manual) AS p95
     FROM checks c LEFT JOIN runs r ON r.check_id = c.id AND r.org_id = $1 AND r.ts >= $2 AND r.ts < $3 AND r.suite IS DISTINCT FROM 'agent-silent'
     WHERE c.org_id = $1 AND ($4::uuid[] IS NULL OR c.id = ANY($4)) AND ($5::text IS NULL OR c.group_name = $5)
     GROUP BY c.id ORDER BY c.name`,
    [orgId, from, to, opts.checkIds ?? null, opts.group ?? null],
  );
  const out = await outages(
    db,
    orgId,
    rows.map((r) => r.id),
    from,
    to,
  );
  const byCheck = new Map<string, typeof out>();
  for (const o of out) {
    const list = byCheck.get(o.check_id);
    if (list) list.push(o);
    else byCheck.set(o.check_id, [o]);
  }
  return rows.map((r) => {
    const mine = byCheck.get(r.id) ?? [];
    const mins = mine.map(
      (o) =>
        ((o.ended ?? (to < new Date() ? to : new Date())).getTime() - o.started.getTime()) / 60000,
    );
    const availability = r.total ? (100 * r.passed) / r.total : null;
    return {
      id: r.id,
      name: r.name,
      slug: r.slug,
      type: r.type,
      group_name: r.group_name,
      total: r.total,
      passed: r.passed,
      excluded: r.excluded,
      flaky_runs: r.flaky,
      flaky_pct: r.total ? round((100 * r.flaky) / r.total) : null,
      availability: availability === null ? null : round(availability),
      p50_ms: r.p50 === null ? null : Math.round(r.p50),
      p95_ms: r.p95 === null ? null : Math.round(r.p95),
      outages: mine.length,
      outage_minutes: round(
        mins.reduce((a, b) => a + b, 0),
        1,
      ),
      longest_outage_minutes: round(Math.max(0, ...mins), 1),
      target: opts.target ?? null,
      met: opts.target === undefined || availability === null ? null : availability >= opts.target,
    };
  });
}

/** Parses "2026-10" into [first instant of that month, first instant of the next) in UTC. */
export function monthRange(month: string): { from: Date; to: Date } | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) return null;
  return { from: new Date(Date.UTC(+m[1], +m[2] - 1, 1)), to: new Date(Date.UTC(+m[1], +m[2], 1)) };
}

export type ComponentState = 'operational' | 'degraded' | 'down' | 'maintenance' | 'unknown';

/** Where each check stands now, from the latest run of each agent that has reported recently. */
export async function currentStates(
  db: Db,
  orgId: string,
  checkIds: string[],
): Promise<Map<string, ComponentState>> {
  const out = new Map<string, ComponentState>();
  if (!checkIds.length) return out;
  const { rows } = await db.query(
    `SELECT r.check_id, r.status, r.maintenance, r.ts, c.interval_seconds, c.enabled, (rr.suite = 'agent-silent') AS silent
     FROM run_latest r JOIN checks c ON c.id = r.check_id
     LEFT JOIN runs rr ON rr.uid = r.uid AND rr.ts = r.ts AND rr.check_id = r.check_id
     WHERE r.org_id = $1 AND r.check_id = ANY($2)`,
    [orgId, checkIds],
  );
  const now = Date.now();
  for (const id of checkIds) {
    const mine = rows.filter(
      (r) =>
        r.check_id === id &&
        r.enabled &&
        !r.silent && // "no agent is running this check" says nothing about the target: it reads as unknown, not down
        now - new Date(r.ts).getTime() < Math.max(3 * r.interval_seconds, 180) * 1000,
    );
    if (!mine.length) {
      out.set(id, 'unknown');
      continue;
    }
    const failed = mine.filter((r) => r.status === 'failed');
    if (failed.length && failed.every((r) => r.maintenance)) out.set(id, 'maintenance');
    else if (failed.length === mine.length) out.set(id, 'down');
    else if (failed.length) out.set(id, 'degraded');
    else out.set(id, 'operational');
  }
  return out;
}

/** One availability figure per UTC day for the last `days` days, oldest first (null = no runs that day). */
export async function dailyAvailability(
  db: Db,
  orgId: string,
  checkIds: string[],
  days: number,
): Promise<Map<string, (number | null)[]>> {
  const out = new Map<string, (number | null)[]>(
    checkIds.map((id) => [id, new Array(days).fill(null)]),
  );
  if (!checkIds.length) return out;
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const { rows } = await db.query(
    `SELECT check_id, to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS total, count(*) FILTER (WHERE status = 'passed')::int AS passed
     FROM runs WHERE org_id = $1 AND check_id = ANY($2) AND ts >= $3 AND NOT maintenance AND NOT manual AND suite IS DISTINCT FROM 'agent-silent' GROUP BY 1, 2`,
    [orgId, checkIds, start],
  );
  for (const r of rows) {
    const idx = Math.round((Date.parse(`${r.day}T00:00:00Z`) - start.getTime()) / 86400000);
    const arr = out.get(r.check_id);
    if (arr && idx >= 0 && idx < days && r.total) arr[idx] = round((100 * r.passed) / r.total, 2);
  }
  return out;
}

/**
 * Availability over the same days dailyAvailability draws: passed runs over all runs, so a busy day counts for more than a quiet one (the average of the daily
 * percentages would let a day with two runs weigh as much as a day with a thousand, and would disagree with the SLA report).
 */
export async function windowAvailability(
  db: Db,
  orgId: string,
  checkIds: string[],
  days: number,
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>(checkIds.map((id) => [id, null]));
  if (!checkIds.length) return out;
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const { rows } = await db.query(
    `SELECT check_id, count(*)::int AS total, count(*) FILTER (WHERE status = 'passed')::int AS passed
     FROM runs WHERE org_id = $1 AND check_id = ANY($2) AND ts >= $3 AND NOT maintenance AND NOT manual AND suite IS DISTINCT FROM 'agent-silent' GROUP BY 1`,
    [orgId, checkIds, start],
  );
  for (const r of rows) if (r.total) out.set(r.check_id, round((100 * r.passed) / r.total, 2));
  return out;
}
