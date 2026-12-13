import { type UsualBand, usualBand } from './usualband';
import type { Db } from './db';
import type { ChartSpec } from './charts';
import { vitalByKey } from './vitals';
import { agentColors } from './agentcolor';

import { PHASE_COLOR, SEQUENTIAL_TYPES, stepLabel } from './stepphases';

const COLORS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)'];
const RAW_LIMIT = 3000; // up to this many runs are drawn one point each; more are grouped into buckets of about a pixel, each keeping its average and its range
const BUCKETS = 600; // how many points a longer window is drawn with

export interface SeriesPart {
  /** Seconds one point covers: the bucket of an averaged point, the usual gap between runs for a point that is one run. */
  bin: number;
  /** Every point is one run (an instant), not an average of the runs of a bucket. */
  exact?: boolean;
  unit: 'ms' | 'count' | 'score' | 'pct';
  label: string;
  /** The one agent every line is from, when several measures are drawn for one place. */
  agent?: string;
  series: ChartSpec['series'];
  marks: NonNullable<ChartSpec['marks']>;
  /** the usual range of the run's time from the one place drawn, behind its line */
  usual?: UsualBand;
}

export const PING_METRICS = {
  'ping:sent': { label: 'Packets sent', unit: 'count', key: 'sent' },
  'ping:received': { label: 'Packets answered', unit: 'count', key: 'received' },
  'ping:min': { label: 'Fastest answer', unit: 'ms', key: 'min_ms' },
  'ping:avg': { label: 'Average answer', unit: 'ms', key: 'avg_ms' },
  'ping:max': { label: 'Slowest answer', unit: 'ms', key: 'max_ms' },
} as const;
export type PingMetric = keyof typeof PING_METRICS;
const isPing = (s: string): s is PingMetric => s in PING_METRICS;

/** What the chart can show for a browser check: the whole transaction, one step, or how many requests were made or failed. */
export type Metric =
  | 'total'
  | 'requests'
  | 'failed_requests'
  | 'ttfb'
  | 'size'
  | 'redirects'
  | 'status'
  | `statusclass:${1 | 2 | 3 | 4 | 5}xx`
  | PingMetric
  | `stepok:${string}`
  | `step:${string}`
  | `vital:${string}`
  | NetMetric;

/** Measures of the network path, kept whether the run passed or failed: loss matters most in the runs that went wrong. */
export const NET_METRICS = {
  'net:loss': { label: 'Packet loss to the destination', unit: 'pct' },
  'net:jitter': { label: 'Jitter on the path', unit: 'ms' },
  'net:hops': { label: 'Hops to the destination', unit: 'count' },
  'proxy:loss': { label: 'Packet loss to the proxy', unit: 'pct' },
  'proxy:latency': { label: 'Latency to the proxy', unit: 'ms' },
  'proxy:jitter': { label: 'Jitter to the proxy', unit: 'ms' },
  'tcp:retrans_pct': { label: 'TCP segments sent again (% of sent)', unit: 'pct' },
  'tcp:retrans': { label: 'TCP segments sent again', unit: 'count' },
  'tcp:rtt': { label: 'TCP round trip', unit: 'ms' },
  'tcp:ooo': { label: 'TCP segments arrived out of order', unit: 'count' },
} as const;
export type NetMetric = keyof typeof NET_METRICS;
const isNet = (s: string): s is NetMetric => s in NET_METRICS;

