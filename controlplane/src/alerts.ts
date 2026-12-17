import { outboundFetch } from './destinations';
import { recentChangesText } from './changes';
import { explainRun } from './why';
import { plainFailure } from './explain';
import type { Db } from './db';
import type { Config } from './config';
import { activeWindow } from './maintenance';
import type { AlertEvent, ChannelKind } from './notify';
import { attempt, enqueue, setEvent, type Notice, type Told } from './alertoutbox';
import type { Settings } from './channelsettings';
import { systemAgent } from './heartbeat';
import { SILENT_SUITE } from './agentsilence';
import { render, TemplateError, type Fields } from './templating';
import type { Mailer } from './mailer';
import { startWorkflows, type WfFetch } from './workflows';

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

interface RunCtx {
  checkId: string;
  checkSlug: string;
  agentId: string;
  agentName: string;
  runUid: string;
}

/** Rule kinds that watch a number inside the run's data, with how to read it and how to say it. */
export const METRIC_RULES = {
  proxy_loss_over_pct: {
    read: (d: Data) =>
      num((d.proxy as Data | undefined)?.used ? (d.proxy as Data).loss_pct : undefined),
    unit: '%',
    what: 'packet loss to the proxy',
  },
  proxy_latency_over_ms: {
    read: (d: Data) =>
      num((d.proxy as Data | undefined)?.used ? (d.proxy as Data).avg_ms : undefined),
    unit: ' ms',
    what: 'average latency to the proxy',
  },
  proxy_jitter_over_ms: {
    read: (d: Data) =>
      num((d.proxy as Data | undefined)?.used ? (d.proxy as Data).jitter_ms : undefined),
    unit: ' ms',
    what: 'jitter to the proxy',
  },
  jitter_over_ms: { read: (d: Data) => num(d.jitter_ms), unit: ' ms', what: 'jitter' },
  api_completion_below: {
    read: (d: Data) => num(d.completion_pct),
    unit: '%',
    what: 'share of API steps that passed',
    below: true,
  },
  api_time_over_ms: {
    read: (d: Data) => num(d.transaction_ms),
    unit: ' ms',
    what: 'API transaction time',
  },
  lcp_over_ms: {
    read: (d: Data) => num((d.vitals as Data | undefined)?.lcp_ms),
    unit: ' ms',
    what: 'Largest Contentful Paint',
  },
  cls_over: {
    read: (d: Data) => num((d.vitals as Data | undefined)?.cls),
    unit: '',
    what: 'Cumulative Layout Shift',
  },
  inp_over_ms: {
    read: (d: Data) => num((d.vitals as Data | undefined)?.inp_ms),
    unit: ' ms',
    what: 'Interaction to Next Paint',
  },
  hop_count_over: {
    read: (d: Data) => num(d.hop_count),
    unit: ' hops',
    what: 'number of hops to the destination',
  },
  path_mtu_below: {
    read: (d: Data) => num((d.mtu as Data | undefined)?.bytes),
    unit: ' bytes',
    what: 'path MTU',
    below: true,
  },
  perf_score_below: {
    read: (d: Data) => num((d.quality as Data | undefined)?.score),
    unit: '',
    what: 'performance score',
    below: true,
  },
  a11y_issues_over: {
    read: (d: Data) => num(((d.quality as Data | undefined)?.a11y as Data | undefined)?.serious),
    unit: '',
    what: 'serious accessibility problems',
  },
  page_weight_over_kb: {
    read: (d: Data) => {
      const b = num(((d.quality as Data | undefined)?.weight as Data | undefined)?.bytes);
      return b === null ? null : Math.round(b / 1024);
    },
    unit: ' KB',
    what: 'page weight',
  },
  js_weight_over_kb: {
    read: (d: Data) => {
      const w = (d.quality as Data | undefined)?.weight as Data | undefined;
      if (!w) return null;
      const js = ((w.byType as Data | undefined)?.js as Data | undefined)?.bytes;
      return Math.round((num(js) ?? 0) / 1024);
    },
    unit: ' KB',
    what: 'JavaScript weight',
  },
  ntp_offset_over_ms: {
    read: (d: Data) => {
      const v = num(d.offset_ms);
      return v === null ? null : Math.abs(v);
    },
    unit: ' ms',
    what: 'clock offset (either direction)',
  },
} as const satisfies Record<
  string,
  { read: (d: Data) => number | null; unit: string; what: string; below?: boolean }
>;
type Data = Record<string, unknown>;
/** What a message can say about the check it is for: its name, type, target and group, the site of the agent and the team. */
interface CheckContext {
  name: string;
  type: string;
  target: string;
  group_name: string | null;
  site: string | null;
  team: string;
}
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export type RuleKind =
  | 'consecutive_failures'
  | 'duration_over_ms'
  | 'dest_loss_over_pct'
  | 'duration_anomaly'
  | 'no_data'
  | keyof typeof METRIC_RULES;
export const RULE_KINDS: string[] = [
  'consecutive_failures',
  'duration_over_ms',
  'dest_loss_over_pct',
  'duration_anomaly',
  'no_data',
  ...Object.keys(METRIC_RULES),
];

