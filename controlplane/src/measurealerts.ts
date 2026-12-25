import { recordChange, sendSoon, type Lane, type Sender } from './alertoutbox';
import { mapLimit } from './coalesce';
import type { Config } from './config';
import { asTeam, inTransaction, type Db } from './db';
import {
  MEASURES,
  parseQuery,
  runQuery,
  SOURCES,
  STAT_LABELS,
  statsFor,
  QueryError,
} from './explore';
import { widgetQuery } from './boards';
import { fmtValue } from './explorepage';
import { spanText } from './spantext';

/**
 * Alerts on a measure and on a network. A measure alert asks an Explore question over the last few minutes and compares the
 * answer with a limit: once overall, or once per group when the question is split (each site, each page, each device). A network
 * alert counts the checks whose path loss starts at one network, and fires when it is several at once: a provider problem, not
 * one check's. Both are evaluated by the leader about once a minute; a group is told about once when it goes over, and once when
 * it comes back.
 */

export type MeasureAlertKind = 'measure' | 'network';

export interface MeasureAlert {
  id: string;
  org_id: string;
  name: string;
  kind: MeasureAlertKind;
  /** The Explore question without its time: measure, statistic, split and filters. */
  query: string;
  op: 'above' | 'below';
  /** A measure's limit in its unit, or a network's number of checks. */
  threshold: number;
  window_minutes: number;
  /** A group resting on fewer runs, visits, samples or minutes than this is not judged. */
  min_samples: number;
  /** A network alert on one network; none for any network. */
  asn: number | null;
  severity: 'critical' | 'error' | 'warning' | 'info';
  channel_id: string | null;
  enabled: boolean;
  created_by: string | null;
  last_eval: Date | null;
  last_error: string | null;
}

export interface Reading {
  key: string;
  label: string;
  value: number;
  n: number;
}

export const WINDOWS: Record<number, string> = {
  5: '5 minutes',
  15: '15 minutes',
  30: '30 minutes',
  60: '1 hour',
  180: '3 hours',
  1440: '24 hours',
};
export const SEVERITIES = ['critical', 'error', 'warning', 'info'] as const;

export class MeasureAlertError extends Error {}

/** Everything the question names, in words: "Run time, 95th percentile, per site, only site Tokyo". */
export function describeQuery(query: string): string {
  const p = new URLSearchParams(query);
  const m = MEASURES[p.get('measure') ?? ''];
  if (!m) return query;
  const stat = p.get('stat') || statsFor(m)[0];
  const parts = [
    statsFor(m).length > 1 ? `${m.label}, ${STAT_LABELS[stat as never] ?? stat}` : m.label,
  ];
  const src = SOURCES[m.source];
  const by = p.get('by');
  if (by && by !== 'none' && src.by[by]) parts.push(`per ${src.by[by].label.toLowerCase()}`);
  const only: string[] = [];
  for (const [k, f] of Object.entries(src.filters)) {
    const vals = p
      .getAll(k)
      .flatMap((v) => v.split(','))
      .filter(Boolean);
    if (vals.length) only.push(`${f.label.toLowerCase()} ${vals.join(' or ')}`);
  }
  if (only.length) parts.push(`only ${only.join(', ')}`);
  return parts.join(', ');
}

/** The sentence a list and a message use for the condition. */
export function conditionText(
  a: Pick<MeasureAlert, 'kind' | 'query' | 'op' | 'threshold' | 'window_minutes' | 'asn'>,
  asnName?: string | null,
): string {
  const over = WINDOWS[a.window_minutes] ?? `${a.window_minutes} minutes`;
  if (a.kind === 'network') {
    const where = a.asn
      ? `${asnName ? `${asnName} (AS${a.asn})` : `AS${a.asn}`}`
      : 'any one network';
    const n = Math.max(1, Math.round(a.threshold));
    return `Loss starts at ${where} on ${n} check${n === 1 ? '' : 's'} or more within ${over}`;
  }
  const m = MEASURES[new URLSearchParams(a.query).get('measure') ?? ''];
  return `${describeQuery(a.query)} ${a.op === 'below' ? 'below' : 'above'} ${m ? fmtValue(a.threshold, m.unit) : a.threshold} over the last ${over}`;
}