const jnum = (...path: string[]) => {
  const at = `r.extra #> '{data,${path.join(',')}}'`;
  return `(CASE WHEN jsonb_typeof(${at}) = 'number' THEN (${at})::float8 END)`;
};
const NET_SQL: Record<NetMetric, string> = {
  'net:loss': 'r.dest_loss_pct',
  'net:jitter': jnum('jitter_ms'),
  'net:hops': jnum('hop_count'),
  // only when the run went through a proxy that was measured
  'proxy:loss': `(CASE WHEN r.extra #> '{data,proxy,used}' = 'true'::jsonb THEN ${jnum('proxy', 'loss_pct')} END)`,
  'proxy:latency': `(CASE WHEN r.extra #> '{data,proxy,used}' = 'true'::jsonb THEN ${jnum('proxy', 'avg_ms')} END)`,
  'proxy:jitter': `(CASE WHEN r.extra #> '{data,proxy,used}' = 'true'::jsonb THEN ${jnum('proxy', 'jitter_ms')} END)`,
  // the operating system's own counters for the check's connection (Linux agents, HTTP and API checks)
  'tcp:retrans_pct': jnum('tcp', 'retransmit_pct'),
  'tcp:retrans': jnum('tcp', 'retransmits'),
  'tcp:rtt': jnum('tcp', 'rtt_ms'),
  'tcp:ooo': jnum('tcp', 'out_of_order'),
};
export const parseMetric = (v: unknown): Metric => {
  const s = String(v ?? '');
  if (s === 'requests' || s === 'failed_requests') return s;
  if (s.startsWith('step:') && s.length > 5 && s.length < 130) return s as Metric;
  if (s.startsWith('vital:') && vitalByKey(s.slice(6))) return s as Metric;
  if (isNet(s)) return s;
  return 'total';
};

/** Most measures one chart overlays: more than the palette has colours for would only be a tangle. */
export const MAX_METRICS = 10;

const isMetric = (s: string): s is Metric =>
  s === 'total' ||
  s === 'requests' ||
  s === 'failed_requests' ||
  s === 'ttfb' ||
  s === 'size' ||
  s === 'redirects' ||
  s === 'status' ||
  /^statusclass:[1-5]xx$/.test(s) ||
  isPing(s) ||
  (s.startsWith('stepok:') && s.length > 7 && s.length < 134) ||
  isNet(s) ||
  (s.startsWith('step:') && s.length > 5 && s.length < 130) ||
  (s.startsWith('vital:') && !!vitalByKey(s.slice(6)));

/** The measures a request asks for (`metric=a&metric=b`): the valid ones, each once, at most MAX_METRICS; the whole transaction when none is. */
export const parseMetrics = (v: unknown): Metric[] => {
  const asked = (Array.isArray(v) ? v : [v]).map((x) => String(x ?? ''));
  const out = [...new Set(asked.filter(isMetric))].slice(0, MAX_METRICS);
  return out.length ? out : ['total'];
};

/**
 * Several measures of one check on one chart. A chart has one scale, so only the measures in the unit of the first one are drawn
 * (times with times; request counts and scores each stand alone). One measure is drawn for every agent, so places can be compared.
 * Several measures are drawn for one agent when one is given, because the same phase from four places is four lines of one colour
 * that nobody can tell apart. Without an agent, every line is named for its measure and its agent.
 */
