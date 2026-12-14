import type { Db } from './db';
import { checkSeries } from './chartdata';
import { sloStatus, listSlos } from './slo';
import {
  MEASURES,
  parseQuery,
  QueryError,
  runQuery,
  SOURCES,
  type QueryResult,
  type Source,
} from './explore';
import { mapAgents, type MapAgent } from './mappage';

/**
 * A board is a list of widgets. Each widget says what to show (a number, a chart, a list, alerts,
 * an SLO, a note), for which checks, and how
 * wide it is (1 to 3 of 3 columns). This file knows the shapes: it reads them from a form or the
 * API (refusing anything else) and fetches
 * the data for one widget. Every query is scoped to the team.
 */
export type WidgetType =
  | 'stat'
  | 'chart'
  | 'query'
  | 'status'
  | 'map'
  | 'agents'
  | 'alerts'
  | 'slo'
  | 'text';
export const WIDGET_TYPES: WidgetType[] = [
  'stat',
  'chart',
  'query',
  'status',
  'map',
  'agents',
  'alerts',
  'slo',
  'text',
];
/** How a query widget shows its answer: lines over time, the worst groups as a list, or one number. */
export const QUERY_VIEWS = {
  chart: 'Lines over time',
  top: 'Worst first',
  number: 'One number',
} as const;
export type QueryView = keyof typeof QUERY_VIEWS;
/**
 * What can narrow a whole board: the agents' site or name and the checks' group or tag (all that is about checks), the website visitors
 * report from (real users), and the group of employees' devices (devices and the apps they use).
 */
export interface BoardFilters {
  site?: string;
  agent?: string;
  group?: string;
  tag?: string;
  website?: string;
  devices?: string;
}
export const BOARD_FILTERS: Array<[keyof BoardFilters, string]> = [
  ['site', 'Site'],
  ['agent', 'Agent'],
  ['group', 'Group'],
  ['tag', 'Tag'],
  ['website', 'Website'],
  ['devices', 'Device group'],
];
/** Which Explore filter a board filter becomes, for each kind of data; a filter with no entry for a source does not narrow it. */
export const FILTER_REACH: Record<keyof BoardFilters, Partial<Record<Source, string>>> = {
  site: { runs: 'site' },
  agent: { runs: 'agent' },
  group: { runs: 'group' },
  tag: { runs: 'tag' },
  website: { rum: 'site' },
  devices: { devices: 'group', apps: 'group' },
};
/** The filters about checks, which also narrow the stat, check list and map widgets. */
export const CHECK_FILTERS: Array<keyof BoardFilters> = ['site', 'agent', 'group', 'tag'];
export const STAT_METRICS = {
  availability: 'Availability',
  p95: 'p95 response time',
  p50: 'Median response time',
  runs: 'Runs',
  failed: 'Failed runs',
} as const;
export type StatMetric = keyof typeof STAT_METRICS;
export const BOARD_RANGES: Record<string, { label: string; hours: number }> = {
  '1h': { label: '1 hour', hours: 1 },
  '6h': { label: '6 hours', hours: 6 },
  '24h': { label: '24 hours', hours: 24 },
  '7d': { label: '7 days', hours: 168 },
  '30d': { label: '30 days', hours: 720 },
};
export const MAX_WIDGETS = 24;

export interface Widget {
  type: WidgetType;
  title: string;
  w: 1 | 2 | 3;
  check?: string;
  group?: string;
  tag?: string;
  metric?: string;
  range?: string;
  slo?: string;
  text?: string;
  /** query: an Explore query (measure, stat, by and filters, as URL parameters); the board gives the time. */
  query?: string;
  view?: QueryView;
}

/** An Explore query kept to what a widget stores: the time comes from the board, the size from the view. */
export function widgetQuery(raw: string): string {
  const p = new URLSearchParams(raw.replace(/^[^?]*\?/, ''));
  for (const k of ['range', 'from', 'to', 'top', 'format']) p.delete(k);
  const q = parseQuery(Object.fromEntries([...p.keys()].map((k) => [k, p.getAll(k)])));
  const out = new URLSearchParams({ measure: q.measure, stat: q.stat ?? '', by: q.by ?? 'none' });
  for (const [k, vals] of Object.entries(q.filters ?? {})) for (const v of vals) out.append(k, v);
  return out.toString();
}

export class BoardError extends Error {
  constructor(
    msg: string,
    readonly status = 400,
  ) {
    super(msg);
  }
}
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const str = (v: unknown, max: number) =>
  String(v ?? '')
    .trim()
    .slice(0, max);