interface Rule {
  id: string;
  name: string;
  kind: RuleKind;
  threshold: string;
  consecutive: number;
  channel_name: string | null;
  channel_kind: ChannelKind | null;
  channel_url: string | null;
  channel_sign: string | null;
  channel_settings: Settings | null;
  org_id: string;
  message_template: string | null;
  error_contains: string | null;
  renotify_minutes: number | null;
  muted: boolean;
  severity: string;
  esc_kind: ChannelKind | null;
  esc_url: string | null;
  esc_sign: string | null;
  esc_settings: Settings | null;
  escalate_after_minutes: number | null;
  extra_channels: {
    kind: ChannelKind;
    url: string;
    sign_secret: string | null;
    settings: Settings | null;
    name: string;
  }[];
  min_agents: number | null; // quorum: how many agents must see it (null = each agent on its own)
}

function describe(rule: Rule): string {
  const base = describeKind(rule);
  return rule.min_agents
    ? `${base}, seen by at least ${rule.min_agents} location${rule.min_agents === 1 ? '' : 's'}`
    : base;
}
function describeKind(rule: Rule): string {
  switch (rule.kind) {
    case 'consecutive_failures':
      return `${rule.consecutive} consecutive failure(s)${rule.error_contains ? ` mentioning "${rule.error_contains}"` : ''}`;
    case 'duration_over_ms':
      return `duration over ${rule.threshold} ms for ${rule.consecutive} run(s)`;
    case 'dest_loss_over_pct':
      return `destination loss over ${rule.threshold}% for ${rule.consecutive} run(s)`;
    case 'duration_anomaly':
      return `slower than usual for ${rule.consecutive} run(s)`;
    case 'no_data':
      return 'no agent is reporting for it (nothing is running, which is not the same as failing)';
    default: {
      const m = METRIC_RULES[rule.kind];
      const u = m.unit.trim();
      return `${m.what} ${'below' in m ? 'below' : 'over'} ${rule.threshold}${u.length > 2 || u === 'KB' ? ' ' : ''}${u} for ${rule.consecutive} run(s)`;
    }
  }
}

/** What the latest run measured for this rule, in words: what its page and the firing table show next to the limit. */
export function readingOf(
  rule: Pick<Rule, 'kind' | 'threshold' | 'error_contains'>,
  latest: Latest | undefined,
  baseline?: { median: number } | null,
): string {
  if (!latest) return '';
  switch (rule.kind) {
    case 'consecutive_failures':
      return latest.status === 'failed' ? (latest.error ?? 'failed') : 'passed';
    case 'duration_over_ms':
    case 'duration_anomaly':
      return latest.duration_ms != null
        ? `${latest.duration_ms} ms${baseline ? ` (normally about ${Math.round(baseline.median)} ms)` : ''}`
        : '';
    case 'dest_loss_over_pct':
      return latest.dest_loss_pct != null ? `${latest.dest_loss_pct}% loss` : '';
    case 'no_data':
      return latest.suite === SILENT_SUITE ? (latest.error ?? 'no data') : 'reporting';
    default: {
      const m = METRIC_RULES[rule.kind as keyof typeof METRIC_RULES];
      const v = m && latest.data ? m.read(latest.data) : null;
      return v === null || v === undefined ? '' : `${Math.round(v * 100) / 100}${m.unit}`;
    }
  }
}

/** A rule's own message: the same template language as channels ({{field}}, filters, {{#if}}); unknown names are left as written. */
export function renderTemplate(tpl: string, vals: Record<string, string>): string {
  try {
    return render(tpl, vals);
  } catch (e) {
    if (e instanceof TemplateError) return tpl;
    throw e;
  }
}

const stripUserinfo = (u: string) => u.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1');

/** Everything a template can refer to for one alert (see FIELDS in templating.ts). */
async function alertFields(
  db: Db,
  rule: Rule,
  ctx: RunCtx,
  o: {
    quorum?: Quorum | null;
    next: 'firing' | 'ok';
    label: string;
    reminder: boolean;
    severity: string;
    link: string;
    latest?: Latest;
    since: string;
    why: string;
    changes: string;
  },
): Promise<Fields> {
  const x =
    (
      await db
        .query(
          `SELECT c.name, c.type, c.target, c.group_name, (SELECT site FROM agents WHERE id = $2) AS site, (SELECT name FROM orgs WHERE id = c.org_id) AS team FROM checks c WHERE c.id = $1`,
          [ctx.checkId, ctx.agentId],
        )
        .catch(() => ({ rows: [] as Partial<CheckContext>[] }))
    ).rows[0] ?? {};
  return {
    state: o.next,
    status: o.label,
    reminder: String(o.reminder),
    severity: o.severity,
    rule: rule.name,
    condition: describe(rule),
    threshold: String(Number(rule.threshold)),
    locations: o.quorum ? o.quorum.failing.map((f) => f.name).join(', ') : ctx.agentName,
    locations_failing: String(o.quorum ? o.quorum.failing.length : 1),
    locations_total: String(o.quorum ? o.quorum.total : 1),
    check: ctx.checkSlug,
    check_name: x.name ?? ctx.checkSlug,
    check_type: x.type ?? '',
    target: stripUserinfo(String(x.target ?? '')),
    group: x.group_name ?? '',
    agent: ctx.agentName,
    site: x.site ?? '',
    team: x.team ?? '',
    error: o.latest?.error ?? '',
    duration: o.latest?.duration_ms != null ? `${o.latest.duration_ms} ms` : '',
    duration_ms: o.latest?.duration_ms != null ? String(o.latest.duration_ms) : '',
    what:
      o.next === 'firing' && o.latest && o.latest.status !== 'passed'
        ? (() => {
            const p = plainFailure(
              String(x.type ?? ''),
              o.latest.error,
              o.latest.data as Record<string, unknown> | null,
            );
            return [p.headline, p.meaning[0] ?? ''].filter(Boolean).join(' ');
          })()
        : '',
    why: o.why,
    changes: o.changes,
    time: new Date().toISOString(),
    since: o.since,
    link: o.link,
    run_id: ctx.runUid,
    dedup: `${rule.id}:${ctx.checkId}:${ctx.agentId}`,
    message: '',
  };
}

