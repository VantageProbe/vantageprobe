import type { Db } from './db';
import { sketchQuantile } from './storage';

/**
 * One engine for every question across the data: pick a measure, a statistic, a time range, filters, and what to split by, and get a
 * series per group plus one number per group for the whole range. The Explore page, dashboard widgets and the query API all ask it.
 *
 * Four sources, each with its own measures, ways to split and filters:
 *   runs     every check's runs (times, phases, network path, Web Vitals, availability, failures)
 *   rum      real users' page views
 *   devices  employee devices' samples (Wi-Fi, gateway, VPN, DNS, CPU, memory)
 *   apps     what employees' browsers saw of each app
 *
 * Times are of runs that passed, as everywhere else (a run that timed out is a failure, not a slow answer); network measures keep
 * every run, because loss matters most in the runs that went wrong. Runs on demand and in maintenance are left out.
 *
 * A long range of run times or availability reads the hourly rollups, merging their percentile sketches (within 1% of the true
 * percentile), plus raw runs for the hours not rolled up yet; everything else reads raw rows.
 */

export type Source = 'runs' | 'rum' | 'devices' | 'apps';
export type Unit = 'ms' | 'pct' | 'count' | 'score';
export type Stat = 'avg' | 'p50' | 'p75' | 'p90' | 'p95' | 'p99' | 'min' | 'max' | 'sum' | 'ratio';
type Kind = 'value' | 'wavg' | 'sum' | 'ratio';

export interface Measure {
  label: string;
  unit: Unit;
  source: Source;
  kind: Kind;
  /** SQL for the value (value, wavg), the summand (sum) or the numerator (ratio). */
  expr: string;
  /** wavg: the weight; ratio: the denominator. */
  den?: string;
  /** Lower is better (times, loss) unless said otherwise: what "worst first" means. */
  better?: 'low' | 'high';
  /** What the hourly rollups can answer for this measure. */
  rollup?: 'duration' | 'runs' | 'failures' | 'availability';
  /** A short note on what is counted. */
  note?: string;
}

const passedOnly = (e: string) => `(CASE WHEN r.status = 'passed' THEN ${e} END)`;
const jnum = (...p: string[]) =>
  `(CASE WHEN jsonb_typeof(r.extra #> '{data,${p.join(',')}}') = 'number' THEN (r.extra #>> '{data,${p.join(',')}}')::float8 END)`;
const proxied = (e: string) =>
  `(CASE WHEN r.extra #> '{data,proxy,used}' = 'true'::jsonb THEN ${e} END)`;
const phase = (s: string) =>
  passedOnly(`(SELECT st.ms FROM run_steps st WHERE st.run_uid = r.uid AND st.step = '${s}')`);
const vital = (col: string) =>
  passedOnly(`(SELECT max(pp.${col})::float8 FROM page_perf pp WHERE pp.run_uid = r.uid)`);