/** Turns what a person (or a script) sent into widgets, checking every reference against this team. */
export async function readWidgets(db: Db, orgId: string, input: unknown): Promise<Widget[]> {
  if (!Array.isArray(input)) throw new BoardError('widgets must be a list.');
  if (input.length > MAX_WIDGETS)
    throw new BoardError(`A board holds at most ${MAX_WIDGETS} widgets.`);
  const out: Widget[] = [];
  for (const [i, raw] of input.entries()) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const n = `Widget ${i + 1}`;
    const type = String(r.type) as WidgetType;
    if (!WIDGET_TYPES.includes(type))
      throw new BoardError(`${n}: the type must be one of ${WIDGET_TYPES.join(', ')}.`);
    const w: Widget = {
      type,
      title: str(r.title, 80),
      w: ([1, 2, 3].includes(Number(r.w)) ? Number(r.w) : 1) as 1 | 2 | 3,
    };
    const checkRef = async (v: unknown): Promise<string | undefined> => {
      const s = str(v, 80);
      if (!s) return undefined;
      const row = (
        await db.query(
          `SELECT id FROM checks WHERE org_id = $1 AND (${isUuid(s) ? 'id = $2::uuid' : 'slug = $2'})`,
          [orgId, s],
        )
      ).rows[0];
      if (!row) throw new BoardError(`${n}: there is no check “${s}”.`);
      return row.id as string;
    };
    if (type === 'stat' || type === 'status') {
      const check = await checkRef(r.check),
        group = str(r.group, 60),
        tag = str(r.tag, 30).toLowerCase();
      if (check) w.check = check;
      else if (group) w.group = group;
      else if (tag) w.tag = tag;
    }
    if (type === 'stat') {
      w.metric = String(r.metric ?? 'availability');
      if (!(w.metric in STAT_METRICS))
        throw new BoardError(
          `${n}: the number must be one of ${Object.keys(STAT_METRICS).join(', ')}.`,
        );
      w.range = String(r.range ?? 'board') === 'board' || !r.range ? 'board' : String(r.range);
      if (w.range !== 'board' && !BOARD_RANGES[w.range])
        throw new BoardError(
          `${n}: the period must be board or one of ${Object.keys(BOARD_RANGES).join(', ')}.`,
        );
    }
    if (type === 'chart') {
      const check = await checkRef(r.check);
      if (!check) throw new BoardError(`${n}: choose the check to draw.`);
      w.check = check;
      w.metric = String(r.metric ?? 'total') || 'total';
      if (
        !/^(total|requests|failed_requests|vital:(lcp_ms|cls|inp_ms|fcp_ms|ttfb_ms))$/.test(
          w.metric,
        )
      )
        throw new BoardError(
          `${n}: choose what the chart shows (the transaction time, requests, failed requests or a web vital).`,
        );
    }
    if (type === 'slo') {
      const id = str(r.slo, 80);
      const row =
        id &&
        (isUuid(id)
          ? (await db.query('SELECT id FROM slos WHERE org_id = $1 AND id = $2', [orgId, id]))
              .rows[0]
          : (await db.query('SELECT id FROM slos WHERE org_id = $1 AND name = $2', [orgId, id]))
              .rows[0]);
      if (!row) throw new BoardError(`${n}: choose an SLO of this team.`);
      w.slo = row.id;
    }
    if (type === 'query') {
      try {
        w.query = widgetQuery(str(r.query, 2000));
      } catch (e) {
        if (e instanceof QueryError) throw new BoardError(`${n}: ${e.message}.`);
        throw e;
      }
      const view = String(r.view || 'chart');
      w.view = (view in QUERY_VIEWS ? view : 'chart') as QueryView;
    }
    if (type === 'map') {
      const check = await checkRef(r.check);
      if (check) w.check = check;
    }
    if (type === 'text') {
      w.text = str(r.text, 1000);
      if (!w.text) throw new BoardError(`${n}: a note needs some text.`);
    }
    out.push(w);
  }
  return out;
}

