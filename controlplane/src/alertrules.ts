import { anomalyLimit, type Baseline } from './baselines';
import { render, TemplateError } from './templating';

/**
 * What an alert rule says: when a result meets it, which checks it watches, and how it reads in words. Nothing here touches the database;
 * alertjudge.ts reads the results and decides, alerttell.ts tells people.
 */

/** The suite name of the notes that say no agent is reporting for a check (agentsilence.ts writes them). They are not results. */
export const SILENT_SUITE = 'agent-silent';

type Data = Record<string, unknown>;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** What the run says about the proxy, when it went through one. */
const proxyOf = (d: Data): Data => {
  const proxy = d.proxy as Data | undefined;
  return proxy?.used ? proxy : {};
};

/** Rule kinds that watch a number inside the run's data, with how to read it and how to say it. */
export const METRIC_RULES = {
  proxy_loss_over_pct: {
    // older agents say nothing about the loss when there was none
    read: (d: Data) => num(proxyOf(d).loss_pct) ?? (num(proxyOf(d).sent) ? 0 : null),
    unit: '%',
    what: 'packet loss to the proxy',
  },
  proxy_latency_over_ms: {
    read: (d: Data) => num(proxyOf(d).avg_ms),
    unit: ' ms',
    what: 'average latency to the proxy',
  },
  proxy_jitter_over_ms: {
    read: (d: Data) => num(proxyOf(d).jitter_ms),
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

export type MetricKind = keyof typeof METRIC_RULES;
export type RuleKind =
  | 'consecutive_failures'
  | 'duration_over_ms'
  | 'dest_loss_over_pct'
  | 'duration_anomaly'
  | 'no_data'
  | MetricKind;
export const RULE_KINDS: string[] = [
  'consecutive_failures',
  'duration_over_ms',
  'dest_loss_over_pct',
  'duration_anomaly',
  'no_data',
  ...Object.keys(METRIC_RULES),
];
/** Does the rule watch a number in the run's data (rather than its status, time or loss, which every run has at hand)? */
export const isMetric = (kind: RuleKind): kind is MetricKind => kind in METRIC_RULES;

/**
 * The numbers that come with the network path, which can follow its run (runadditions.ts). For each, SQL that says of a row `r` of runs that it
 * does not have it. A run that measured the number itself, like the loss of a ping, is not waited for.
 */
export const LATE = {
  loss: 'r.dest_loss_pct IS NULL',
  hops: `r.extra->'data'->'hop_count' IS NULL`,
  proxy: `r.extra->'data'->'proxy'->'sent' IS NULL`,
} as const;
export type Late = keyof typeof LATE;

/** Which of them the rule watches. */
export const lateNumber = (kind: RuleKind): Late | null => {
  if (kind === 'dest_loss_over_pct') return 'loss';
  if (kind === 'hop_count_over') return 'hops';
  return kind.startsWith('proxy_') ? 'proxy' : null;
};

/** What decides when a rule fires, and for which checks. */
export interface Rule {
  id: string;
  name: string;
  kind: RuleKind;
  /** A numeric column: text as the driver reads it, a number in JSON. */
  threshold: string | number;
  /** Results in a row that have to meet it. */
  consecutive: number;
  /** A quorum: how many agents have to see it (null: each agent has its own alert). */
  min_agents: number | null;
  error_contains: string | null;
  check_id: string | null;
  tag: string | null;
  check_type: string | null;
}

/** What one result says that a rule can look at. */
export interface Latest {
  status: string;
  duration_ms: number | null;
  dest_loss_pct: number | null;
  error: string | null;
  suite?: string | null;
  data: Data | null;
}

/** The agents that see a problem, by name, and how many report the check at all. */
export interface Quorum {
  failing: string[];
  total: number;
}

/**
 * Is there one alert for the check as a whole, rather than one for each agent? For a quorum, and for "nobody is reporting": its state is
 * then kept under the team's hidden agent (systemagent.ts).
 */
export const perCheck = (r: Pick<Rule, 'kind' | 'min_agents'>): boolean =>
  r.kind === 'no_data' || r.min_agents !== null;
/** The same in SQL, for an alert_rules row `r`. */
export const PER_CHECK = `(r.kind = 'no_data' OR r.min_agents IS NOT NULL)`;

/** Does the rule watch this check? A heartbeat has no locations, so a rule about several of them has nothing to say about it. */
export const covers = (
  r: Pick<Rule, 'kind' | 'min_agents' | 'check_id' | 'tag' | 'check_type'>,
  c: { id: string; type: string; tags: string[] },
): boolean =>
  (r.check_id === null || r.check_id === c.id) &&
  (r.tag === null || c.tags.includes(r.tag)) &&
  (r.check_type === null || r.check_type === c.type) &&
  !(r.min_agents !== null && r.kind !== 'no_data' && c.type === 'heartbeat');
/** The same in SQL, for an alert_rules row `r` and a checks row `c`. */
export const COVERS = `((r.check_id IS NULL OR r.check_id = c.id) AND (r.tag IS NULL OR r.tag = ANY(c.tags)) AND (r.check_type IS NULL OR r.check_type = c.type)
   AND NOT (r.min_agents IS NOT NULL AND r.kind <> 'no_data' AND c.type = 'heartbeat'))`;

/** SQL: does the agent `a` run the check `c`, by itself or as one of its site? */
export const RUNS = `(a.enabled AND a.org_id = c.org_id AND (c.type <> 'browser' OR a.browser) AND (c.all_agents
   OR EXISTS (SELECT 1 FROM check_agents ca WHERE ca.check_id = c.id AND ca.agent_id = a.id)
   OR EXISTS (SELECT 1 FROM check_sites cs WHERE cs.check_id = c.id AND cs.site = a.site)))`;

/** Does this one result meet the rule's condition? The note that nobody is reporting is no result: it only speaks to the rules about that. */
export function meets(
  rule: Pick<Rule, 'kind' | 'threshold' | 'error_contains'>,
  r: Latest,
  baseline?: Baseline | null,
): boolean {
  const silent = r.suite === SILENT_SUITE;
  if (rule.kind === 'no_data' || silent) return rule.kind === 'no_data' && silent;
  const limit = Number(rule.threshold);
  switch (rule.kind) {
    case 'consecutive_failures':
      return (
        r.status === 'failed' &&
        (!rule.error_contains ||
          (r.error ?? '').toLowerCase().includes(rule.error_contains.toLowerCase()))
      );
    case 'duration_over_ms':
      return r.duration_ms !== null && r.duration_ms > limit;
    case 'dest_loss_over_pct':
      return r.dest_loss_pct !== null && r.dest_loss_pct > limit;
    case 'duration_anomaly':
      return (
        !!baseline &&
        r.status === 'passed' &&
        r.duration_ms !== null &&
        r.duration_ms > anomalyLimit(baseline, limit || 4)
      );
    default: {
      const m = METRIC_RULES[rule.kind];
      const v = r.data ? m.read(r.data) : null;
      return v !== null && ('below' in m ? v < limit : v > limit);
    }
  }
}

/** Do the newest results (newest first) meet it as many times in a row as the rule asks for? That is when an alert starts. */
export const inARow = (rule: Rule, rows: Latest[], baseline?: Baseline | null): boolean =>
  rows.length >= rule.consecutive &&
  rows.slice(0, rule.consecutive).every((r) => meets(rule, r, baseline));

/** The rule's condition in words. */
export function describe(
  rule: Pick<Rule, 'kind' | 'threshold' | 'consecutive' | 'min_agents' | 'error_contains'>,
): string {
  const base = describeKind(rule);
  return rule.min_agents
    ? `${base}, seen by at least ${rule.min_agents} location${rule.min_agents === 1 ? '' : 's'}`
    : base;
}
function describeKind(
  rule: Pick<Rule, 'kind' | 'threshold' | 'consecutive' | 'error_contains'>,
): string {
  const n = rule.consecutive;
  const runs = n > 1 ? ` for ${n} runs in a row` : '';
  switch (rule.kind) {
    case 'consecutive_failures':
      return `${n > 1 ? `failed ${n} times in a row` : 'failed'}${rule.error_contains ? ` with “${rule.error_contains}”` : ''}`;
    case 'duration_over_ms':
      return `took over ${rule.threshold} ms${runs}`;
    case 'dest_loss_over_pct':
      return `destination loss over ${rule.threshold}%${runs}`;
    case 'duration_anomaly':
      return `slower than usual${runs}`;
    case 'no_data':
      return 'no agent is reporting';
    default: {
      const m = METRIC_RULES[rule.kind];
      return `${m.what} ${'below' in m ? 'below' : 'over'} ${rule.threshold}${m.unit}${runs}`;
    }
  }
}

/** What a result measured for this rule, in words: what an alert's page and the list of firing alerts show next to the limit. */
export function readingOf(
  rule: Pick<Rule, 'kind'>,
  r: Latest | undefined,
  baseline?: Pick<Baseline, 'median'> | null,
): string {
  if (!r) return '';
  switch (rule.kind) {
    case 'consecutive_failures':
      return r.status === 'failed' ? (r.error ?? 'failed') : 'passed';
    case 'duration_over_ms':
    case 'duration_anomaly':
      return r.duration_ms !== null
        ? `${r.duration_ms} ms${baseline ? ` (normally about ${Math.round(baseline.median)} ms)` : ''}`
        : '';
    case 'dest_loss_over_pct':
      return r.dest_loss_pct !== null ? `${r.dest_loss_pct}% loss` : '';
    case 'no_data':
      return r.suite === SILENT_SUITE ? (r.error ?? 'no data') : 'reporting';
    default: {
      const m = METRIC_RULES[rule.kind];
      const v = r.data ? m.read(r.data) : null;
      return v === null ? '' : `${Math.round(v * 100) / 100}${m.unit}`;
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