export const MEASURES: Record<string, Measure> = {
  duration: {
    label: 'Run time',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: passedOnly('r.duration_ms'),
    rollup: 'duration',
    note: 'runs that passed',
  },
  availability: {
    label: 'Availability',
    unit: 'pct',
    source: 'runs',
    kind: 'ratio',
    expr: `(r.status = 'passed')::int`,
    den: '1',
    better: 'high',
    rollup: 'availability',
  },
  failures: {
    label: 'Failed runs',
    unit: 'count',
    source: 'runs',
    kind: 'sum',
    expr: `(r.status <> 'passed')::int`,
    rollup: 'failures',
  },
  runs: {
    label: 'Runs',
    unit: 'count',
    source: 'runs',
    kind: 'sum',
    expr: '1',
    rollup: 'runs',
    better: 'high',
  },
  'phase:dns': {
    label: 'DNS lookup',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: phase('dns'),
  },
  'phase:connect': {
    label: 'Connect',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: phase('connect'),
  },
  'phase:tls': {
    label: 'TLS handshake',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: phase('tls'),
  },
  'phase:wait': {
    label: 'Wait for the server',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: phase('wait'),
  },
  'phase:download': {
    label: 'Download',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: phase('download'),
  },
  'net:loss': {
    label: 'Packet loss to the destination',
    unit: 'pct',
    source: 'runs',
    kind: 'value',
    expr: 'r.dest_loss_pct',
  },
  'net:jitter': {
    label: 'Jitter on the path',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: jnum('jitter_ms'),
  },
  'net:hops': {
    label: 'Hops to the destination',
    unit: 'count',
    source: 'runs',
    kind: 'value',
    expr: jnum('hop_count'),
  },
  'proxy:latency': {
    label: 'Latency to the proxy',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: proxied(jnum('proxy', 'avg_ms')),
  },
  'proxy:loss': {
    label: 'Packet loss to the proxy',
    unit: 'pct',
    source: 'runs',
    kind: 'value',
    expr: proxied(jnum('proxy', 'loss_pct')),
  },
  'vital:lcp': {
    label: 'Largest Contentful Paint (checks)',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: vital('lcp_ms'),
    note: 'slowest page of each run',
  },
  'vital:fcp': {
    label: 'First Contentful Paint (checks)',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: vital('fcp_ms'),
    note: 'slowest page of each run',
  },
  'vital:ttfb': {
    label: 'Time to first byte (checks)',
    unit: 'ms',
    source: 'runs',
    kind: 'value',
    expr: vital('ttfb_ms'),
    note: 'slowest page of each run',
  },
  'vital:cls': {
    label: 'Cumulative Layout Shift (checks)',
    unit: 'score',
    source: 'runs',
    kind: 'value',
    expr: vital('cls'),
    note: 'worst page of each run',
  },
  requests: {
    label: 'Requests per run',
    unit: 'count',
    source: 'runs',
    kind: 'value',
    expr: passedOnly('r.request_count'),
  },
  failed_requests: {
    label: 'Failed requests per run',
    unit: 'count',
    source: 'runs',
    kind: 'value',
    expr: 'r.failed_requests',
  },

  'rum:lcp': {
    label: 'Largest Contentful Paint (real users)',
    unit: 'ms',
    source: 'rum',
    kind: 'value',
    expr: 'v.lcp_ms',
  },
  'rum:inp': {
    label: 'Interaction to Next Paint (real users)',
    unit: 'ms',
    source: 'rum',
    kind: 'value',
    expr: 'v.inp_ms',
  },
  'rum:cls': {
    label: 'Cumulative Layout Shift (real users)',
    unit: 'score',
    source: 'rum',
    kind: 'value',
    expr: 'v.cls',
  },
  'rum:ttfb': {
    label: 'Time to first byte (real users)',
    unit: 'ms',
    source: 'rum',
    kind: 'value',
    expr: 'v.ttfb_ms',
  },
  'rum:fcp': {
    label: 'First Contentful Paint (real users)',
    unit: 'ms',
    source: 'rum',
    kind: 'value',
    expr: 'v.fcp_ms',
  },
  'rum:load': {
    label: 'Page load (real users)',
    unit: 'ms',
    source: 'rum',
    kind: 'value',
    expr: 'v.load_ms',
  },
  'rum:views': {
    label: 'Page views',
    unit: 'count',
    source: 'rum',
    kind: 'sum',
    expr: '1',
    better: 'high',
  },
  'rum:errors': {
    label: 'JavaScript errors',
    unit: 'count',
    source: 'rum',
    kind: 'sum',
    expr: 'v.errors',
  },

  'device:gateway': {
    label: 'Gateway latency',
    unit: 'ms',
    source: 'devices',
    kind: 'value',
    expr: 'x.gateway_ms',
  },
  'device:gateway_loss': {
    label: 'Gateway packet loss',
    unit: 'pct',
    source: 'devices',
    kind: 'value',
    expr: 'x.gateway_loss',
  },
  'device:vpn_gateway': {
    label: 'VPN gateway latency',
    unit: 'ms',
    source: 'devices',
    kind: 'value',
    expr: 'x.vpn_gateway_ms',
  },
  'device:dns': {
    label: 'DNS lookup (devices)',
    unit: 'ms',
    source: 'devices',
    kind: 'value',
    expr: 'x.dns_ms',
  },
  'device:signal': {
    label: 'Wi-Fi signal',
    unit: 'pct',
    source: 'devices',
    kind: 'value',
    expr: 'x.signal_pct',
    better: 'high',
  },
  'device:cpu': {
    label: 'CPU in use',
    unit: 'pct',
    source: 'devices',
    kind: 'value',
    expr: 'x.cpu',
  },
  'device:memory': {
    label: 'Memory in use',
    unit: 'pct',
    source: 'devices',
    kind: 'value',
    expr: 'x.mem',
  },

  'app:response': {
    label: 'App response time (employees)',
    unit: 'ms',
    source: 'apps',
    kind: 'wavg',
    expr: 'm.total_p50',
    den: 'm.requests',
    note: "each minute's median, weighted by requests",
  },
  'app:ttfb': {
    label: 'App time to first byte (employees)',
    unit: 'ms',
    source: 'apps',
    kind: 'wavg',
    expr: 'm.ttfb_p50',
    den: 'm.requests',
    note: "each minute's median, weighted by requests",
  },
  'app:requests': {
    label: 'App requests',
    unit: 'count',
    source: 'apps',
    kind: 'sum',
    expr: 'm.requests',
    better: 'high',
  },
  'app:errors': {
    label: 'App errors',
    unit: 'count',
    source: 'apps',
    kind: 'sum',
    expr: 'm.errors',
  },
  'app:error_rate': {
    label: 'App error rate',
    unit: 'pct',
    source: 'apps',
    kind: 'ratio',
    expr: 'm.errors',
    den: 'm.requests',
  },
};

interface SourceDef {
  label: string;
  from: string;
  time: string;
  /** The team's rows, and anything always left out. $1 is the team. */
  where: string;
  /** How to split: key and label expressions. */
  by: Record<string, { label: string; key: string; name?: string; join?: string }>;
  /** Filters: the SQL that must hold for each chosen value ($n is an array of text). */
  filters: Record<string, { label: string; sql: (p: string) => string }>;
}

const nz = (e: string, empty: string) => `COALESCE(NULLIF(${e}, ''), '${empty}')`;