/** The same widgets from the editor's aligned form fields (one entry per widget in each w_* list). */
export function widgetsFromForm(b: Record<string, unknown>): unknown[] {
  const list = (k: string) =>
    Array.isArray(b[k])
      ? (b[k] as unknown[]).map(String)
      : b[k] === undefined
        ? []
        : [String(b[k])];
  const types = list('w_type');
  return types.map((type, i) => ({
    type,
    title: list('w_title')[i],
    w: Number(list('w_w')[i]),
    check: list('w_check')[i],
    group: list('w_group')[i],
    tag: list('w_tag')[i],
    range: list('w_range')[i],
    slo: list('w_slo')[i],
    text: list('w_text')[i],
    query: list('w_query')[i],
    view: list('w_view')[i],
  }));
}

export interface Scope {
  where: string;
  args: unknown[];
}
const scopeOf = (w: Widget, startAt: number): Scope =>
  w.check
    ? { where: `c.id = $${startAt}`, args: [w.check] }
    : w.group
      ? { where: `c.group_name = $${startAt}`, args: [w.group] }
      : w.tag
        ? { where: `$${startAt} = ANY(c.tags)`, args: [w.tag] }
        : { where: 'true', args: [] };

const SITE_SQL = `COALESCE(NULLIF(a.site, ''), '(no site)')`;
/**
 * The board's filters on top of a widget's own scope. `agents` is how a check reaches the agents: `run` for a query over runs (r),
 * `latest` for a list of checks (c), through what each agent last ran of it.
 */
function filterScope(f: BoardFilters, startAt: number, agents: 'run' | 'latest'): Scope {
  const where: string[] = [];
  const args: unknown[] = [];
  const arg = (v: unknown) => {
    args.push(v);
    return `$${startAt + args.length - 1}`;
  };
  if (f.group) where.push(`COALESCE(NULLIF(c.group_name, ''), '(no group)') = ${arg(f.group)}`);
  if (f.tag) {
    const t = arg(f.tag);
    where.push(`(${t} = ANY(c.tags) OR (cardinality(c.tags) = 0 AND ${t} = '(no tag)'))`);
  }
  const agentConds: string[] = [];
  if (f.site) agentConds.push(`${SITE_SQL} = ${arg(f.site)}`);
  if (f.agent) agentConds.push(`a.name = ${arg(f.agent)}`);
  if (agentConds.length)
    where.push(
      agents === 'run'
        ? `EXISTS (SELECT 1 FROM agents a WHERE a.id = r.agent_uuid AND ${agentConds.join(' AND ')})`
        : `EXISTS (SELECT 1 FROM run_latest rl JOIN agents a ON a.id = rl.agent_uuid WHERE rl.check_id = c.id AND ${agentConds.join(' AND ')})`,
    );
  return { where: where.length ? where.join(' AND ') : 'true', args };
}

export interface StatData {
  value: number | null;
  runs: number;
  prev: number | null;
}
export interface StatusRow {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  last_status: string | null;
  last_ms: number | null;
  avail: number | null;
}
export type WidgetData =
  | { type: 'stat'; metric: StatMetric; hours: number; data: StatData }
  | { type: 'chart'; name: string; part: Awaited<ReturnType<typeof checkSeries>> | null }
  | {
      type: 'query';
      view: QueryView;
      result: QueryResult;
      query: string;
      filtered: string[];
      ignored: string[];
    }
  | { type: 'map'; agents: MapAgent[]; check: string | null }
  | {
      type: 'agents';
      total: number;
      online: number;
      offline: Array<{ name: string; site: string | null; age: number | null }>;
      disabled: number;
    }
  | { type: 'status'; rows: StatusRow[]; more: number }
  | {
      type: 'alerts';
      firing: { rule: string; check: string; agent: string; since: string; acked: boolean }[];
      events: number;
    }
  | {
      type: 'slo';
      name: string;
      scope: string;
      objective: number;
      window_days: number;
      sli: number | null;
      left: number | null;
      state: string;
      level: string;
    }
  | { type: 'slo'; missing: true }
  | { type: 'text' };

const q = (db: Db, sql: string, args: unknown[]) => db.query(sql, args).then((r) => r.rows);

