import type { EventDetail } from './alertevents';
import { describe, renderTemplate, type Rule } from './alertrules';
import { cut } from './bulk';
import { plainFailure } from './explain';
import type { AlertEvent } from './notify';
import { spanText } from './spantext';
import type { Fields } from './templating';
import { whyText, type Why } from './why';

/**
 * What people are told about an alert: the standard message, and every field a template can use (FIELDS in templating.ts). Nothing here
 * touches the database; alerttell.ts gathers what is known.
 */

/** An event of an alert, with what is known about it when people are told. */
export interface Story {
  state: 'firing' | 'escalated' | 'ok';
  /** When it happened. */
  ts: Date;
  detail: EventDetail;
  rule: Pick<
    Rule,
    'name' | 'kind' | 'threshold' | 'consecutive' | 'min_agents' | 'error_contains'
  > & {
    message_template: string | null;
    severity: string;
  };
  check: {
    name: string;
    slug: string;
    type: string;
    target: string | null;
    group_name: string | null;
    interval_seconds: number;
  };
  team: string;
  /** The agent whose result shows it, as it was called then. */
  agent: string;
  /** That result, unless it is gone by now. */
  run: {
    uid: string;
    ts: Date;
    status: string;
    error: string | null;
    duration_ms: number | null;
    data: Record<string, unknown> | null;
    site: string;
  } | null;
  /** The other agents that report the check, and how many of them are failing. */
  others: { n: number; failing: number } | null;
  why: Why;
  changes: string;
  /** What receivers match a "resolved" to its alert by. */
  dedup: string;
  /** The address of this server, when it has been set. */
  publicUrl: string;
  /** The page of the alert, below that address. */
  page: string;
}

const LABEL = { firing: 'FIRING', escalated: 'ESCALATED', ok: 'RESOLVED' } as const;
/** An alert that people hear of later than this after it started says when that was. */
const LATE_MS = 5 * 60_000;

const stripUserinfo = (u: string) => u.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1');
const sentences = (...s: (string | false | null | undefined)[]) => s.filter(Boolean).join(' ');
const locations = (n: number) => `${n} location${n === 1 ? '' : 's'}`;

function othersText({ n, failing }: { n: number; failing: number }): string {
  if (!n) return '';
  if (!failing)
    return n === 1 ? 'The other location is passing.' : `The other ${n} locations are passing.`;
  if (failing === n)
    return n === 1
      ? 'The other location is failing too.'
      : `The other ${n} locations are failing too.`;
  return `${failing} of the other ${n} locations ${failing === 1 ? 'is' : 'are'} failing too.`;
}

/** What the result measured, for a rule about a number. A failure has its own words, and silence has none. */
function measured({ rule, detail, run }: Story): string {
  if (rule.kind === 'consecutive_failures' || rule.kind === 'no_data' || !detail.reading) return '';
  if (!detail.usual || run?.duration_ms == null) return detail.reading;
  const when = detail.usual.basis === 'this hour of the week' ? ' at this hour of the week' : '';
  return `${run.duration_ms} ms; about ${detail.usual.ms} ms is normal${when}`;
}

/** What went wrong, in plain words, and what that usually points at. Empty for a result that passed, or that does not say. */
function whatText({ check, run }: Story): string {
  if (!run || run.status === 'passed' || !(run.error || run.data?.failure)) return '';
  const p = plainFailure(check.type, run.error, run.data);
  return sentences(p.headline, p.meaning[0]);
}