export const SOURCES: Record<Source, SourceDef> = {
  runs: {
    label: 'Checks',
    from: `runs r JOIN checks c ON c.id = r.check_id JOIN agents a ON a.id = r.agent_uuid LEFT JOIN environments en ON en.id = c.environment_id`,
    time: 'r.ts',
    where: `r.org_id = $1 AND NOT COALESCE(r.manual, false) AND NOT COALESCE(r.maintenance, false)`,
    by: {
      check: { label: 'Check', key: 'c.slug', name: 'max(c.name)' },
      agent: { label: 'Agent', key: 'a.name' },
      site: { label: 'Site', key: nz('a.site', '(no site)') },
      region: { label: 'Cloud region', key: nz('a.region', '(not in a cloud)') },
      provider: { label: 'Cloud provider', key: nz('a.provider', '(not in a cloud)') },
      group: { label: 'Group', key: nz('c.group_name', '(no group)') },
      type: { label: 'Kind of check', key: 'c.type' },
      tag: {
        label: 'Tag',
        key: 'tg.tag',
        join: `CROSS JOIN LATERAL unnest(CASE WHEN cardinality(c.tags) > 0 THEN c.tags ELSE ARRAY['(no tag)'] END) AS tg(tag)`,
      },
      environment: { label: 'Environment', key: `COALESCE(en.name, '(none)')` },
    },
    filters: {
      check: { label: 'Check', sql: (p) => `c.slug = ANY(${p})` },
      group: { label: 'Group', sql: (p) => `${nz('c.group_name', '(no group)')} = ANY(${p})` },
      tag: {
        label: 'Tag',
        sql: (p) => `(c.tags && ${p} OR (cardinality(c.tags) = 0 AND '(no tag)' = ANY(${p})))`,
      },
      type: { label: 'Kind', sql: (p) => `c.type = ANY(${p})` },
      agent: { label: 'Agent', sql: (p) => `a.name = ANY(${p})` },
      site: { label: 'Site', sql: (p) => `${nz('a.site', '(no site)')} = ANY(${p})` },
      region: {
        label: 'Cloud region',
        sql: (p) => `${nz('a.region', '(not in a cloud)')} = ANY(${p})`,
      },
      provider: {
        label: 'Cloud provider',
        sql: (p) => `${nz('a.provider', '(not in a cloud)')} = ANY(${p})`,
      },
      environment: { label: 'Environment', sql: (p) => `COALESCE(en.name, '(none)') = ANY(${p})` },
    },
  },
  rum: {
    label: 'Real users',
    from: `rum_views v JOIN rum_sites s ON s.id = v.site_id`,
    time: 'v.ts',
    where: `v.org_id = $1`,
    by: {
      site: { label: 'Site', key: 's.name' },
      page: { label: 'Page', key: 'v.page' },
      device: { label: 'Device', key: nz('v.device', 'unknown') },
      browser: { label: 'Browser', key: nz('v.browser', 'unknown') },
      os: { label: 'System', key: nz('v.os', 'unknown') },
      connection: { label: 'Connection', key: nz('v.conn', 'unknown') },
    },
    filters: {
      site: { label: 'Site', sql: (p) => `s.name = ANY(${p})` },
      page: { label: 'Page', sql: (p) => `v.page = ANY(${p})` },
      device: { label: 'Device', sql: (p) => `${nz('v.device', 'unknown')} = ANY(${p})` },
      browser: { label: 'Browser', sql: (p) => `${nz('v.browser', 'unknown')} = ANY(${p})` },
      os: { label: 'System', sql: (p) => `${nz('v.os', 'unknown')} = ANY(${p})` },
      connection: { label: 'Connection', sql: (p) => `${nz('v.conn', 'unknown')} = ANY(${p})` },
    },
  },
  devices: {
    label: 'Employee devices',
    from: `endpoint_samples x JOIN endpoints e ON e.id = x.endpoint_id`,
    time: 'x.ts',
    where: `x.org_id = $1`,
    by: {
      device: { label: 'Device', key: 'e.hostname' },
      group: { label: 'Group', key: nz('e.group_name', '(no group)') },
      connection: { label: 'Connection', key: nz('x.net_type', 'unknown') },
      ssid: { label: 'Wi-Fi network', key: nz('x.ssid', '(not on Wi-Fi)') },
      isp: { label: 'Internet provider', key: nz('e.isp', 'unknown') },
      os: { label: 'System', key: nz('e.os', 'unknown') },
    },
    filters: {
      device: { label: 'Device', sql: (p) => `e.hostname = ANY(${p})` },
      group: { label: 'Group', sql: (p) => `${nz('e.group_name', '(no group)')} = ANY(${p})` },
      connection: { label: 'Connection', sql: (p) => `${nz('x.net_type', 'unknown')} = ANY(${p})` },
      ssid: { label: 'Wi-Fi network', sql: (p) => `${nz('x.ssid', '(not on Wi-Fi)')} = ANY(${p})` },
      isp: { label: 'Internet provider', sql: (p) => `${nz('e.isp', 'unknown')} = ANY(${p})` },
      os: { label: 'System', sql: (p) => `${nz('e.os', 'unknown')} = ANY(${p})` },
    },
  },
  apps: {
    label: "Employees' apps",
    from: `endpoint_app_minutes m JOIN endpoints e ON e.id = m.endpoint_id`,
    time: 'm.ts',
    where: `m.org_id = $1`,
    by: {
      app: { label: 'App', key: 'm.domain' },
      device: { label: 'Device', key: 'e.hostname' },
      group: { label: 'Group', key: nz('e.group_name', '(no group)') },
    },
    filters: {
      app: { label: 'App', sql: (p) => `m.domain = ANY(${p})` },
      device: { label: 'Device', sql: (p) => `e.hostname = ANY(${p})` },
      group: { label: 'Group', sql: (p) => `${nz('e.group_name', '(no group)')} = ANY(${p})` },
    },
  },
};