/** Checks a form or API body and returns what to store. */
export function readAlert(
  body: Record<string, unknown>,
): Omit<MeasureAlert, 'id' | 'org_id' | 'created_by' | 'last_eval' | 'last_error'> {
  let b = body;
  const s = (v: unknown) =>
    v === undefined || v === null ? '' : String(Array.isArray(v) ? v[0] : v).trim();
  const name = s(b.name).slice(0, 120);
  if (!name) throw new MeasureAlertError('Give the alert a name');
  const kind: MeasureAlertKind = s(b.kind) === 'network' ? 'network' : 'measure';
  // without the page's script both kinds' limit boxes are sent: the measure's comes first
  if (Array.isArray(b.threshold))
    b = { ...b, threshold: b.threshold[kind === 'network' ? b.threshold.length - 1 : 0] };
  const window = Number(s(b.window_minutes) || 15);
  if (!WINDOWS[window])
    throw new MeasureAlertError(`Pick a period: ${Object.values(WINDOWS).join(', ')}`);
  const threshold = Number(s(b.threshold));
  if (s(b.threshold) === '' || !Number.isFinite(threshold))
    throw new MeasureAlertError(kind === 'network' ? 'Say how many checks' : 'Give a limit');
  const severity = (SEVERITIES as readonly string[]).includes(s(b.severity))
    ? (s(b.severity) as MeasureAlert['severity'])
    : 'warning';
  const channel = s(b.channel_id) || null;
  const enabled =
    b.enabled === undefined ? true : ['on', 'true', '1', 'yes'].includes(s(b.enabled));
  if (kind === 'network') {
    const asnRaw = s(b.asn).replace(/^AS/i, '');
    const asn = asnRaw ? Number(asnRaw) : null;
    if (asn !== null && (!Number.isInteger(asn) || asn < 1 || asn > 4294967295))
      throw new MeasureAlertError('A network is its AS number, like 3356');
    if (threshold < 1 || threshold > 1000 || !Number.isInteger(threshold))
      throw new MeasureAlertError('The number of checks is a whole number from 1 to 1000');
    return {
      name,
      kind,
      query: '',
      op: 'above',
      threshold,
      window_minutes: window,
      min_samples: 1,
      asn,
      severity,
      channel_id: channel,
      enabled,
    };
  }
  let query: string;
  try {
    query = widgetQuery(s(b.query) || `measure=${encodeURIComponent(s(b.measure) || 'duration')}`);
  } catch (e) {
    if (e instanceof QueryError) throw new MeasureAlertError(e.message);
    throw e;
  }
  const minSamples = Number(s(b.min_samples) || 3);
  if (!Number.isInteger(minSamples) || minSamples < 1 || minSamples > 100000)
    throw new MeasureAlertError('The least number of samples is a whole number from 1');
  return {
    name,
    kind,
    query,
    op: s(b.op) === 'below' ? 'below' : 'above',
    threshold,
    window_minutes: window,
    min_samples: minSamples,
    asn: null,
    severity,
    channel_id: channel,
    enabled,
  };
}