interface Latest {
  status: string;
  duration_ms: number | null;
  dest_loss_pct: number | null;
  error: string | null;
  suite?: string | null;
  data: Data | null;
}

async function recent(db: Db, rule: Rule, ctx: RunCtx): Promise<Latest[]> {
  // A "no data" rule looks at the check's newest result from anyone: silence is a fact about the check, not about one agent.
  // Every other rule leaves the silent-agent notes out, so "nothing is running" is never counted as a failure.
  if (rule.kind === 'no_data')
    return (
      await db.query<Latest>(
        `SELECT status, duration_ms, dest_loss_pct, error, suite, extra->'data' AS data FROM runs
       WHERE check_id = $1 AND NOT manual ORDER BY ts DESC, uid DESC LIMIT 1`,
        [ctx.checkId],
      )
    ).rows;
  return (
    await db.query<Latest>(
      `SELECT status, duration_ms, dest_loss_pct, error, suite, extra->'data' AS data FROM runs
     WHERE check_id = $1 AND agent_uuid = $2 AND NOT manual AND suite IS DISTINCT FROM $4 ORDER BY ts DESC, uid DESC LIMIT $3`,
      [ctx.checkId, ctx.agentId, rule.consecutive, SILENT_SUITE],
    )
  ).rows;
}

export interface Baseline {
  median: number;
  mad: number;
  n: number;
  basis: 'this hour of the week' | 'the last 14 days';
}

/**
 * What is normal for this check on this agent: the median passing duration and the median absolute
 * deviation over the last 14 days
 * (leaving out the most recent hour so a slowdown does not become the norm), using the same hour of
 * the week when there is enough
 * history for it (traffic and load follow the working week), otherwise all of it. null until there
 * are 30 runs to learn from.
 */
const baselines = new Map<string, { at: number; value: Baseline | null }>();
/**
 * baselineFor, reused for `cfg.baselineCacheSeconds`. Working it out reads two weeks of a check's runs, and every result of a check with a
 * baseline rule asks for it; a figure built from two weeks of history (leaving out the last hour) does not change in five minutes.
 */
async function baselineCached(
  db: Db,
  cfg: Config,
  checkId: string,
  agentId: string,
): Promise<Baseline | null> {
  const ttl = cfg.baselineCacheSeconds * 1000;
  if (!ttl) return baselineFor(db, checkId, agentId);
  const key = `${checkId}/${agentId}`;
  const hit = baselines.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await baselineFor(db, checkId, agentId);
  if (baselines.size > 5000) baselines.clear();
  baselines.set(key, { at: Date.now(), value });
  return value;
}

export async function baselineFor(
  db: Db,
  checkId: string,
  agentId: string,
): Promise<Baseline | null> {
  for (const [basis, hourOfWeek] of [
    ['this hour of the week', true],
    ['the last 14 days', false],
  ] as const) {
    const where = `check_id = $1 AND agent_uuid = $2 AND status = 'passed' AND NOT maintenance AND NOT manual AND duration_ms IS NOT NULL AND ts > now() - interval '14 days' AND ts < now() - interval '1 hour'
      ${hourOfWeek ? `AND extract(isodow FROM ts AT TIME ZONE 'UTC') = extract(isodow FROM now() AT TIME ZONE 'UTC') AND extract(hour FROM ts AT TIME ZONE 'UTC') = extract(hour FROM now() AT TIME ZONE 'UTC')` : ''}`;
    const m = (
      await db.query(
        `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS med, count(*)::int AS n FROM runs WHERE ${where}`,
        [checkId, agentId],
      )
    ).rows[0];
    if (!m || m.n < (hourOfWeek ? 20 : 30) || m.med === null) continue;
    const mad = (
      await db.query(
        `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(duration_ms - $3)) AS mad FROM runs WHERE ${where}`,
        [checkId, agentId, m.med],
      )
    ).rows[0].mad;
    return { median: Number(m.med), mad: Number(mad ?? 0), n: m.n, basis };
  }
  return null;
}

/** The slowest a run can be before it is unusual: k robust standard deviations above the median, and also clearly (30% and 50 ms) above it. */
export const anomalyLimit = (b: Baseline, k: number): number =>
  Math.max(b.median + k * 1.4826 * b.mad, b.median * 1.3, b.median + 50);