export function tellingOf(s: Story, now = Date.now()): AlertEvent {
  const { state, detail, rule, check, run } = s;
  const { quorum } = detail;
  const over = state === 'ok';
  const reminder = state === 'firing' && !!detail.reminder;
  const label = reminder ? 'STILL FIRING' : LABEL[state];
  const silence = rule.kind === 'no_data';
  const since = new Date(detail.since);
  const age = (over ? s.ts.getTime() : now) - since.getTime();
  const fresh = state === 'firing' && !reminder && age < LATE_MS;
  const lasted = fresh ? '' : spanText(age);

  // nobody reports, so nobody saw it: the note about that is kept under a hidden agent whose name means nothing to people
  const agent = silence && !over ? '' : s.agent;
  const what = over || silence ? '' : whatText(s);
  const others = over || quorum || silence || !s.others ? '' : othersText(s.others);
  const link = s.publicUrl && run ? `${s.publicUrl}/runs/${run.uid}` : '';
  const alertLink = s.publicUrl ? `${s.publicUrl}${s.page}` : '';
  const severity = state === 'escalated' ? 'critical' : rule.severity;

  const fields: Fields = {
    state: over ? 'ok' : 'firing',
    status: label,
    reminder: String(reminder),
    severity,
    rule: rule.name,
    condition: describe(rule),
    threshold: String(Number(rule.threshold)),
    check: check.slug,
    check_name: check.name,
    check_type: check.type,
    target: stripUserinfo(check.target ?? ''),
    group: check.group_name ?? '',
    agent,
    locations: quorum ? quorum.failing.join(', ') : agent,
    locations_failing: String(quorum ? quorum.failing.length : silence ? 0 : 1),
    locations_total: String(quorum ? quorum.total : silence ? 0 : 1),
    others,
    site: agent ? (run?.site ?? '') : '',
    team: s.team,
    error: run?.error ?? '',
    duration: run?.duration_ms != null ? `${run.duration_ms} ms` : '',
    duration_ms: run?.duration_ms != null ? String(run.duration_ms) : '',
    what,
    why: over ? '' : whyText(s.why),
    changes: over ? '' : s.changes,
    time: new Date(now).toISOString(),
    since: since.toISOString(),
    lasted,
    link,
    alert_link: alertLink,
    run_id: run?.uid ?? '',
    dedup: s.dedup,
    message: '',
  };

  const standard = (): string => {
    const head = `[${label}] ${rule.name}: ${check.name}`;
    const seen = quorum?.failing.length ?? 0;
    const total = quorum?.total ?? 0;
    const names = seen ? ` (${quorum!.failing.join(', ')})` : '';
    const reading = measured(s);
    if (over) {
      if (silence)
        return sentences(
          `${head} is being checked again${agent ? ` from ${agent}` : ''}.`,
          `It lasted ${lasted}.`,
          link,
        );
      const left = seen
        ? `only ${seen} of ${locations(total)} still ${seen === 1 ? 'sees' : 'see'} it${names}`
        : 'no location sees it any more';
      return sentences(
        quorum ? `${head}: ${left}.` : `${head}${where(s)}.`,
        `It lasted ${lasted}.`,
        reading && `Now ${reading}.`,
        link,
      );
    }
    const at = quorum ? (total ? ` from ${seen} of ${locations(total)}${names}` : '') : where(s);
    const condition = `${describe({ ...rule, min_agents: null })}${reading ? ` (now ${reading})` : ''}`;
    const old = run && now - run.ts.getTime() > Math.max(900, 3 * check.interval_seconds) * 1000;
    return sentences(
      silence
        ? sentences(`${head}.`, run?.error ?? 'No agent is reporting.')
        : state === 'escalated'
          ? `${head}${at}.`
          : `${head}${at}: ${condition}.`,
      state === 'escalated'
        ? `It has been firing for ${lasted} and nobody has acknowledged it.`
        : reminder
          ? `It has lasted ${lasted} so far.`
          : !fresh && `It started ${lasted} ago.`,
      !fresh && old && `The last result came ${spanText(now - run.ts.getTime())} ago.`,
      what,
      others,
      s.why.slower,
      s.changes && `${s.changes}.`,
      // once an alert has gone on for a while, what helps is the page where somebody can take it on
      state === 'escalated' || reminder ? alertLink : link,
    );
  };
  const template = state === 'escalated' ? '' : rule.message_template?.trim();
  const message = template
    ? cut(renderTemplate(template, { ...fields, state: label }), 2000)
    : cut(standard(), 4000);
  fields.message = message;
  return {
    state: over ? 'ok' : 'firing',
    rule: rule.name,
    check: check.slug,
    check_name: check.name,
    agent,
    message,
    run: link || undefined,
    dedup: s.dedup,
    severity,
    reminder,
    fields,
  };
}

/** " from paris", unless the check has no places to be run from: a heartbeat is a job that calls in. */
const where = (s: Story): string =>
  s.agent && s.check.type !== 'heartbeat' ? ` from ${s.agent}` : '';