/** What the alert reads now: one row overall, or one per group. Only groups with enough samples. */
export async function readingsOf(db: Db, a: MeasureAlert, now = new Date()): Promise<Reading[]> {
  if (a.kind === 'network') {
    const rows = (
      await db.query<{ key: string; label: string; value: number; n: number }>(
        `SELECT h.asn::text AS key, COALESCE(max(h.org), '') AS label,
                count(DISTINCT r.check_id) FILTER (WHERE r.problem_hop = h.hop)::float8 AS value, count(DISTINCT r.check_id)::int AS n
           FROM runs r JOIN hops h ON h.run_uid = r.uid
          WHERE r.org_id = $1 AND r.ts > $2::timestamptz - make_interval(mins => $3) AND r.ts <= $2
            AND NOT COALESCE(r.manual, false) AND NOT COALESCE(r.maintenance, false)
            AND h.asn IS NOT NULL ${a.asn ? 'AND h.asn = $4' : ''}
          GROUP BY h.asn`,
        a.asn ? [a.org_id, now, a.window_minutes, a.asn] : [a.org_id, now, a.window_minutes],
      )
    ).rows;
    return rows.map((r) => ({ ...r, value: Number(r.value) }));
  }
  const p = new URLSearchParams(a.query);
  const raw: Record<string, unknown> = Object.fromEntries(
    [...p.keys()].map((k) => [k, p.getAll(k)]),
  );
  raw.from = new Date(now.getTime() - a.window_minutes * 60_000).toISOString();
  raw.to = now.toISOString();
  raw.top = '1';
  const q = parseQuery(raw, now);
  const r = await runQuery(db, a.org_id, q);
  const rows =
    q.by && q.by !== 'none'
      ? r.groups
      : [{ key: '', label: '', value: r.total.value, n: r.total.n }];
  return rows
    .filter((g) => g.value !== null && Number.isFinite(g.value) && g.n >= a.min_samples)
    .map((g) => ({ key: g.key, label: g.label, value: g.value as number, n: g.n }));
}

export const breaches = (a: Pick<MeasureAlert, 'kind' | 'op' | 'threshold'>, v: number): boolean =>
  a.kind === 'network' ? v >= a.threshold : a.op === 'below' ? v < a.threshold : v > a.threshold;

/** A reading in words: "Tokyo 1.2 s", "Level3 (AS3356) on 4 checks". */
export function readingText(
  a: Pick<MeasureAlert, 'kind' | 'query'>,
  r: Pick<Reading, 'key' | 'label' | 'value'>,
): string {
  if (a.kind === 'network') {
    const n = Math.round(r.value);
    return `${r.label ? `${r.label} (AS${r.key})` : `AS${r.key}`} on ${n} check${n === 1 ? '' : 's'}`;
  }
  const m = MEASURES[new URLSearchParams(a.query).get('measure') ?? ''];
  const v = m ? fmtValue(r.value, m.unit) : String(r.value);
  return r.key ? `${r.label || r.key} ${v}` : v;
}

/** Where a message points: the question in Explore over the alert's period, or the network's page. */
export function linkOf(
  cfg: Pick<Config, 'publicUrl'>,
  a: Pick<MeasureAlert, 'kind' | 'query'>,
  key: string,
): string | undefined {
  if (!cfg.publicUrl) return undefined;
  if (a.kind === 'network') return `${cfg.publicUrl}/networks/${encodeURIComponent(key)}?range=1h`;
  return `${cfg.publicUrl}/explore?${a.query}&range=1h`;
}

/** Alerts read at the same time. */
const AT_ONCE = 4;

/**
 * One pass: every enabled alert not looked at in the last 50 seconds is claimed (so two replicas never both evaluate it), read,
 * and compared with what is firing. Returns how many groups started or stopped firing.
 */
export async function measureAlertTick(s: Sender, now = new Date()): Promise<number> {
  const { rows: due } = await s.db.query<MeasureAlert>(
    `UPDATE measure_alerts SET last_eval = $1 WHERE enabled AND (last_eval IS NULL OR last_eval < $1::timestamptz - interval '50 seconds')
     RETURNING *, threshold::float8 AS threshold`,
    [now],
  );
  let changed = 0;
  await mapLimit(due, AT_ONCE, (a) =>
    asTeam(a.org_id, async () => {
      let error: string | null = null;
      try {
        changed += await judge(s, a, await readingsOf(s.db, a, now));
      } catch (e) {
        error = (e as Error).message.slice(0, 300);
      }
      if (error !== a.last_error)
        await s.db.query('UPDATE measure_alerts SET last_error = $2 WHERE id = $1', [a.id, error]);
    }),
  );
  return changed;
}