/** What one widget needs to be drawn, for the board's range (hours). */
export async function widgetData(
  db: Db,
  orgId: string,
  w: Widget,
  rangeHours: number,
  filters: BoardFilters = {},
): Promise<WidgetData> {
  if (w.type === 'stat') {
    const hours = w.range && w.range !== 'board' ? BOARD_RANGES[w.range].hours : rangeHours;
    const own = scopeOf(w, 4);
    const fs = filterScope(filters, 4 + own.args.length, 'run');
    const sc = { where: `${own.where} AND ${fs.where}`, args: [...own.args, ...fs.args] };
    const one = async (from: Date, to: Date) =>
      (
        await q(
          db,
          `SELECT count(*)::int AS runs, count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
        100.0 * count(*) FILTER (WHERE r.status = 'passed') / NULLIF(count(*), 0) AS avail,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed') AS p95, percentile_cont(0.5) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.status = 'passed') AS p50
      FROM runs r JOIN checks c ON c.id = r.check_id WHERE r.org_id = $1 AND c.org_id = $1 AND r.ts >= $2 AND r.ts < $3 AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false) AND ${sc.where}`,
          [orgId, from, to, ...sc.args],
        )
      )[0];
    const pick = (row: Record<string, unknown>): number | null => {
      const m = w.metric as StatMetric;
      const v =
        m === 'runs'
          ? row.runs
          : m === 'failed'
            ? row.failed
            : m === 'availability'
              ? row.avail
              : m === 'p95'
                ? row.p95
                : row.p50;
      return v === null || v === undefined ? null : Number(v);
    };
    const now = Date.now();
    const cur = await one(new Date(now - hours * 3600_000), new Date(now + 1000));
    const prev = await one(new Date(now - 2 * hours * 3600_000), new Date(now - hours * 3600_000));
    return {
      type: 'stat',
      metric: w.metric as StatMetric,
      hours,
      data: {
        value: pick(cur),
        runs: Number(cur.runs),
        prev: Number(prev.runs) ? pick(prev) : null,
      },
    };
  }
  if (w.type === 'chart') {
    const c = (
      await q(db, 'SELECT name FROM checks WHERE id = $1 AND org_id = $2', [w.check, orgId])
    )[0];
    if (!c) return { type: 'chart', name: '(deleted check)', part: null };
    const to = new Date(),
      from = new Date(to.getTime() - rangeHours * 3600_000);
    return {
      type: 'chart',
      name: c.name as string,
      part: await checkSeries(db, orgId, w.check!, from, to, (w.metric ?? 'total') as never),
    };
  }
  if (w.type === 'query') {
    const p = new URLSearchParams(w.query ?? '');
    const raw: Record<string, unknown> = Object.fromEntries(
      [...p.keys()].map((k) => [k, p.getAll(k)]),
    );
    // each board filter becomes the Explore filter that means the same for this kind of data; a filter the widget sets itself wins,
    // and one that has no meaning for the data is listed so the widget can say it is not narrowed by it
    const filtered: string[] = [];
    const ignored: string[] = [];
    const source = MEASURES[String(p.get('measure'))]?.source;
    for (const [k] of BOARD_FILTERS) {
      if (!filters[k]) continue;
      const as = source ? FILTER_REACH[k][source] : undefined;
      if (!as || !SOURCES[source!].filters[as]) ignored.push(k);
      else if (!p.has(as)) {
        raw[as] = filters[k];
        filtered.push(k);
      }
    }
    const to = new Date();
    const query = parseQuery({
      ...raw,
      from: new Date(to.getTime() - rangeHours * 3600_000).toISOString(),
      to: to.toISOString(),
    });
    const view = w.view ?? 'chart';
    const result = await runQuery(db, orgId, { ...query, top: view === 'top' ? 8 : 6 });
    return { type: 'query', view, result, query: w.query ?? '', filtered, ignored };
  }
  if (w.type === 'map')
    return {
      type: 'map',
      agents: await mapAgents(db, orgId, w.check ?? null, filters),
      check: w.check ?? null,
    };
  if (w.type === 'agents') {
    const rows = await q(
      db,
      `SELECT a.name, a.site, a.enabled, (a.enabled AND a.last_seen > now() - interval '90 seconds') AS online,
              extract(epoch from now() - a.last_seen)::float8 AS age
         FROM agents a WHERE a.org_id = $1 AND NOT a.system
          AND ($2::text IS NULL OR ${SITE_SQL} = $2) AND ($3::text IS NULL OR a.name = $3)
        ORDER BY a.last_seen NULLS FIRST, a.name`,
      [orgId, filters.site || null, filters.agent || null],
    );
    const on = rows.filter((r) => r.enabled);
    return {
      type: 'agents',
      total: on.length,
      online: on.filter((r) => r.online).length,
      offline: on
        .filter((r) => !r.online)
        .slice(0, 8)
        .map((r) => ({ name: r.name, site: r.site, age: r.age === null ? null : Number(r.age) })),
      disabled: rows.length - on.length,
    };
  }
  if (w.type === 'status') {
    const own = scopeOf(w, 2);
    const fs = filterScope(filters, 2 + own.args.length, 'latest');
    const sc = { where: `${own.where} AND ${fs.where}`, args: [...own.args, ...fs.args] };
    const rows = await q(
      db,
      `SELECT c.id, c.name, c.type, c.enabled, l.status AS last_status, l.duration_ms AS last_ms,
        (SELECT 100.0 * count(*) FILTER (WHERE r.status = 'passed') / NULLIF(count(*), 0) FROM runs r WHERE r.check_id = c.id AND r.org_id = $1 AND r.ts > now() - interval '24 hours' AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false)) AS avail
      FROM checks c LEFT JOIN LATERAL (SELECT status, duration_ms FROM runs r WHERE r.check_id = c.id AND NOT COALESCE(r.manual, false) ORDER BY ts DESC LIMIT 1) l ON true
      WHERE c.org_id = $1 AND ${sc.where} ORDER BY (l.status = 'failed') DESC, c.name LIMIT 13`,
      [orgId, ...sc.args],
    );
    return {
      type: 'status',
      rows: rows.slice(0, 12).map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        enabled: r.enabled,
        last_status: r.last_status,
        last_ms: r.last_ms === null ? null : Number(r.last_ms),
        avail: r.avail === null ? null : Number(r.avail),
      })),
      more: Math.max(0, rows.length - 12),
    };
  }
  if (w.type === 'alerts') {
    const firing = await q(
      db,
      `SELECT r.name AS rule, c.name AS check, (CASE WHEN a.system THEN 'several locations' ELSE a.name END) AS agent, s.since, s.acked_at IS NOT NULL AS acked
      FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id WHERE s.state = 'firing' AND c.org_id = $1 ORDER BY s.since LIMIT 8`,
      [orgId],
    );
    const ev = (
      await q(
        db,
        `SELECT count(*)::int AS n FROM alert_events WHERE org_id = $1 AND state = 'firing' AND ts > now() - make_interval(hours => $2)`,
        [orgId, rangeHours],
      )
    )[0];
    return {
      type: 'alerts',
      firing: firing.map((f) => ({
        rule: f.rule,
        check: f.check,
        agent: f.agent,
        since: new Date(f.since).toISOString(),
        acked: !!f.acked,
      })),
      events: Number(ev.n),
    };
  }
  if (w.type === 'slo') {
    const s = (await listSlos(db, orgId)).find((x) => x.id === w.slo);
    if (!s) return { type: 'slo', missing: true };
    const st = await sloStatus(db, s);
    return {
      type: 'slo',
      name: s.name,
      scope: s.scope,
      objective: Number(s.objective),
      window_days: s.window_days,
      sli: st.sli,
      left: st.budget_left_pct,
      state: st.state,
      level: st.level,
    };
  }
  return { type: 'text' };
}