export const STAT_LABELS: Record<Stat, string> = {
  avg: 'Average',
  p50: 'Median',
  p75: '75th percentile',
  p90: '90th percentile',
  p95: '95th percentile',
  p99: '99th percentile',
  min: 'Lowest',
  max: 'Highest',
  sum: 'Total',
  ratio: 'Share',
};

/** The statistics a measure can be summed up by, the first being its default. */
export function statsFor(m: Measure): Stat[] {
  if (m.kind === 'sum') return ['sum'];
  if (m.kind === 'ratio') return ['ratio'];
  if (m.kind === 'wavg') return ['avg', 'max'];
  const first: Stat = m.source === 'rum' ? 'p75' : m.unit === 'ms' ? 'p95' : 'avg';
  return [
    first,
    ...(['avg', 'p50', 'p75', 'p90', 'p95', 'p99', 'min', 'max'] as Stat[]).filter(
      (s) => s !== first,
    ),
  ];
}

export const RANGES: Record<string, { label: string; seconds: number }> = {
  '1h': { label: '1 hour', seconds: 3600 },
  '6h': { label: '6 hours', seconds: 6 * 3600 },
  '24h': { label: '24 hours', seconds: 86400 },
  '7d': { label: '7 days', seconds: 7 * 86400 },
  '30d': { label: '30 days', seconds: 30 * 86400 },
  '90d': { label: '90 days', seconds: 90 * 86400 },
};

export interface Query {
  measure: string;
  stat?: Stat;
  by?: string;
  from: Date;
  to: Date;
  filters?: Record<string, string[]>;
  /** At most this many series (the worst first); the table always gets every group. Default 6, the chart palette. */
  top?: number;
}

export interface Series {
  key: string;
  label: string;
  points: [number, number | null][];
  /** The whole range in one number. */
  value: number | null;
  /** How many rows (runs, views, samples, minutes) it rests on. */
  n: number;
}

export interface QueryResult {
  measure: string;
  label: string;
  unit: Unit;
  stat: Stat;
  by: string;
  from: string;
  to: string;
  step: number;
  mode: 'raw' | 'rollup';
  better: 'low' | 'high';
  note?: string;
  /** Every group, worst first, with its number for the whole range. */
  groups: Array<{ key: string; label: string; value: number | null; n: number }>;
  /** The worst `top` groups as lines over time. */
  series: Series[];
  /** Everything together, for the whole range. */
  total: { value: number | null; n: number };
}

export class QueryError extends Error {}

/** The key of the row that holds everything together. */
const TOTAL = 'vantageprobe:total';

const STEPS = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
/** A step that gives a chart about 120 points. */
export const stepFor = (seconds: number, min = 60): number =>
  STEPS.find((s) => s >= Math.max(min, seconds / 120)) ?? 86400;

/** Ranges this long (in seconds) are drawn a day per point and read whole days from the daily rollups. */
export const DAILY_FROM = 28 * 86400;

const QUANT: Record<string, number> = { p50: 0.5, p75: 0.75, p90: 0.9, p95: 0.95, p99: 0.99 };

function aggSql(m: Measure, stat: Stat): string {
  const e = m.expr;
  switch (m.kind) {
    case 'sum':
      return `sum(${e})::float8`;
    case 'ratio':
      return `(100.0 * sum(${e}) / NULLIF(sum(${m.den}), 0))::float8`;
    case 'wavg':
      return stat === 'max'
        ? `max(${e})::float8`
        : `(sum(${e} * ${m.den}) / NULLIF(sum(${m.den}) FILTER (WHERE ${e} IS NOT NULL), 0))::float8`;
    default:
      if (stat in QUANT)
        return `percentile_cont(${QUANT[stat]}) WITHIN GROUP (ORDER BY ${e})::float8`;
      if (stat === 'min' || stat === 'max') return `${stat}(${e})::float8`;
      return `avg(${e})::float8`;
  }
}
/** How many rows a group rests on: those with a value, for a value measure. */
const countSql = (m: Measure) =>
  m.kind === 'value' || m.kind === 'wavg' ? `count(${m.expr})` : 'count(*)';