/** Starts and ends the alert of each group by what was read, and has people told in the same transaction. */
async function judge(s: Sender, a: MeasureAlert, readings: Reading[]): Promise<number> {
  const over = readings.filter((r) => breaches(a, r.value));
  const { lanes, changed } = await inTransaction(s.db, async (client) => {
    // an alert that was changed meanwhile starts from nothing (see saveMeasureAlert): what was read is about how it was
    const same = await client.query(
      'SELECT 1 FROM measure_alerts WHERE id = $1 AND last_eval = $2 FOR KEY SHARE',
      [a.id, a.last_eval],
    );
    if (!same.rowCount) return { lanes: [], changed: 0 };
    const started = await client.query<{ key: string; since: Date; started: boolean }>(
      `INSERT INTO measure_alert_state (alert_id, org_id, key, label, value, since)
       SELECT $1, $2, w.key, w.label, w.value, $6 FROM unnest($3::text[], $4::text[], $5::float8[]) AS w(key, label, value)
       ON CONFLICT (alert_id, key) DO UPDATE SET value = excluded.value, label = excluded.label
       RETURNING key, since, (xmax = 0) AS started`,
      [
        a.id,
        a.org_id,
        over.map((r) => r.key),
        over.map((r) => r.label),
        over.map((r) => r.value),
        a.last_eval,
      ],
    );
    // a group comes back when it is read again and is within its limit, or has nothing to read (no runs, the check removed)
    const ended = await client.query<{ key: string; label: string; value: number; since: Date }>(
      `DELETE FROM measure_alert_state WHERE alert_id = $1 AND key <> ALL($2::text[]) RETURNING key, label, COALESCE(value, 0)::float8 AS value, since`,
      [a.id, over.map((r) => r.key)],
    );
    const lanes: Lane[] = [];
    const starts = started.rows.filter((r) => r.started);
    for (const { key, since } of starts)
      lanes.push(...(await tell(s, client, a, 'firing', since, over.find((r) => r.key === key)!)));
    for (const { since, ...was } of ended.rows) {
      const read = readings.find((r) => r.key === was.key);
      lanes.push(...(await tell(s, client, a, 'ok', since, read ?? { ...was, n: 0 })));
    }
    return { lanes, changed: starts.length + ended.rows.length };
  });
  sendSoon(s, lanes);
  return changed;
}

function tell(
  { cfg }: Sender,
  client: Pick<Db, 'query'>,
  a: MeasureAlert,
  state: 'firing' | 'ok',
  since: Date,
  r: Reading,
): Promise<Lane[]> {
  const label =
    state === 'ok'
      ? 'RESOLVED'
      : ({ critical: 'FIRING', error: 'WARNING', warning: 'WARNING', info: 'NOTICE' } as const)[
          a.severity
        ];
  const over = WINDOWS[a.window_minutes] ?? `${a.window_minutes} minutes`;
  const link = linkOf(cfg, a, r.key);
  const condition = conditionText(a, a.kind === 'network' ? r.label : null);
  const lasted = state === 'ok' ? spanText(a.last_eval!.getTime() - since.getTime()) : '';
  const now =
    state === 'firing'
      ? `${readingText(a, r)} (${condition.replace(/^./, (c) => c.toLowerCase())}).`
      : r.n
        ? `${readingText(a, r)}, back within the limit. It lasted ${lasted}.`
        : `${a.kind === 'network' ? readingText(a, r).replace(/ on \d+ checks?$/, '') : r.label || 'the measure'} has nothing to read over the last ${over}, so it is no longer over the limit. It lasted ${lasted}.`;
  return recordChange(client, {
    org: a.org_id,
    alert: `measure:${a.id}:${r.key}`,
    since,
    channel: a.channel_id,
    detail: { measure_alert: a.id, key: r.key, value: r.value },
    event: {
      state,
      rule: a.name,
      check: '',
      agent: r.label || r.key,
      message: `[${label}] ${a.name}: ${now}${link ? ` ${link}` : ''}`,
      run: link,
      dedup: `measure:${a.id}:${r.key}`,
      severity: a.severity,
      fields: { condition, threshold: String(a.threshold), since: since.toISOString(), lasted },
    },
  });
}