export async function checkSeriesMulti(
  db: Db,
  orgId: string,
  checkId: string,
  from: Date,
  to: Date,
  metrics: Metric[],
  agent?: string,
  /** The kind of check: names its steps the way the rest of the page does, and says whether its steps add up to the run. */
  suite?: string,
): Promise<SeriesPart> {
  if (metrics.length === 1) {
    const one = await checkSeries(db, orgId, checkId, from, to, metrics[0], undefined, suite);
    // the run's time from one place: its usual range goes behind it (several places would be a muddle of bands)
    if (metrics[0] === 'total' && one.series.length === 1) {
      const band = await usualBand(
        db,
        orgId,
        checkId,
        one.series[0].id,
        one.series[0].id,
        from,
        to,
      );
      if (band) one.usual = band;
    }
    return one;
  }
  const parts = await Promise.all(
    metrics.map((m) => checkSeries(db, orgId, checkId, from, to, m, agent || undefined, suite)),
  );
  // The steps of a check whose steps follow one another add up to its run: drawn for one place they are layers under the run's
  // own line, so the height of each layer is that step's share and the top of the pile meets the line.
  const stack =
    !!agent &&
    !!suite &&
    SEQUENTIAL_TYPES.has(suite) &&
    metrics.filter((m) => m.startsWith('step:')).length >= 2;
  const same = parts
    .map((p, i) => ({ p, m: metrics[i] }))
    .filter((x) => x.p.unit === parts[0].unit);
  const lines = same.flatMap(({ p, m }) =>
    p.series.map((s) => ({
      ...s,
      id: `${m}|${s.id}`,
      label: p.series.length > 1 ? `${p.label} · ${s.label}` : p.label,
    })),
  );
  return {
    bin: parts[0].bin,
    exact: parts.every((p) => p.exact),
    unit: parts[0].unit,
    label: same.map((x) => x.p.label).join(', '),
    ...(agent ? { agent } : {}),
    series: lines.slice(0, MAX_METRICS * 2).map((s, i) => ({
      ...s,
      ...(stack && s.id.startsWith('step:') ? { stack: true } : {}),
      // a phase of a request keeps its own colour wherever it is drawn: in the bar of a run, and here
      color:
        s.id.split('|')[0] === 'total' && metrics.length > 1
          ? 'var(--ink)'
          : (PHASE_COLOR[s.id.split('|')[0].replace(/^step:/, '')] ?? COLORS[i % COLORS.length]),
    })),
    marks: parts[0].marks,
    ...(await (async () => {
      const total = lines.find((l) => l.id.split('|')[0] === 'total');
      if (!agent || !total || parts[0].unit !== 'ms') return {};
      const band = await usualBand(db, orgId, checkId, agent, total.id, from, to);
      return band ? { usual: band } : {};
    })()),
  };
}

/** The usual time between two runs of one agent, in whole seconds (at least 1): what one point of a chart of single runs stands for. */
function usualGap(rows: { agent_id: unknown; ts: unknown }[]): number {
  const last = new Map<string, number>();
  const gaps: number[] = [];
  for (const r of rows) {
    const t = new Date(r.ts as string).getTime();
    const a = String(r.agent_id);
    const prev = last.get(a);
    if (prev !== undefined && t > prev) gaps.push(t - prev);
    last.set(a, t);
  }
  if (!gaps.length) return 60;
  gaps.sort((x, y) => x - y);
  return Math.max(1, Math.round(gaps[Math.floor(gaps.length / 2)] / 1000));
}

const round3 = (v: unknown, counts: boolean) =>
  counts ? Math.round(Number(v) * 10) / 10 : Math.round(Number(v));

/** How a measure is read from a run: the join it needs, the value, and whether failed runs keep a value (counts and network measures do). A step's name is `$5`. */
function metricSql(metric: Metric) {
  const stepok = metric.startsWith('stepok:') ? metric.slice(7) : null;
  const step = metric.startsWith('step:') ? metric.slice(5) : stepok;
  const ping = isPing(metric) ? PING_METRICS[metric] : null;
  const sclass = metric.startsWith('statusclass:') ? Number(metric[12]) : null; // 2 for "2xx"
  const vital = metric.startsWith('vital:') ? (vitalByKey(metric.slice(6)) ?? null) : null; // the worst page of the run
  const join = step
    ? 'LEFT JOIN run_steps s ON s.run_uid = r.uid AND s.step = $5'
    : vital
      ? `LEFT JOIN (SELECT run_uid, max(${vital.key === 'cls' ? 'cls' : vital.key === 'inp_ms' ? 'inp_ms' : vital.key}) AS v FROM page_perf GROUP BY run_uid) pp ON pp.run_uid = r.uid`
      : '';
  const net = isNet(metric) ? metric : null;
  // the step a failed run broke on is the last one it started (the same reading the run view makes)
  const lastStep = `(SELECT x->>'step' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.extra->'data'->'step_spans') = 'array' THEN r.extra->'data'->'step_spans' ELSE '[]'::jsonb END) x ORDER BY (x->>'startMs')::numeric DESC LIMIT 1)`;
  const val = net
    ? NET_SQL[net]
    : stepok
      ? `CASE WHEN s.ms IS NULL THEN NULL WHEN r.status = 'failed' AND ${lastStep} = $5 THEN 0 ELSE 100 END`
      : ping
        ? `(r.extra->'data'->>'${ping.key}')::numeric`
        : sclass !== null
          ? // the share of runs whose answer was in that class, once averaged over a stretch of time
            `(CASE WHEN r.extra->'data'->>'status_code' IS NULL THEN NULL WHEN floor((r.extra->'data'->>'status_code')::numeric / 100) = ${sclass} THEN 100 ELSE 0 END)`
          : metric === 'status'
            ? "(r.extra->'data'->>'status_code')::numeric"
            : step
              ? 's.ms'
              : vital
                ? 'pp.v'
                : metric === 'requests'
                  ? 'r.request_count'
                  : metric === 'failed_requests'
                    ? 'r.failed_requests'
                    : metric === 'ttfb'
                      ? "(r.extra->'data'->>'ttfb_ms')::numeric"
                      : metric === 'size'
                        ? "COALESCE(r.extra->'data'->'response'->>'body_bytes', r.extra->'data'->>'bytes')::numeric"
                        : metric === 'redirects'
                          ? "COALESCE((r.extra->'data'->'redirects'->>'count')::numeric, 0)"
                          : 'r.duration_ms';
  // counts and network measures are kept for a failed run too
  const counts =
    metric === 'requests' ||
    metric === 'failed_requests' ||
    metric === 'size' ||
    metric === 'redirects' ||
    metric === 'status' ||
    sclass !== null ||
    stepok !== null ||
    ping?.unit === 'count' ||
    net !== null;
  return { step, stepok, sclass, ping, vital, join, net, val, counts };
}