export function parseQuery(q: Record<string, unknown>, now = new Date()): Query {
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const measure = String(one(q.measure) ?? 'duration');
  const m = MEASURES[measure];
  if (!m) throw new QueryError(`unknown measure "${measure}"; GET /api/v1/org/measures lists them`);
  const stats = statsFor(m);
  const stat = (String(one(q.stat) ?? '') as Stat) || stats[0];
  if (!stats.includes(stat))
    throw new QueryError(`${measure} can be summed up by ${stats.join(', ')}`);
  const src = SOURCES[m.source];
  const by = String(one(q.by) ?? '') || 'none';
  if (by !== 'none' && !src.by[by])
    throw new QueryError(`${src.label} can be split by ${Object.keys(src.by).join(', ')}`);
  let to = now;
  let from: Date;
  const range = String(one(q.range) ?? '');
  if (q.from) {
    from = new Date(String(one(q.from)));
    if (q.to) to = new Date(String(one(q.to)));
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to)
      throw new QueryError('from and to must be times, from before to');
  } else from = new Date(to.getTime() - (RANGES[range] ?? RANGES['24h']).seconds * 1000);
  if (to.getTime() - from.getTime() > 400 * 86400_000)
    throw new QueryError('a range is at most 400 days');
  const filters: Record<string, string[]> = {};
  for (const k of Object.keys(src.filters)) {
    const raw = q[k];
    const vals = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
      .flatMap((v) => String(v).split(','))
      .map((v) => v.trim())
      .filter(Boolean)
      .slice(0, 100);
    if (vals.length) filters[k] = vals;
  }
  const top = Math.min(50, Math.max(1, Number(one(q.top)) || 6));
  return { measure, stat, by, from, to, filters, top };
}

/** Runs the query for one team. */
export async function runQuery(db: Db, orgId: string, q: Query): Promise<QueryResult> {
  const m = MEASURES[q.measure];
  if (!m) throw new QueryError(`unknown measure "${q.measure}"`);
  const stat = q.stat ?? statsFor(m)[0];
  const src = SOURCES[m.source];
  const by = q.by && q.by !== 'none' ? src.by[q.by] : null;
  const seconds = (q.to.getTime() - q.from.getTime()) / 1000;
  const useRollup = !!m.rollup && seconds > 2 * 86400 && stat !== 'min';
  // A month or more of rollups is read a day at a time, from the daily tier where it has whole days.
  const step =
    useRollup && seconds >= DAILY_FROM
      ? Math.max(86400, stepFor(seconds, 3600))
      : stepFor(seconds, useRollup ? 3600 : 60);
  const params: unknown[] = [orgId, q.from, q.to];
  const conds: string[] = [];
  for (const [k, vals] of Object.entries(q.filters ?? {})) {
    const f = src.filters[k];
    if (!f || !vals.length) continue;
    params.push(vals);
    conds.push(f.sql(`$${params.length}::text[]`));
  }
  const key = by ? by.key : `'all'`;
  const name = by?.name ?? `max(${key})`;
  const join = by?.join ?? '';
  const better = m.better ?? 'low';

  let rows: Array<{ t: Date | null; key: string; label: string; v: number | null; n: number }>;
  if (useRollup)
    rows = await rollupRows(db, m, stat, params, conds, key, name, join, step, q.from, q.to);
  else {
    const where = [src.where, `${src.time} >= $2`, `${src.time} < $3`, ...conds].join(' AND ');
    const bucket = `to_timestamp(floor(extract(epoch FROM ${src.time}) / ${step}) * ${step})`;
    const agg = aggSql(m, stat);
    const cnt = countSql(m);
    const sql = (grouped: boolean) =>
      `SELECT ${grouped ? `${bucket} AS t` : 'NULL::timestamptz AS t'}, ${key} AS key, ${name} AS label, ${agg} AS v, ${cnt}::int AS n
         FROM ${src.from} ${join} WHERE ${where} GROUP BY ${grouped ? '1, 2' : '2'}`;
    const [series, whole, total] = await Promise.all([
      db.query(sql(true), params),
      db.query(sql(false), params),
      db.query(`SELECT ${agg} AS v, ${cnt}::int AS n FROM ${src.from} WHERE ${where}`, params),
    ]);
    rows = [
      ...whole.rows,
      ...series.rows,
      {
        t: new Date(0),
        key: TOTAL,
        label: '',
        v: total.rows[0]?.v ?? null,
        n: total.rows[0]?.n ?? 0,
      },
    ];
  }
  return shape(q, m, stat, step, useRollup ? 'rollup' : 'raw', better, rows);
}

/** Order, cut and lay out the rows: whole-range rows have t = null, the overall total has the key TOTAL. */
function shape(
  q: Query,
  m: Measure,
  stat: Stat,
  step: number,
  mode: 'raw' | 'rollup',
  better: 'low' | 'high',
  rows: Array<{ t: Date | null; key: string; label: string; v: number | null; n: number }>,
): QueryResult {
  const num = (v: unknown) =>
    v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
  const totalRow = rows.find((r) => r.key === TOTAL);
  const groups = rows
    .filter((r) => r.t === null)
    .map((r) => ({
      key: String(r.key),
      label: String(r.label ?? r.key),
      value: num(r.v),
      n: Number(r.n) || 0,
    }))
    .filter((g) => g.n > 0 || g.value !== null);
  const worse = (a: number | null, b: number | null) =>
    a === null ? 1 : b === null ? -1 : better === 'high' ? a - b : b - a;
  groups.sort((a, b) => worse(a.value, b.value) || a.label.localeCompare(b.label));
  const shown = groups.slice(0, q.top ?? 6);
  const byKey = new Map<string, Array<[number, number | null]>>(shown.map((g) => [g.key, []]));
  for (const r of rows)
    if (r.t !== null && r.key !== TOTAL)
      byKey.get(String(r.key))?.push([new Date(r.t).getTime(), num(r.v)]);
  for (const pts of byKey.values()) pts.sort((a, b) => a[0] - b[0]);
  return {
    measure: q.measure,
    label: m.label,
    unit: m.unit,
    stat,
    by: q.by ?? 'none',
    from: q.from.toISOString(),
    to: q.to.toISOString(),
    step,
    mode,
    better,
    note: m.note,
    groups,
    series: shown.map((g) => ({ ...g, points: byKey.get(g.key) ?? [] })),
    total: { value: num(totalRow?.v), n: Number(totalRow?.n) || 0 },
  };
}