function conditionMet(rule: Rule, rows: Latest[], baseline?: Baseline | null): boolean {
  // "no data" is about the check as a whole: its newest result is the sweep's note that no agent is reporting
  if (rule.kind === 'no_data') return rows[0]?.suite === SILENT_SUITE;
  if (rows.length < rule.consecutive) return false;
  const t = Number(rule.threshold);
  switch (rule.kind) {
    case 'consecutive_failures': {
      const needle = rule.error_contains?.toLowerCase();
      return rows.every(
        (r) => r.status === 'failed' && (!needle || (r.error ?? '').toLowerCase().includes(needle)),
      );
    }
    case 'duration_over_ms':
      return rows.every((r) => r.duration_ms !== null && r.duration_ms > t);
    case 'dest_loss_over_pct':
      return rows.every((r) => r.dest_loss_pct !== null && r.dest_loss_pct > t);
    case 'proxy_loss_over_pct':
    case 'proxy_latency_over_ms':
    case 'proxy_jitter_over_ms':
    case 'jitter_over_ms':
    case 'api_completion_below':
    case 'api_time_over_ms':
    case 'path_mtu_below':
    case 'hop_count_over':
    case 'ntp_offset_over_ms':
    case 'lcp_over_ms':
    case 'cls_over':
    case 'inp_over_ms':
    case 'perf_score_below':
    case 'a11y_issues_over':
    case 'page_weight_over_kb':
    case 'js_weight_over_kb': {
      const m = METRIC_RULES[rule.kind];
      const below = 'below' in m;
      return rows.every((r) => {
        const v = r.data ? m.read(r.data) : null;
        return v !== null && (below ? v < t : v > t);
      });
    }
    case 'duration_anomaly': {
      if (!baseline) return false;
      const lim = anomalyLimit(baseline, t || 4);
      return rows.every(
        (r) => r.status === 'passed' && r.duration_ms !== null && r.duration_ms > lim,
      );
    }
  }
}

interface Quorum {
  failing: Array<{ id: string; name: string }>;
  total: number;
}

/** The agents that reported this check recently, and which of them currently meet the rule's condition. */
async function quorumOf(db: Db, cfg: Config, rule: Rule, ctx: RunCtx): Promise<Quorum> {
  const agents = (
    await db.query(
      `SELECT DISTINCT r.agent_uuid AS id, r.agent_id AS name FROM runs r JOIN checks c ON c.id = r.check_id LEFT JOIN agents a ON a.id = r.agent_uuid
     WHERE r.check_id = $1 AND NOT r.manual AND r.agent_uuid IS NOT NULL AND NOT COALESCE(a.system, false)
       AND r.ts > now() - make_interval(secs => GREATEST(900, 3 * c.interval_seconds))`,
      [ctx.checkId],
    )
  ).rows as Array<{ id: string; name: string }>;
  const failing: Quorum['failing'] = [];
  // every agent's latest results in one round trip (a rule with a quorum is checked at each result, so this is the hot path)
  const byAgent = new Map<string, Latest[]>();
  if (agents.length) {
    const ids = agents.map((a) => a.id);
    for (const r of (
      await db.query<Latest & { agent: string }>(
        `SELECT a.id AS agent, x.status, x.duration_ms, x.dest_loss_pct, x.error, x.suite, x.data
           FROM unnest($2::uuid[]) a(id)
           CROSS JOIN LATERAL (SELECT status, duration_ms, dest_loss_pct, error, suite, extra->'data' AS data FROM runs
              WHERE check_id = $1 AND agent_uuid = a.id AND NOT manual AND suite IS DISTINCT FROM $4
              ORDER BY ts DESC, uid DESC LIMIT $3) x`,
        [ctx.checkId, ids, rule.consecutive, SILENT_SUITE],
      )
    ).rows) {
      const l = byAgent.get(r.agent) ?? [];
      l.push(r);
      byAgent.set(r.agent, l);
    }
  }
  for (const a of agents) {
    const rows = byAgent.get(a.id) ?? [];
    const baseline =
      rule.kind === 'duration_anomaly' ? await baselineCached(db, cfg, ctx.checkId, a.id) : null;
    if (conditionMet(rule, rows, baseline)) failing.push(a);
  }
  return { failing, total: agents.length };
}