/**
 * One metric of one check between two moments, per agent. A short window shows every run; a long
 * one shows buckets
 * (the average, and how many runs failed), so a 30-day view is as quick to load as a 1-hour one.
 * On-demand tests are left out, like they are from every other number.
 */
export async function checkSeries(
  db: Db,
  orgId: string,
  checkId: string,
  from: Date,
  to: Date,
  metric: Metric = 'total',
  agent?: string,
  suite?: string,
): Promise<SeriesPart> {
  const { step, stepok, sclass, ping, vital, join, net, val, counts } = metricSql(metric);
  const unit = net
    ? NET_METRICS[net].unit
    : stepok || sclass !== null
      ? ('pct' as const)
      : ping
        ? ping.unit
        : counts
          ? ('count' as const)
          : vital?.unit === 'score'
            ? ('score' as const)
            : ('ms' as const);
  const label = net
    ? NET_METRICS[net].label
    : stepok
      ? `Step succeeded: ${stepLabel(stepok, suite ?? 'browser')}`
      : ping
        ? ping.label
        : sclass !== null
          ? `Answers in ${sclass}xx (% of runs)`
          : metric === 'status'
            ? 'HTTP status code'
            : vital
              ? `${vital.short}: ${vital.name}`
              : step
                ? suite && suite !== 'browser'
                  ? stepLabel(step, suite)
                  : `Step: ${stepLabel(step, 'browser')}`
                : metric === 'ttfb'
                  ? 'Time to first byte'
                  : metric === 'size'
                    ? 'Response size (bytes)'
                    : metric === 'redirects'
                      ? 'Redirects per run'
                      : metric === 'requests'
                        ? 'Requests per run'
                        : metric === 'failed_requests'
                          ? 'Failed requests per run'
                          : 'Transaction time';
  const args: unknown[] = [checkId, orgId, from, to, ...(step ? [step] : [])]; // $5 is the step name, only when there is one
  // one agent only, when one is given: its runs and its failures, nobody else's
  if (agent) args.push(agent);
  const onlyAgent = agent ? ` AND r.agent_id = $${args.length}` : '';
  const where = `r.check_id = $1 AND r.org_id = $2 AND r.ts >= $3 AND r.ts <= $4 AND NOT COALESCE(r.maintenance, false)${onlyAgent}`;
  const usable = counts ? `${val} IS NOT NULL` : `r.status = 'passed' AND ${val} IS NOT NULL`;
  const colors = await agentColors(db, orgId, checkId); // an agent keeps its colour whichever agents the window holds
  const n = (await db.query(`SELECT count(*)::int AS n FROM runs r ${join} WHERE ${where}`, args))
    .rows[0].n as number;
  if (n <= RAW_LIMIT) {
    const rows = (
      await db.query(
        `SELECT r.uid, r.ts, r.agent_id, r.status, ${val} AS v FROM runs r ${join} WHERE ${where} ORDER BY r.ts`,
        args,
      )
    ).rows;
    const agents = [...new Set(rows.map((r) => r.agent_id as string))].slice(0, 6);
    return {
      bin: usualGap(rows),
      exact: true,
      unit,
      label,
      series: agents.map((a, i) => ({
        id: a,
        agent: a,
        label: a,
        color: colors.get(a) ?? COLORS[i % COLORS.length],
        width: 2,
        points: rows
          // a failed run is a gap in the line, not a stretch the line runs across as if the check had passed
          .filter((r) => r.agent_id === a && ((r.status === 'failed' && !net) || r.v !== null))
          .map(
            (r) =>
              [
                new Date(r.ts).getTime(),
                r.v !== null && (counts || r.status === 'passed') ? Number(r.v) : null,
                { uid: String(r.uid) },
              ] as [number, number | null, Record<string, unknown>],
          ),
      })),
      marks: rows
        .filter((r) => r.status === 'failed')
        .map((r) => ({
          t: new Date(r.ts).getTime(),
          w: 0,
          n: 1,
          uid: String(r.uid),
          a: String(r.agent_id),
          // how long the failed run went on (to its timeout, or to where it broke): the chart places its marker there
          ...(r.v !== null && Number.isFinite(Number(r.v)) ? { v: Number(r.v) } : {}),
        })),
    };
  }
  const bin = Math.max(1, Math.ceil((to.getTime() - from.getTime()) / 1000 / BUCKETS));
  const rows = (
    await db.query(
      `SELECT r.agent_id, date_bin(make_interval(secs => $${args.length + 1}), r.ts, timestamptz '2000-01-01') AS t, avg(${val}) FILTER (WHERE ${usable}) AS v,
            count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
            min(${val}) FILTER (WHERE ${usable}) AS lo, max(${val}) FILTER (WHERE ${usable}) AS hi,
            (array_agg(r.uid ORDER BY (${usable}) DESC, ${val} DESC NULLS LAST))[1] AS uid
     FROM runs r ${join} WHERE ${where} GROUP BY 1, 2 ORDER BY 2`,
      [...args, bin],
    )
  ).rows;
  const agents = [...new Set(rows.map((r) => r.agent_id as string))].slice(0, 6);
  return {
    bin,
    unit,
    label,
    series: agents.map((a, i) => ({
      id: a,
      agent: a,
      label: a,
      color: colors.get(a) ?? COLORS[i % COLORS.length],
      width: 2,
      // a stretch in which every run failed has no value: a gap in the line
      points: rows
        .filter((r) => r.agent_id === a)
        .map(
          (r) =>
            [
              new Date(r.t).getTime(),
              r.v === null
                ? null
                : counts
                  ? Math.round(Number(r.v) * 10) / 10
                  : Math.round(Number(r.v)),
              // the run a click opens: the slowest of those the point averages (for a network measure, the one with the most loss)
              {
                runs: r.runs,
                failed: r.failed,
                // the range the average hides: the fastest and the slowest (for loss, the least and the most) of the runs in it
                ...(r.lo === null || r.runs < 2
                  ? {}
                  : { min: round3(r.lo, counts), max: round3(r.hi, counts) }),
                uid: r.uid ? String(r.uid) : undefined,
              },
            ] as [number, number | null, Record<string, unknown>],
        ),
    })),
    // one marker per agent and interval, so the chart can say which location the failures were at
    marks: rows
      .filter((r) => r.failed > 0)
      .map((r) => ({
        t: new Date(r.t).getTime(),
        w: bin * 1000,
        n: r.failed as number,
        of: r.runs as number,
        a: String(r.agent_id),
      })),
  };
}