/**
 * Run time, runs, failures and availability over a long range: hourly rollups up to the last hour written, raw runs after it, merged
 * per bucket and group. Percentiles come from the merged sketches. When points are a day apart, whole days come from the daily
 * rollups (one row per check, agent and day instead of 24), and only the ragged ends and the days not yet summed come from the hours.
 * Each answer is one pass over the rows, grouped three ways at once: per point and group, per group, and overall.
 */
async function rollupRows(
  db: Db,
  m: Measure,
  stat: Stat,
  params: unknown[],
  conds: string[],
  keyExpr: string,
  name: string,
  join: string,
  step: number,
  from: Date,
  to: Date,
): Promise<Array<{ t: Date | null; key: string; label: string; v: number | null; n: number }>> {
  // GROUP BY reads a bare string as a column number: cast it so it is a value.
  const key = /^'.*'$/.test(keyExpr) ? `${keyExpr}::text` : keyExpr;
  const DAY = 86400_000;
  // The whole UTC days inside the range: the daily tier answers these, up to its newest day.
  const d0 = new Date(Math.ceil(from.getTime() / DAY) * DAY).toISOString();
  const d1 = new Date(Math.floor(to.getTime() / DAY) * DAY).toISOString();
  const daily = step >= 86400 && d0 < d1;
  // Hours from the rollups, and the same shape built from raw runs for the hours after the last one written.
  const hours = `
    WITH cut AS (SELECT COALESCE(max(hour) + interval '1 hour', $2::timestamptz) AS at FROM run_rollups WHERE org_id = $1),
    ${
      daily
        ? `dd AS (SELECT '${d0}'::timestamptz AS a, LEAST('${d1}'::timestamptz, COALESCE((max(day) + 1)::timestamp AT TIME ZONE 'UTC', '-infinity')) AS b
                 FROM run_rollups_daily WHERE org_id = $1 AND day >= '${d0}'::date),`
        : ''
    }
    raw AS (
      SELECT r.check_id, r.agent_uuid, date_trunc('hour', r.ts) AS hour, r.status, r.duration_ms
        FROM runs r WHERE r.org_id = $1 AND r.ts >= GREATEST($2, (SELECT at FROM cut)) AND r.ts < $3
         AND NOT COALESCE(r.manual, false) AND NOT COALESCE(r.maintenance, false) AND r.agent_uuid IS NOT NULL
    ),
    rawsk AS (
      SELECT check_id, agent_uuid, hour, jsonb_object_agg(k::text, n) AS s FROM (
        SELECT check_id, agent_uuid, hour, ceil(ln(GREATEST(duration_ms, 1)) / ln(1.02))::int AS k, count(*) AS n
          FROM raw WHERE status = 'passed' AND duration_ms IS NOT NULL GROUP BY 1, 2, 3, 4) q GROUP BY 1, 2, 3
    ),
    h AS (
      SELECT check_id, agent_uuid, hour, runs, passed, dur_avg_ms, dur_max_ms, COALESCE(dur_sketch, '{}'::jsonb) AS sk
        FROM run_rollups WHERE org_id = $1 AND hour >= date_trunc('hour', $2::timestamptz) AND hour < $3 AND hour < (SELECT at FROM cut)
        ${daily ? `AND NOT (hour >= (SELECT a FROM dd) AND hour < (SELECT b FROM dd))` : ''}
      UNION ALL
      ${
        daily
          ? `SELECT check_id, agent_uuid, day::timestamp AT TIME ZONE 'UTC', runs, passed, dur_avg_ms, dur_max_ms, COALESCE(dur_sketch, '{}'::jsonb)
        FROM run_rollups_daily WHERE org_id = $1 AND day >= '${d0}'::date AND (day::timestamp AT TIME ZONE 'UTC') < (SELECT b FROM dd)
      UNION ALL`
          : ''
      }
      SELECT b.check_id, b.agent_uuid, b.hour, count(*)::int, count(*) FILTER (WHERE b.status = 'passed')::int,
             avg(b.duration_ms) FILTER (WHERE b.status = 'passed'), max(b.duration_ms) FILTER (WHERE b.status = 'passed'),
             COALESCE(max(rs.s::text)::jsonb, '{}'::jsonb)
        FROM raw b LEFT JOIN rawsk rs ON rs.check_id = b.check_id AND rs.agent_uuid = b.agent_uuid AND rs.hour = b.hour
       GROUP BY 1, 2, 3
    )`;
  const base = `h JOIN checks c ON c.id = h.check_id JOIN agents a ON a.id = h.agent_uuid LEFT JOIN environments en ON en.id = c.environment_id`;
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const bucket = `to_timestamp(floor(extract(epoch FROM h.hour) / ${step}) * ${step})`;
  const kind = m.rollup!;
  const plain =
    kind === 'runs'
      ? 'sum(h.runs)::float8'
      : kind === 'failures'
        ? 'sum(h.runs - h.passed)::float8'
        : kind === 'availability'
          ? '(100.0 * sum(h.passed) / NULLIF(sum(h.runs), 0))::float8'
          : stat === 'max'
            ? 'max(h.dur_max_ms)::float8'
            : '(sum(h.dur_avg_ms * h.passed) / NULLIF(sum(h.passed) FILTER (WHERE h.dur_avg_ms IS NOT NULL), 0))::float8';
  const nExpr = kind === 'duration' ? 'sum(h.passed)::int' : 'sum(h.runs)::int';
  // The split's join (one row per tag) is only there when rows are split: the overall answer counts each run once, so with a
  // join it is its own pass. Without one, all three groupings come from the same pass.
  const together = !join;
  // g: 0 per point and group, 2 per group, 3 overall (GROUPING sets a bit for each column left out).
  const sel = `${hours} SELECT ${bucket} AS t, ${key} AS key, ${name} AS label, ${plain} AS v, ${nExpr} AS n, GROUPING(${bucket}, ${key}) AS g
       FROM ${base} ${join} ${where} GROUP BY GROUPING SETS ((${bucket}, ${key}), (${key})${together ? ', ()' : ''})`;
  const totalSel = `${hours} SELECT ${plain} AS v, ${nExpr} AS n FROM ${base} ${where}`;
  const [grouped, total] = await Promise.all([
    db.query<{
      t: Date | null;
      key: string;
      label: string;
      v: number | null;
      n: number;
      g: number;
    }>(sel, params),
    together ? null : db.query<{ v: number | null; n: number }>(totalSel, params),
  ]);
  const pick = (r: {
    t: Date | null;
    key: string;
    label: string;
    v: number | null;
    n: number;
    g: number;
  }) =>
    r.g === 3
      ? { t: new Date(0), key: TOTAL, label: '', v: r.v, n: r.n }
      : { t: r.g === 0 ? r.t : null, key: r.key, label: r.label, v: r.v, n: r.n };
  const rows = grouped.rows.map(pick);
  if (total)
    rows.push({
      t: new Date(0),
      key: TOTAL,
      label: '',
      v: total.rows[0]?.v ?? null,
      n: total.rows[0]?.n ?? 0,
    });
  if (kind !== 'duration' || !(stat in QUANT)) return rows;
  // Percentiles: merge the sketches per point and group in the database (one hashed pass), add those up per group and overall
  // here, then read the quantile. With a split's join, the overall sketch is its own pass so each run counts once.
  const skSel = `${hours} SELECT ${bucket} AS t, ${key} AS key, e.key AS b, sum(e.value::bigint)::float8 AS c
       FROM ${base} ${join} CROSS JOIN LATERAL jsonb_each_text(h.sk) e ${where} GROUP BY 1, 2, 3`;
  const skTotal = `${hours} SELECT e.key AS b, sum(e.value::bigint)::float8 AS c
       FROM ${base} CROSS JOIN LATERAL jsonb_each_text(h.sk) e ${where} GROUP BY 1`;
  const [fine, whole] = await Promise.all([
    db.query<{ t: Date; key: string; b: string; c: number }>(skSel, params),
    together ? null : db.query<{ b: string; c: number }>(skTotal, params),
  ]);
  const merged = new Map<string, Record<string, number>>();
  const add = (id: string, b: string, c: number) => {
    const s = merged.get(id) ?? {};
    s[b] = (s[b] ?? 0) + c;
    merged.set(id, s);
  };
  for (const r of fine.rows) {
    const c = Number(r.c);
    add(`${new Date(r.t).getTime()}|${r.key}`, r.b, c);
    add(`|${r.key}`, r.b, c);
    if (together) add(`|${TOTAL}`, r.b, c);
  }
  for (const r of whole?.rows ?? []) add(`|${TOTAL}`, r.b, Number(r.c));
  return rows.map((r) => {
    const id =
      r.key === TOTAL
        ? `|${TOTAL}`
        : r.t === null
          ? `|${r.key}`
          : `${new Date(r.t).getTime()}|${r.key}`;
    const s = merged.get(id);
    return { ...r, v: s ? sketchQuantile(s, QUANT[stat]) : null };
  });
}