/** Evaluate every rule for the (check, agent) pair that just reported; notify on state changes, and remind while a problem stays unacknowledged. */
export async function evaluateAlerts(
  db: Db,
  cfg: Config,
  ctx: RunCtx,
  fetchFn: FetchLike = outboundFetch as unknown as FetchLike,
  mail?: Mailer,
): Promise<number> {
  const { rows: rules } = await db.query<Rule>(
    `SELECT r.id, r.name, r.kind, r.threshold, r.consecutive, c.name AS channel_name, c.kind AS channel_kind, c.url AS channel_url, c.sign_secret AS channel_sign, c.settings AS channel_settings, r.org_id,
            r.message_template, r.error_contains, r.renotify_minutes, r.severity, (r.muted_until IS NOT NULL AND r.muted_until > now()) AS muted,
            e.kind AS esc_kind, e.url AS esc_url, e.sign_secret AS esc_sign, e.settings AS esc_settings, r.escalate_after_minutes, r.min_agents
     FROM alert_rules r LEFT JOIN alert_channels c ON c.id = r.channel_id AND c.enabled LEFT JOIN alert_channels e ON e.id = r.escalate_channel_id AND e.enabled
     WHERE r.enabled AND r.org_id = (SELECT org_id FROM checks WHERE id = $1 AND enabled) AND (r.check_id IS NULL OR r.check_id = $1)
       AND (r.tag IS NULL OR EXISTS (SELECT 1 FROM checks WHERE id = $1 AND r.tag = ANY(tags)))
       AND (r.check_type IS NULL OR r.check_type = (SELECT type FROM checks WHERE id = $1))`,
    [ctx.checkId],
  );
  let fired = 0;
  for (const rule of rules) {
    rule.extra_channels = (
      await db.query(
        `SELECT c.name, c.kind, c.url, c.sign_secret, c.settings FROM alert_rule_channels x JOIN alert_channels c ON c.id = x.channel_id AND c.enabled WHERE x.rule_id = $1 ORDER BY c.name`,
        [rule.id],
      )
    ).rows as Rule['extra_channels'];
    const rows = await recent(db, rule, ctx);
    const baseline =
      rule.kind === 'duration_anomaly'
        ? await baselineCached(db, cfg, ctx.checkId, ctx.agentId)
        : null;
    // A quorum rule counts the agents that currently see the problem and fires when enough do; its
    // state belongs to the check (held by the hidden system agent), not to one agent.
    const quorum =
      rule.min_agents && rule.kind !== 'no_data' ? await quorumOf(db, cfg, rule, ctx) : null;
    const met = quorum
      ? quorum.failing.length >= rule.min_agents!
      : conditionMet(rule, rows, baseline);
    const sid =
      quorum || rule.kind === 'no_data' ? (await systemAgent(db, rule.org_id)).id : ctx.agentId;
    const cur = await db.query(
      `SELECT state, since, acked_at, escalated_at, last_notified, (last_notified IS NOT NULL AND last_notified < now() - make_interval(mins => $4)) AS due,
              (since < now() - make_interval(mins => $5)) AS esc_due
       FROM alert_state WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3`,
      [rule.id, ctx.checkId, sid, rule.renotify_minutes ?? 0, rule.escalate_after_minutes ?? 0],
    );
    const state = cur.rows[0]?.state ?? 'ok';
    let next: 'firing' | 'ok' | null = null;
    let reminder = false;
    if (met && state !== 'firing') next = 'firing';
    else if (!met && state === 'firing') next = 'ok';
    else if (
      met &&
      state === 'firing' &&
      rule.renotify_minutes &&
      !cur.rows[0].acked_at &&
      cur.rows[0].due
    ) {
      next = 'firing';
      reminder = true;
    }
    if (
      !next &&
      met &&
      state === 'firing' &&
      rule.escalate_after_minutes &&
      rule.esc_url &&
      rule.esc_kind &&
      !rule.muted &&
      !cur.rows[0].acked_at &&
      !cur.rows[0].escalated_at &&
      cur.rows[0].esc_due &&
      !(await activeWindow(db, ctx.checkId, ctx.agentId))
    ) {
      const escSince = cur.rows[0]?.since ? new Date(cur.rows[0].since) : new Date();
      const escChannel = {
        name: 'escalation channel',
        kind: rule.esc_kind,
        url: rule.esc_url,
        sign_secret: rule.esc_sign,
        org_id: rule.org_id,
        settings: rule.esc_settings,
      };
      const link = cfg.publicUrl ? `${cfg.publicUrl}/runs/${ctx.runUid}` : '';
      const ef = await alertFields(db, rule, ctx, {
        next: 'firing',
        label: 'ESCALATED',
        reminder: false,
        severity: 'critical',
        link,
        since: cur.rows[0]?.since ? new Date(cur.rows[0].since).toISOString() : '',
        why: '',
        changes: '',
        quorum,
      });
      const message = `[ESCALATED] ${rule.name}: ${ef.check_name} from ${quorum ? 'several locations' : ctx.agentName} has been firing for ${rule.escalate_after_minutes}+ minutes with no acknowledgement${link ? ` ${link}` : ''}`;
      ef.message = message;
      const escEvent: AlertEvent = {
        state: 'firing',
        rule: rule.name,
        check: ctx.checkSlug,
        check_name: ef.check_name,
        agent: ctx.agentName,
        message,
        run: link || undefined,
        dedup: `${rule.id}:${ctx.checkId}:${sid}`,
        severity: 'critical',
        fields: ef,
      };
      // claimed and queued together, like a change of state
      let escQueued: { id: string; key: string }[] = [];
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const claimed = await client.query(
          'UPDATE alert_state SET escalated_at = now() WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3 AND escalated_at IS NULL',
          [rule.id, ctx.checkId, sid],
        );
        if (claimed.rowCount)
          escQueued = await enqueue(client, [
            {
              key: `${rule.id}:${ctx.checkId}:${sid}:escalated:${escSince.toISOString()}:0`,
              orgId: rule.org_id,
              ruleId: rule.id,
              checkId: ctx.checkId,
              agentId: sid,
              state: 'firing',
              reminder: true, // not a change of state: never held back for being older than the state
              since: escSince,
              channel: escChannel,
              event: escEvent,
            },
          ]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
      if (escQueued.length) {
        const r = await attempt({ db, cfg, fetch: fetchFn, mail }, escQueued[0].id);
        const ins = await db.query(
          `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, delivery_error, org_id, rule_id, check_id, agent_id, run_uid, detail) VALUES ($1,$2,$3,'escalated',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id::text`,
          [
            rule.name,
            ctx.checkSlug,
            ctx.agentName,
            message,
            r.delivered,
            r.error,
            rule.org_id,
            rule.id,
            ctx.checkId,
            sid,
            ctx.runUid,
            JSON.stringify({
              told: [{ name: 'escalation channel', delivered: r.delivered, error: r.error }],
            }),
          ],
        );
        await db.query('UPDATE alert_outbox SET event_id = $1 WHERE id = $2', [
          ins.rows[0].id,
          escQueued[0].id,
        ]);
        fired++;
      }
    }
    if (!next) continue;
    // Planned maintenance: hold back new alerts. If the problem outlasts the window it fires on the
    // next run.
    if (next === 'firing' && !reminder && (await activeWindow(db, ctx.checkId, ctx.agentId)))
      continue;
    if (reminder && (await activeWindow(db, ctx.checkId, ctx.agentId))) continue;

    const label = reminder ? 'STILL FIRING' : next === 'firing' ? 'FIRING' : 'RESOLVED';
    const targets: {
      name: string;
      kind: ChannelKind;
      url: string;
      sign_secret: string | null;
      settings: Settings | null;
    }[] = [];
    if (rule.channel_url && rule.channel_kind)
      targets.push({
        name: rule.channel_name ?? 'channel',
        kind: rule.channel_kind,
        url: rule.channel_url,
        sign_secret: rule.channel_sign,
        settings: rule.channel_settings,
      });
    for (const x of rule.extra_channels)
      if (!targets.some((t) => t.url === x.url && t.kind === x.kind)) targets.push(x);
    let since = cur.rows[0]?.since ? new Date(cur.rows[0].since) : new Date();
    // What is queued here is the short form; the full text replaces it below, before the first delivery. If this process dies in
    // between, the worker still sends this, so the team hears of the change either way.
    const notices = (): Notice[] =>
      targets.map((t, i) => ({
        key: `${rule.id}:${ctx.checkId}:${sid}:${reminder ? `remind:${Date.now()}` : next}:${since.toISOString()}:${i}`,
        orgId: rule.org_id,
        ruleId: rule.id,
        checkId: ctx.checkId,
        agentId: sid,
        state: next,
        reminder,
        since,
        channel: { ...t, org_id: rule.org_id },
        event: {
          state: next,
          rule: rule.name,
          check: ctx.checkSlug,
          agent: ctx.agentName,
          message: `[${label}] ${rule.name}: ${ctx.checkSlug} from ${quorum ? 'several locations' : ctx.agentName}`,
          dedup: `${rule.id}:${ctx.checkId}:${sid}`,
          severity: rule.severity,
          reminder,
        },
      }));
    let queued: { id: string; key: string }[] = [];
    if (!reminder) {
      // The change of state is claimed in one statement that only succeeds from the state this run saw, so two results for the same rule
      // arriving together (two replicas, a retried post) cannot both think they made the change and both notify. The notices are queued
      // in the same transaction: a state that changed always has its notice waiting.
      const params = [
        rule.id,
        ctx.checkId,
        sid,
        next,
        ctx.runUid,
        readingOf(rule, rows[0], baseline),
      ];
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const claimed = cur.rows[0]
          ? await client.query(
              `UPDATE alert_state SET state = $4, since = now(), acked_by = NULL, acked_at = NULL, ack_note = NULL, last_notified = NULL, escalated_at = NULL,
                 fired_run_uid = CASE WHEN $4 = 'firing' THEN $5 ELSE fired_run_uid END, reading = CASE WHEN $4 = 'firing' THEN $6 ELSE reading END
               WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3 AND state = $7 RETURNING since`,
              [...params, state],
            )
          : await client.query(
              `INSERT INTO alert_state (rule_id, check_id, agent_id, state, fired_run_uid, reading) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING since`,
              params,
            );
        if (!claimed.rowCount) {
          await client.query('ROLLBACK');
          continue; // another result already made this change
        }
        since = new Date(claimed.rows[0].since);
        if (!rule.muted) queued = await enqueue(client, notices());
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    } else if (!rule.muted) {
      queued = await enqueue(db, notices());
    }
    const link = cfg.publicUrl ? `${cfg.publicUrl}/runs/${ctx.runUid}` : '';
    const latest = rows[0];
    const vals: Record<string, string> = {
      state: label,
      rule: rule.name,
      check: ctx.checkSlug,
      agent: ctx.agentName,
      error: latest?.error ?? '',
      duration: latest?.duration_ms != null ? `${latest.duration_ms} ms` : '',
      since: cur.rows[0]?.since
        ? new Date(cur.rows[0].since).toISOString()
        : new Date().toISOString(),
      link,
    };
    const orgIdForCtx = rule.org_id as string;
    const changesTxt =
      next === 'firing'
        ? await recentChangesText(db, orgIdForCtx, ctx.checkId).catch(() => '')
        : '';
    const whyTxt =
      next === 'firing'
        ? await explainRun(db, ctx.checkId, ctx.agentId, ctx.runUid).catch(() => '')
        : '';
    vals.changes = changesTxt;
    vals.why = whyTxt;
    const fields = await alertFields(db, rule, ctx, {
      next,
      label,
      reminder,
      severity: rule.severity,
      link,
      latest,
      since: vals.since,
      why: whyTxt,
      changes: changesTxt,
      quorum,
    });
    // an alert for one location says how the others are doing, so "Paris is failing" is not read as "the check is down"
    let others = '';
    if (!quorum && next === 'firing') {
      const o = (
        await db
          .query(
            `SELECT count(*)::int AS n, count(*) FILTER (WHERE rl.status = 'failed')::int AS failed
               FROM run_latest rl JOIN checks c ON c.id = rl.check_id
              WHERE rl.check_id = $1 AND rl.agent_uuid <> $2 AND NOT rl.maintenance
                AND rl.ts > now() - GREATEST(make_interval(secs => c.interval_seconds * 3), interval '1 hour')`,
            [ctx.checkId, ctx.agentId],
          )
          .catch(() => ({ rows: [] }))
      ).rows[0] as { n: number; failed: number } | undefined;
      if (o && o.n > 0)
        others =
          o.failed === 0
            ? ` The ${o.n === 1 ? 'other location is' : `other ${o.n} locations are`} passing.`
            : ` ${o.failed} of the ${o.n === 1 ? 'other location' : `other ${o.n} locations`} ${o.failed === 1 ? 'is' : 'are'} failing too.`;
    }
    fields.others = others.trim();
    const where = quorum
      ? `${quorum.failing.length} of ${quorum.total} location${quorum.total === 1 ? '' : 's'}${quorum.failing.length ? ` (${quorum.failing.map((f) => f.name).join(', ')})` : ''}`
      : `${ctx.agentName}`;
    const message = rule.message_template?.trim()
      ? renderTemplate(rule.message_template, { ...fields, state: label }).slice(0, 2000)
      : `[${label}] ${rule.name}: ${fields.check_name} from ${where} (${describe(rule)}${baseline ? `: normally about ${Math.round(baseline.median)} ms for ${baseline.basis}, now ${latest?.duration_ms ?? '?'} ms` : ''})${others}${link ? ` ${link}` : ''}${whyTxt ? ` Why: ${whyTxt}` : ''}${changesTxt ? ` ${changesTxt}.` : ''}`;

    fields.message = message;
    let delivered: boolean | null = null;
    let error: string | null = null;
    if (rule.muted) {
      error = 'muted'; // recorded, not sent
    }
    const told: Told[] = [];
    const fullEvent: AlertEvent = {
      state: next,
      rule: rule.name,
      check: ctx.checkSlug,
      check_name: fields.check_name,
      agent: ctx.agentName,
      message,
      run: link || undefined,
      dedup: `${rule.id}:${ctx.checkId}:${sid}`,
      severity: rule.severity,
      reminder,
      fields,
    };
    if (!rule.muted) {
      for (const q of queued) {
        await setEvent(db, q.id, fullEvent);
        const r = await attempt({ db, cfg, fetch: fetchFn, mail }, q.id);
        told.push({
          name: r.name || targets[Number(q.key.split(':').pop())]?.name || 'channel',
          delivered: r.delivered,
          error: r.error,
        });
      }
      if (told.length) {
        delivered = told.every((t) => t.delivered);
        error =
          told
            .filter((t) => t.error)
            .map((t) => (told.length > 1 ? `${t.name}: ${t.error}` : t.error))
            .join('; ') || null;
      }
    }
    if (next === 'firing' && !rule.muted && (told.length ? told.some((t) => t.delivered) : true))
      await db.query(
        'UPDATE alert_state SET last_notified = now() WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3',
        [rule.id, ctx.checkId, sid],
      );
    const ev = await db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, delivery_error, org_id, rule_id, check_id, agent_id, run_uid, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7, COALESCE((SELECT org_id FROM checks WHERE id = $8), default_org()), $9,$8,$10,$11,$12) RETURNING id::text`,
      [
        rule.name,
        ctx.checkSlug,
        ctx.agentName,
        next,
        message,
        delivered,
        error,
        ctx.checkId,
        rule.id,
        sid,
        ctx.runUid,
        JSON.stringify({
          told,
          reading: readingOf(rule, rows[0], baseline),
          muted: rule.muted,
          reminder,
        }),
      ],
    );
    if (queued.length)
      await db.query('UPDATE alert_outbox SET event_id = $1 WHERE id = ANY($2::bigint[])', [
        ev.rows[0].id,
        queued.map((q) => q.id),
      ]);
    // what the team has set up to happen next (workflows.ts): not for a repeat of a problem already announced, and not while muted
    if (!reminder && !rule.muted) {
      const c = (await db.query('SELECT tags, type FROM checks WHERE id = $1', [ctx.checkId]))
        .rows[0];
      await startWorkflows(
        { db, cfg, fetch: fetchFn as unknown as WfFetch, mail },
        {
          orgId: rule.org_id,
          ruleId: rule.id,
          checkId: ctx.checkId,
          agentId: sid,
          tags: c?.tags ?? [],
          checkType: c?.type ?? '',
          state: next,
          fields,
        },
      ).catch((e) => console.error('workflows:', (e as Error).message));
    }
    fired++;
  }
  return fired;
}

/** Someone has seen it: stop reminders for this firing alert. Returns false if it is not firing (or does not exist in this team). */
export async function acknowledge(
  db: Db,
  orgId: string,
  ruleId: string,
  checkId: string,
  agentId: string,
  who: string,
  note = '',
): Promise<boolean> {
  const text = note.trim().slice(0, 500);
  const r = await db.query(
    `UPDATE alert_state s SET acked_by = $5, acked_at = now(), ack_note = $6 FROM alert_rules r, checks c, agents a
     WHERE s.rule_id = $1 AND s.check_id = $2 AND s.agent_id = $3 AND s.state = 'firing' AND s.acked_at IS NULL
       AND r.id = s.rule_id AND r.org_id = $4 AND c.id = s.check_id AND c.org_id = $4 AND a.id = s.agent_id
     RETURNING r.name AS rule, c.slug AS check, c.name AS check_name, a.name AS agent`,
    [ruleId, checkId, agentId, orgId, who, text || null],
  );
  if (!r.rowCount) return false;
  const x = r.rows[0];
  await db.query(
    `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, org_id, rule_id, check_id, agent_id, detail) VALUES ($1,$2,$3,'ack',$4,NULL,$5,$6,$7,$8,$9)`,
    [
      x.rule,
      x.check,
      x.agent,
      `[ACKNOWLEDGED] ${x.rule}: ${x.check_name} from ${x.agent} acknowledged by ${who}${text ? `: ${text}` : ''}`,
      orgId,
      ruleId,
      checkId,
      agentId,
      JSON.stringify({ by: who, note: text || null }),
    ],
  );
  return true;
}

/** Silence notifications from a rule for a while (alerts are still tracked and recorded). minutes = 0 unmutes. */
export async function muteRule(
  db: Db,
  orgId: string,
  ruleId: string,
  minutes: number,
): Promise<boolean> {
  const r = await db.query(
    `UPDATE alert_rules SET muted_until = CASE WHEN $3 > 0 THEN now() + make_interval(mins => $3) ELSE NULL END WHERE id = $1 AND org_id = $2`,
    [ruleId, orgId, minutes],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Delete rules with their state and recorded events: events that name the rule by id, plus older ones carrying only its name unless another rule has that name. */
export async function deleteRules(db: Db, orgId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const names = (
    await db.query('SELECT name FROM alert_rules WHERE org_id = $1 AND id = ANY($2::uuid[])', [
      orgId,
      ids,
    ])
  ).rows.map((r) => r.name as string);
  await db.query(
    `DELETE FROM alert_events e WHERE e.org_id = $1 AND e.rule_id IS NULL AND e.rule_name = ANY($3::text[])
       AND NOT EXISTS (SELECT 1 FROM alert_rules r WHERE r.org_id = $1 AND r.name = e.rule_name AND NOT (r.id = ANY($2::uuid[])))`,
    [orgId, ids, names],
  );
  const r = await db.query('DELETE FROM alert_rules WHERE org_id = $1 AND id = ANY($2::uuid[])', [
    orgId,
    ids,
  ]);
  return r.rowCount ?? 0;
}

/** A rule that is turned off is never evaluated again, so close its alerts now and record that they ended; turned on again, a standing problem fires afresh. */
export async function resolveFiring(
  db: Db,
  orgId: string,
  ruleIds: string[],
  why = 'the rule was turned off',
): Promise<number> {
  if (!ruleIds.length) return 0;
  const done = await db.query(
    `UPDATE alert_state s SET state = 'ok', since = now(), acked_by = NULL, acked_at = NULL, ack_note = NULL, escalated_at = NULL
       FROM alert_rules r, checks c, agents a
      WHERE s.state = 'firing' AND s.rule_id = ANY($1::uuid[]) AND r.id = s.rule_id AND r.org_id = $2 AND c.id = s.check_id AND a.id = s.agent_id
      RETURNING r.name AS rule, c.slug AS check, c.name AS check_name, a.name AS agent, s.rule_id, s.check_id, s.agent_id`,
    [ruleIds, orgId],
  );
  for (const x of done.rows)
    await db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, org_id, rule_id, check_id, agent_id, detail)
       VALUES ($1,$2,$3,'ok',$4,NULL,$5,$6,$7,$8,$9)`,
      [
        x.rule,
        x.check,
        x.agent,
        `[RESOLVED] ${x.rule}: ${x.check_name} from ${x.agent}: ${why}`,
        orgId,
        x.rule_id,
        x.check_id,
        x.agent_id,
        JSON.stringify({ closed: why }),
      ],
    );
  return done.rowCount ?? 0;
}