export interface Overview {
  from: number;
  to: number;
  bin: number;
  points: [number, number | null][];
  /** [bucket start, failed runs, the agent they ran on] */
  fails: [number, number, string][];
  /** each agent's colour, when more than one has run the check */
  hues?: Record<string, string>;
}

const PRESETS = [86400_000, 7 * 86400_000, 30 * 86400_000];

/**
 * The history the page can navigate, small enough to draw as a strip: average response and failures
 * per bucket.
 * The strip covers the smallest of 24 hours, 7 days and 30 days that holds all the data, so a range
 * button always means
 * what it says (and a button that reaches further back than there is history can be turned off, not
 * left to look broken).
 */
export async function checkOverview(
  db: Db,
  orgId: string,
  checkId: string,
  metric: Metric = 'total',
): Promise<Overview | null> {
  const first = (
    await db.query(
      `SELECT min(ts) AS t FROM runs WHERE check_id = $1 AND org_id = $2 AND NOT COALESCE(maintenance, false)`,
      [checkId, orgId],
    )
  ).rows[0]?.t as Date | null;
  if (!first) return null;
  const to = Date.now();
  const age = to - new Date(first).getTime();
  const span = PRESETS.find((p) => age <= p) ?? PRESETS[PRESETS.length - 1];
  const start = to - span;
  const bin = Math.max(60, Math.ceil(span / 1000 / 160));
  // the strip draws the measure the chart shows (the same value, the same bucketing), so a click on the strip and a look at the chart agree
  const { step, join, val, counts } = metricSql(metric);
  const usable = counts ? `${val} IS NOT NULL` : `r.status = 'passed' AND ${val} IS NOT NULL`;
  const args: unknown[] = [checkId, orgId, bin, new Date(start), ...(step ? [step] : [])];
  const rows = (
    await db.query(
      `SELECT r.agent_id, date_bin(make_interval(secs => $3), r.ts, timestamptz '2000-01-01') AS t, sum(${val}) FILTER (WHERE ${usable}) AS sv, count(*) FILTER (WHERE ${usable})::int AS nv, count(*) FILTER (WHERE r.status = 'failed')::int AS failed
     FROM runs r ${join} WHERE r.check_id = $1 AND r.org_id = $2 AND r.ts >= $4 AND NOT COALESCE(r.maintenance, false) GROUP BY 1, 2 ORDER BY 2`,
      args,
    )
  ).rows;
  // the strip is the check as a whole: the average of every agent's good runs. A failure at one place does not break the line the others draw;
  // it is a tick in that agent's colour.
  const byT = new Map<number, { sv: number; nv: number }>();
  for (const r of rows) {
    const t = new Date(r.t).getTime();
    const b = byT.get(t) ?? { sv: 0, nv: 0 };
    // an agent whose runs failed in the stretch has no response time there (its line breaks); the agents that passed still count
    if (r.nv > 0 && (counts || r.failed === 0)) {
      b.sv += Number(r.sv);
      b.nv += r.nv as number;
    }
    byT.set(t, b);
  }
  const hues = await agentColors(db, orgId, checkId);
  return {
    from: start,
    to,
    bin,
    points: [...byT.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([t, b]) => {
        // a stretch in which every run failed has no response time (the line breaks); a loss or a count is still a number there
        const v = b.nv === 0 ? null : b.sv / b.nv;
        return [t, v === null ? null : Math.round(v * (counts ? 10 : 1)) / (counts ? 10 : 1)] as [
          number,
          number | null,
        ];
      }),
    fails: rows
      .filter((r) => r.failed > 0)
      .map(
        (r) =>
          [new Date(r.t).getTime(), r.failed as number, String(r.agent_id)] as [
            number,
            number,
            string,
          ],
      ),
    ...(hues.size > 1 ? { hues: Object.fromEntries(hues) } : {}),
  };
}