/** The catalogue, for the API and the page's pickers. */
export function catalogue() {
  return Object.entries(SOURCES).map(([id, s]) => ({
    source: id,
    label: s.label,
    by: Object.entries(s.by).map(([k, v]) => ({ id: k, label: v.label })),
    filters: Object.entries(s.filters).map(([k, v]) => ({ id: k, label: v.label })),
    measures: Object.entries(MEASURES)
      .filter(([, m]) => m.source === id)
      .map(([k, m]) => ({ id: k, label: m.label, unit: m.unit, stats: statsFor(m), note: m.note })),
  }));
}

/** CSV of a result: one row per group and time, then one per group for the whole range (time empty). */
export function toCsv(r: QueryResult): string {
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const out = [`time,${r.by},label,${r.measure}_${r.stat},n`];
  for (const s of r.series)
    for (const [t, v] of s.points)
      out.push([new Date(t).toISOString(), q(s.key), q(s.label), v ?? '', ''].join(','));
  for (const g of r.groups) out.push(['', q(g.key), q(g.label), g.value ?? '', g.n].join(','));
  return out.join('\n') + '\n';
}

/** What each filter of a source can be set to, for the page's pickers: from the tables that name things, or recent rows. */
const OPTIONS: Record<Source, Record<string, string>> = {
  runs: {
    check: `SELECT slug AS v, name AS l FROM checks WHERE org_id = $1 ORDER BY lower(name)`,
    group: `SELECT DISTINCT ${nz('group_name', '(no group)')} AS v FROM checks WHERE org_id = $1 ORDER BY 1`,
    tag: `SELECT DISTINCT unnest(CASE WHEN cardinality(tags) > 0 THEN tags ELSE ARRAY['(no tag)'] END) AS v FROM checks WHERE org_id = $1 ORDER BY 1`,
    type: `SELECT DISTINCT type AS v FROM checks WHERE org_id = $1 ORDER BY 1`,
    agent: `SELECT name AS v FROM agents WHERE org_id = $1 AND NOT system ORDER BY lower(name)`,
    site: `SELECT DISTINCT ${nz('site', '(no site)')} AS v FROM agents WHERE org_id = $1 AND NOT system ORDER BY 1`,
    region: `SELECT DISTINCT ${nz('region', '(not in a cloud)')} AS v FROM agents WHERE org_id = $1 AND NOT system ORDER BY 1`,
    provider: `SELECT DISTINCT ${nz('provider', '(not in a cloud)')} AS v FROM agents WHERE org_id = $1 AND NOT system ORDER BY 1`,
    environment: `SELECT DISTINCT COALESCE(en.name, '(none)') AS v FROM checks c LEFT JOIN environments en ON en.id = c.environment_id WHERE c.org_id = $1 ORDER BY 1`,
  },
  rum: {
    site: `SELECT name AS v FROM rum_sites WHERE org_id = $1 ORDER BY lower(name)`,
    page: `SELECT v.page AS v FROM rum_views v WHERE v.org_id = $1 AND v.ts > now() - interval '7 days' GROUP BY 1 ORDER BY count(*) DESC LIMIT 200`,
    device: `SELECT DISTINCT ${nz('v.device', 'unknown')} AS v FROM rum_views v WHERE v.org_id = $1 AND v.ts > now() - interval '7 days' ORDER BY 1`,
    browser: `SELECT DISTINCT ${nz('v.browser', 'unknown')} AS v FROM rum_views v WHERE v.org_id = $1 AND v.ts > now() - interval '7 days' ORDER BY 1`,
    os: `SELECT DISTINCT ${nz('v.os', 'unknown')} AS v FROM rum_views v WHERE v.org_id = $1 AND v.ts > now() - interval '7 days' ORDER BY 1`,
    connection: `SELECT DISTINCT ${nz('v.conn', 'unknown')} AS v FROM rum_views v WHERE v.org_id = $1 AND v.ts > now() - interval '7 days' ORDER BY 1`,
  },
  devices: {
    device: `SELECT hostname AS v FROM endpoints WHERE org_id = $1 ORDER BY lower(hostname)`,
    group: `SELECT DISTINCT ${nz('group_name', '(no group)')} AS v FROM endpoints WHERE org_id = $1 ORDER BY 1`,
    connection: `SELECT DISTINCT ${nz('x.net_type', 'unknown')} AS v FROM endpoint_samples x WHERE x.org_id = $1 AND x.ts > now() - interval '1 day' ORDER BY 1`,
    ssid: `SELECT DISTINCT ${nz('x.ssid', '(not on Wi-Fi)')} AS v FROM endpoint_samples x WHERE x.org_id = $1 AND x.ts > now() - interval '1 day' ORDER BY 1`,
    isp: `SELECT DISTINCT ${nz('isp', 'unknown')} AS v FROM endpoints WHERE org_id = $1 ORDER BY 1`,
    os: `SELECT DISTINCT ${nz('os', 'unknown')} AS v FROM endpoints WHERE org_id = $1 ORDER BY 1`,
  },
  apps: {
    app: `SELECT DISTINCT m.domain AS v FROM endpoint_app_minutes m WHERE m.org_id = $1 AND m.ts > now() - interval '7 days' ORDER BY 1`,
    device: `SELECT hostname AS v FROM endpoints WHERE org_id = $1 ORDER BY lower(hostname)`,
    group: `SELECT DISTINCT ${nz('group_name', '(no group)')} AS v FROM endpoints WHERE org_id = $1 ORDER BY 1`,
  },
};

export async function filterOptions(
  db: Db,
  orgId: string,
  source: Source,
): Promise<Record<string, Array<{ value: string; label: string }>>> {
  const entries = await Promise.all(
    Object.entries(OPTIONS[source]).map(async ([k, sql]) => {
      const rows = (await db.query<{ v: string; l?: string }>(`${sql}`, [orgId])).rows.slice(
        0,
        300,
      );
      return [
        k,
        rows
          .filter((r) => r.v !== null)
          .map((r) => ({ value: String(r.v), label: String(r.l ?? r.v) })),
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
}