export async function listBoards(db: Db, orgId: string) {
  return (
    await db.query(
      `SELECT id, name, jsonb_array_length(widgets) AS widgets, updated_at, created_by FROM boards WHERE org_id = $1 ORDER BY name`,
      [orgId],
    )
  ).rows;
}
export async function loadBoard(db: Db, orgId: string, id: string) {
  return isUuid(id)
    ? ((
        await db.query(
          'SELECT id, name, widgets, created_by, updated_at FROM boards WHERE id = $1 AND org_id = $2',
          [id, orgId],
        )
      ).rows[0] as
        | { id: string; name: string; widgets: Widget[]; created_by: string; updated_at: Date }
        | undefined)
    : undefined;
}
export async function saveBoard(
  db: Db,
  orgId: string,
  name: string,
  widgets: Widget[],
  by: string,
  id?: string,
): Promise<string> {
  const n = name.trim().slice(0, 80);
  if (!n) throw new BoardError('Give the board a name.');
  try {
    if (id) {
      const r = await db.query(
        'UPDATE boards SET name = $3, widgets = $4, updated_at = now() WHERE id = $1 AND org_id = $2 RETURNING id',
        [id, orgId, n, JSON.stringify(widgets)],
      );
      if (!r.rowCount) throw new BoardError('not found', 404);
      return id;
    }
    return (
      await db.query(
        'INSERT INTO boards (org_id, name, widgets, created_by) VALUES ($1,$2,$3,$4) RETURNING id',
        [orgId, n, JSON.stringify(widgets), by],
      )
    ).rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      throw new BoardError('A board with that name already exists.', 409);
    throw e;
  }
}