export interface MeasureAlertView extends MeasureAlert {
  channel_name: string | null;
  firing: Array<{ key: string; label: string; value: number | null; since: Date }>;
}

export async function listMeasureAlerts(db: Db, orgId: string): Promise<MeasureAlertView[]> {
  return (
    await db.query<MeasureAlertView>(
      `SELECT m.*, m.threshold::float8 AS threshold, ch.name AS channel_name,
              COALESCE((SELECT json_agg(json_build_object('key', s.key, 'label', s.label, 'value', s.value, 'since', s.since) ORDER BY s.since)
                          FROM measure_alert_state s WHERE s.alert_id = m.id), '[]') AS firing
         FROM measure_alerts m LEFT JOIN alert_channels ch ON ch.id = m.channel_id
        WHERE m.org_id = $1 ORDER BY lower(m.name)`,
      [orgId],
    )
  ).rows;
}

export async function getMeasureAlert(
  db: Db,
  orgId: string,
  id: string,
): Promise<MeasureAlert | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (
    (
      await db.query<MeasureAlert>(
        'SELECT *, threshold::float8 AS threshold FROM measure_alerts WHERE id = $1 AND org_id = $2',
        [id, orgId],
      )
    ).rows[0] ?? null
  );
}

/** Saves a new alert (no id) or changes one. A changed condition starts again: what was firing is forgotten, and channels that were told of it hear that it was closed (alertoutbox.ts). */
export async function saveMeasureAlert(
  db: Db,
  orgId: string,
  by: string,
  v: ReturnType<typeof readAlert>,
  id?: string,
): Promise<string> {
  if (v.channel_id) {
    const ok = await db.query('SELECT 1 FROM alert_channels WHERE id = $1 AND org_id = $2', [
      v.channel_id,
      orgId,
    ]);
    if (!ok.rowCount) throw new MeasureAlertError('That channel is not one of this team’s');
  }
  const clash = await db.query(
    'SELECT 1 FROM measure_alerts WHERE org_id = $1 AND lower(name) = lower($2) AND id IS DISTINCT FROM $3::uuid',
    [orgId, v.name, id ?? null],
  );
  if (clash.rowCount) throw new MeasureAlertError(`There is already an alert called “${v.name}”`);
  const vals = [
    v.name,
    v.kind,
    v.query,
    v.op,
    v.threshold,
    v.window_minutes,
    v.min_samples,
    v.asn,
    v.severity,
    v.channel_id,
    v.enabled,
  ];
  if (id) {
    const r = await db.query(
      `UPDATE measure_alerts SET name = $3, kind = $4, query = $5, op = $6, threshold = $7, window_minutes = $8, min_samples = $9, asn = $10,
              severity = $11, channel_id = $12, enabled = $13, last_eval = NULL, last_error = NULL
        WHERE id = $1 AND org_id = $2`,
      [id, orgId, ...vals],
    );
    if (!r.rowCount) throw new MeasureAlertError('No such alert');
    await db.query('DELETE FROM measure_alert_state WHERE alert_id = $1', [id]);
    return id;
  }
  return (
    await db.query<{ id: string }>(
      `INSERT INTO measure_alerts (org_id, name, kind, query, op, threshold, window_minutes, min_samples, asn, severity, channel_id, enabled, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [orgId, ...vals, by],
    )
  ).rows[0].id;
}

export async function deleteMeasureAlert(db: Db, orgId: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  return (
    ((await db.query('DELETE FROM measure_alerts WHERE id = $1 AND org_id = $2', [id, orgId]))
      .rowCount ?? 0) > 0
  );
}