/**
 * A paused check runs no more, so nothing would ever resolve its alerts: close them, with an event that says why. Runs in the
 * scheduler for every team (so a pause from the API, Terraform or a bulk action is covered) and straight after a pause in the UI.
 * A deleted rule's or agent's state goes with it; a disabled agent is left alone, since its alert is still true of the last it saw.
 */
export async function resolvePausedChecks(db: Db, orgId?: string): Promise<number> {
  const why = 'the check was paused';
  const done = await db.query(
    `UPDATE alert_state s SET state = 'ok', since = now(), acked_by = NULL, acked_at = NULL, ack_note = NULL, escalated_at = NULL
       FROM alert_rules r, checks c, agents a
      WHERE s.state = 'firing' AND r.id = s.rule_id AND c.id = s.check_id AND a.id = s.agent_id AND NOT c.enabled
        AND ($1::uuid IS NULL OR c.org_id = $1)
      RETURNING r.name AS rule, c.slug AS check, c.name AS check_name, a.name AS agent, s.rule_id, s.check_id, s.agent_id, c.org_id`,
    [orgId ?? null],
  );
  for (const x of done.rows)
    await db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, org_id, rule_id, check_id, agent_id, detail)
       VALUES ($1,$2,$3,'ok',$4,NULL,$5,$6,$7,$8,$9)`,
      [
        x.rule,
        x.check,
        x.agent,
        `[RESOLVED] ${x.rule}: ${x.check_name} from ${x.agent}: ${why}`,
        x.org_id,
        x.rule_id,
        x.check_id,
        x.agent_id,
        JSON.stringify({ closed: why }),
      ],
    );
  return done.rowCount ?? 0;
}
