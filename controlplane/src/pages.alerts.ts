import type { User } from './auth';
import { can } from './permissions';
import {
  dot,
  html,
  icon,
  layout,
  raw,
  timeSince,
  timeUntil,
  when,
  type Json,
  type Raw,
} from './views';
import type {
  AlertChannelRow,
  AlertEventRow,
  AlertRuleRow,
  AlertStateRow,
  CheckRow,
} from './dbtypes';
import { formFoot, sectionTabs, head, typeLabel } from './pages.kit';
import { measureAlertsSection } from './measurealertpages';
import type { MeasureAlertView } from './measurealerts';
import type { Told } from './alertoutbox';
import { spanText } from './spantext';

/** An alert rule, with whether it is muted now, the names it points at and how it has behaved lately. */
export type AlertRuleView = AlertRuleRow & {
  muted: boolean;
  check_slug: string | null;
  check_name?: string | null;
  channel_name: string | null;
  tag: string | null;
  check_type: string | null;
  description: string | null;
  extra_channels: string[];
  firing_now: number;
  last_fired: Date | null;
};

/** A ticket in an outside ITSM tool linked to an alert. */
export interface TicketLink {
  id: string;
  ref: string;
  url: string | null;
}

/** The tickets of an alert as small links; the address, when there is one, opens in a new tab. */
export const ticketChips = (tickets: TicketLink[] | undefined) =>
  (tickets ?? []).map((t) =>
    t.url
      ? html`<a class="chip tkt" href="${t.url}" target="_blank" rel="noopener noreferrer" title="Open the ticket">${icon('ticket')} ${t.ref}</a>`
      : html`<span class="chip tkt">${icon('ticket')} ${t.ref}</span>`,
  );

/** An alert that is firing now: for which rule, check and agent, since when, what it read and how far it has got. */
export interface FiringRule {
  rule_id: string;
  check_id: string;
  agent_id: string;
  rule: string;
  check: string;
  check_name: string;
  agent: string;
  severity: string;
  since: Date;
  acked_by: string | null;
  acked_at: Date | null;
  ack_note: string | null;
  reading: string | null;
  last_notified: Date | null;
  escalated_at: Date | null;
  tickets?: TicketLink[];
  run_uid: string | null;
  threshold: string;
  kind: string;
}

// ---------------------------------------------------------------- what a rule says

const TEXT: Record<string, string> = {
  proxy_loss_over_pct: 'packet loss to the proxy over {t}%',
  proxy_latency_over_ms: 'latency to the proxy over {t} ms',
  proxy_jitter_over_ms: 'jitter to the proxy over {t} ms',
  jitter_over_ms: 'jitter over {t} ms',
  api_completion_below: 'fewer than {t}% of API steps passing',
  api_time_over_ms: 'an API transaction over {t} ms',
  ntp_offset_over_ms: 'a clock offset over {t} ms',
  path_mtu_below: 'a path MTU below {t} bytes',
  hop_count_over: 'a path of more than {t} hops',
  lcp_over_ms: 'Largest Contentful Paint over {t} ms',
  cls_over: 'a layout shift (CLS) over {t}',
  inp_over_ms: 'Interaction to Next Paint over {t} ms',
  perf_score_below: 'a performance score below {t}',
  a11y_issues_over: 'more than {t} serious accessibility problems',
  page_weight_over_kb: 'a page weight over {t} KB',
  js_weight_over_kb: 'JavaScript over {t} KB',
};

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** A limit in milliseconds as people say it: "800 ms", "24 s", "1.5 s". */
export const msText = (v: unknown): string => {
  const n = Number(v);
  return n >= 1000 ? `${Number((n / 1000).toFixed(n % 1000 ? 1 : 0))} s` : `${n} ms`;
};

/** The condition of a rule in a sentence: "fails 2 times in a row", "takes over 800 ms for 3 runs". */
export function ruleCondition(
  r: Pick<AlertRuleRow, 'kind' | 'consecutive' | 'threshold' | 'min_agents'>,
): string {
  const runs = plural(r.consecutive, 'run');
  const body =
    r.kind === 'consecutive_failures'
      ? `fails ${plural(r.consecutive, 'time')} in a row`
      : r.kind === 'duration_over_ms'
        ? `takes over ${msText(r.threshold)} for ${runs}`
        : r.kind === 'no_data'
          ? 'has no agent reporting for it'
          : r.kind === 'duration_anomaly'
            ? `is slower than usual (sensitivity ${Number(r.threshold)}) for ${runs}`
            : r.kind === 'dest_loss_over_pct'
              ? `loses over ${r.threshold}% of packets to the destination for ${runs}`
              : `has ${TEXT[r.kind]?.replace('{t} ms', msText(r.threshold)).replace('{t}', String(r.threshold)) ?? r.kind} for ${runs}`;
  return (r.min_agents ? `seen by at least ${plural(r.min_agents, 'location')}: ` : '') + body;
}

/** What a rule applies to, in words. */
export const ruleScope = (
  r: Pick<AlertRuleView, 'check_slug' | 'tag' | 'check_type'> & { check_name?: string | null },
) =>
  r.check_slug
    ? (r.check_name ?? r.check_slug)
    : r.tag
      ? `Checks tagged “${r.tag}”`
      : r.check_type
        ? `Every ${r.check_type} check`
        : 'Any check';

/** A reading for a table or tile: a failed run is just "Failed" with the error beneath, a measurement is the number. */
const readingParts = (kind: string, reading: string | null): { main: string; sub: string } =>
  !reading
    ? { main: '', sub: '' }
    : kind === 'consecutive_failures'
      ? { main: 'Failed', sub: reading.length > 120 ? `${reading.slice(0, 117)}…` : reading }
      : { main: reading, sub: '' };

const SEV: Record<string, string> = { critical: 'bad', error: 'bad', warning: 'warn', info: '' };
const sevChip = (s: string) => html`<span class="chip ${SEV[s] ?? ''}">${s}</span>`;

// ---------------------------------------------------------------- the list

export function alertsPage(
  u: User,
  d: {
    channels: AlertChannelRow[];
    rules: AlertRuleView[];
    events: AlertEventRow[];
    firing: FiringRule[];
    checks: Pick<CheckRow, 'id' | 'name'>[];
    measures?: MeasureAlertView[];
    flash?: string;
  },
) {
  const measures = d.measures ?? [];
  const measureFiring = measures.filter((m) => m.enabled && m.firing?.length).length;
  const canAck = can(u, 'alerts.ack');
  const canEdit = can(u, 'alerts.edit');
  const firingRows = d.firing.map((f) => {
    const url = `/alerts/state/${f.rule_id}/${f.check_id}/${f.agent_id}`;
    const stage = f.acked_at
      ? html`<span class="chip ok" title="${when(f.acked_at)}">acknowledged by ${f.acked_by}</span>${f.ack_note ? html`<div class="mut small">“${f.ack_note}”</div>` : ''}`
      : f.escalated_at
        ? html`<span class="chip bad">escalated</span>`
        : f.last_notified
          ? html`<span class="mut">notified ${timeSince(f.last_notified)} ago</span>`
          : html`<span class="mut">no one notified</span>`;
    return html`<tr>
      <td style="padding-left:18px">${sevChip(f.severity)}</td>
      <td><a href="${url}"><b>${f.rule}</b></a><div class="mut small"><a href="/checks/${f.check_id}">${f.check_name || f.check}</a> · ${f.agent}</div></td>
      <td>${(() => {
        const rp = readingParts(f.kind, f.reading);
        return html`${rp.main ? html`<b>${rp.main}</b>` : html`<span class="mut">–</span>`}<div class="mut small">${rp.sub || ruleLimit(f)}</div>`;
      })()}</td>
      <td>${timeSince(f.since)}<div class="mut small">${when(f.since)}</div></td>
      <td>${stage}${f.tickets?.length ? html`<div class="tkts">${ticketChips(f.tickets)}</div>` : ''}</td>
      <td class="acts"><a class="btn sm" href="${url}">Details</a>${
        canAck && !f.acked_at
          ? html`<form class="inline ackf" method="post" action="/alerts/ack" autocomplete="off"><input type="hidden" name="rule_id" value="${f.rule_id}"><input type="hidden" name="check_id" value="${f.check_id}"><input type="hidden" name="agent_id" value="${f.agent_id}"><input type="text" name="note" maxlength="500" placeholder="Note (optional)" aria-label="Note for ${f.rule}"><button class="sm">Acknowledge</button></form>`
          : ''
      }</td></tr>`;
  });

  const ruleRows = d.rules.map(
    (
      r,
    ) => html`<tr class="rulerow" data-text="${`${r.name} ${ruleScope(r)} ${r.kind}`.toLowerCase()}">
      ${canEdit ? html`<td><input type="checkbox" name="ids" value="${r.id}" form="bulk" aria-label="Select ${r.name}"></td>` : ''}
      <td>${dot(r.enabled ? (r.firing_now ? 'bad' : 'ok') : 'off')}</td>
      <td><a href="/alerts/rules/${r.id}"><b>${r.name}</b></a>${r.enabled ? '' : html` <span class="badge muted">Off</span>`}${r.muted ? html` <span class="badge warn" title="until ${when(r.muted_until)}">muted</span>` : ''}${r.severity !== 'critical' ? html` ${sevChip(r.severity)}` : ''}
        <div class="cond">${ruleScope(r)} ${ruleCondition(r)}${r.error_contains ? ` (error contains “${r.error_contains}”)` : ''}</div>
        ${r.description ? html`<div class="mut small">${r.description}</div>` : ''}</td>
      <td class="small">${channelsOf(r)}<div class="mut">${[r.renotify_minutes ? `remind every ${r.renotify_minutes} min` : '', r.escalate_after_minutes ? `escalate after ${r.escalate_after_minutes} min` : ''].filter(Boolean).join(' · ')}</div></td>
      <td class="small">${r.firing_now ? html`<span class="chip bad">${r.firing_now} firing</span>` : r.last_fired ? html`<span class="mut">last fired ${when(r.last_fired)}</span>` : html`<span class="mut">never fired</span>`}</td>
      <td class="acts">${
        canEdit
          ? html`<a class="btn sm" href="/alerts/rules/${r.id}">Edit</a><form class="inline" method="post" action="/alerts/rules/${r.id}/duplicate"><button class="sm">Duplicate</button></form><form class="inline" method="post" action="/alerts/rules/${r.id}/delete"><button class="sm dng" data-confirm-title="Delete this rule?" data-confirm-ok="Delete rule" data-confirm="${`“${r.name}” stops watching and its open alerts close.`}" aria-label="${`Delete ${r.name}`}">Delete</button></form>`
          : ''
      }</td></tr>`,
  );

  const channelCard = html`<div><h2 style="margin-top:0">Where alerts go</h2><div class="card">${
    d.channels.length
      ? d.channels.map(
          (c) =>
            html`<div class="rule" data-key="${c.id}"><div class="grow"><b>${c.name}</b> <span class="chip">${c.kind}</span>${c.enabled ? '' : html` <span class="badge muted">Off</span>`}<div class="cond mono">${channelTarget(c)}</div></div>
      ${
        canEdit
          ? html`<div class="acts"><a class="btn sm" href="/alerts/channels/${c.id}">Edit</a><form class="inline" method="post" action="/alerts/channels/${c.id}/test"><button class="sm">Send test</button></form>
        <form class="inline" method="post" action="/alerts/channels/${c.id}/delete"><button class="sm dng">Delete</button></form></div>`
          : ''
      }</div>`,
        )
      : html`<div class="empty"><b>No channels yet</b>Add an email address, a Slack URL or a webhook to receive alerts.</div>`
  }
    ${canEdit ? html`<div class="chadd"><a class="btn pri" href="/alerts/channels/new">Add a channel</a> <span class="mut">Slack, Teams, email, text message, webhook, PagerDuty, Opsgenie</span></div>` : ''}</div></div>`;

  return layout(
    'Alerts',
    u,
    '/alerts',
    html`
    ${head('Alerts', 'Rules watch every run. When one trips you get a message once, and another when it recovers.', canEdit ? html`<a class="btn pri" href="/alerts/rules/new">New rule</a>` : '')}
    ${sectionTabs(u, '/alerts')}
    ${d.flash ? html`<div class="note">${d.flash}</div>` : ''}
    ${
      d.firing.length
        ? html`<div class="banner bad">${dot('bad')}<b>${d.firing.length} firing now</b><span class="mut"> · ${d.firing.filter((f) => f.acked_at).length} acknowledged</span></div>
      <div class="card flush tscroll"><table class="firing"><thead><tr><th style="padding-left:18px">Severity</th><th>Alert</th><th>Reading</th><th>Firing for</th><th>Status</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${firingRows}</tbody></table></div>`
        : measureFiring
          ? ''
          : html`<div class="banner ok">${dot('ok')}<b>Nothing is firing</b></div>`
    }
    ${
      measureFiring
        ? html`<div class="banner bad">${dot('bad')}<b>${measureFiring} alert${measureFiring === 1 ? '' : 's'} on a measure or a network firing</b> <a href="#measure-alerts">See which</a></div>`
        : ''
    }
    <div class="two"><div>
      <h2 style="margin-top:0">Rules <span class="mut">${d.rules.length}</span></h2>
      ${
        d.rules.length
          ? html`<div class="card flush">
        <div class="rulebar"><input type="search" data-filter="tr.rulerow" autocomplete="off" placeholder="Filter rules" aria-label="Filter rules">
        ${
          canEdit
            ? html`<form id="bulk" method="post" action="/alerts/rules/bulk" class="inline" autocomplete="off" data-bulk="rule|rules" data-gone="They stop watching and their open alerts close."><select name="action" data-bulkdo aria-label="For the selected rules"><option value="">For the selected…</option><option value="enable">Turn on</option><option value="disable">Turn off</option><option value="mute60">Mute for 1 hour</option><option value="mute1440">Mute for 1 day</option><option value="unmute">Unmute</option><option value="delete">Delete</option></select><button class="sm">Apply</button></form>`
            : ''
        }</div>
        <div class="tscroll"><table class="rules"><thead><tr>${canEdit ? html`<th><input type="checkbox" data-bulkall="bulk" autocomplete="off" aria-label="Select all rules"></th>` : ''}<th></th><th>Rule</th><th>Tells</th><th>Lately</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${ruleRows}</tbody></table></div></div>`
          : html`<div class="card"><div class="empty"><b>No rules yet</b>Add a rule to be told when a check fails or slows down.${canEdit ? html` <a href="/alerts/rules/new">Start from a template</a>.` : ''}</div></div>`
      }

      ${measureAlertsSection(u, measures)}

      <h2>Recent events</h2><div class="card">${
        d.events.length
          ? html`<ul class="tl">${d.events.map((e) => eventItem(e))}</ul>`
          : html`<div class="empty"><b>No events yet</b>Events appear when a rule fires or recovers.</div>`
      }</div></div>
    ${channelCard}</div>`,
  );
}

const channelTarget = (c: AlertChannelRow) =>
  html`${
    c.kind === 'email'
      ? String(c.url)
      : c.kind === 'pagerduty' || c.kind === 'opsgenie'
        ? /^\{\{/.test(String(c.url))
          ? String(c.url)
          : '••••••••'
        : String(c.url).replace(/(https?:\/\/[^/]+\/).*/, '$1…')
  }${c.kind === 'sms' && (c.settings as Json | null)?.to ? html` <span class="mut">→ ${(c.settings as Json).to}</span>` : ''}${c.sign_secret ? html` <span class="mut">signed with ${c.sign_secret}</span>` : ''}`;

const channelsOf = (r: AlertRuleView) => {
  const names = [r.channel_name, ...r.extra_channels].filter(Boolean) as string[];
  return names.length ? `notify ${names.join(', ')}` : 'record events only';
};

/** What a rule's limit looks like next to a reading: "limit 800 ms", "must pass 2 runs in a row". */
function ruleLimit(f: Pick<FiringRule, 'kind' | 'threshold'>): string {
  if (f.kind === 'consecutive_failures') return 'a failed run';
  if (f.kind === 'duration_anomaly') return 'slower than usual';
  if (f.kind === 'no_data') return 'any result at all';
  const t = Number(f.threshold);
  const below = f.kind === 'api_completion_below' || f.kind === 'path_mtu_below';
  if (/_ms$/.test(f.kind)) return `${below ? 'below' : 'limit'} ${msText(t)}`;
  const unit = /_pct|completion/.test(f.kind) ? '%' : '';
  return `${below ? 'below' : 'limit'} ${t}${unit}`;
}
export { ruleLimit };

// ---------------------------------------------------------------- one alert

/** What the alerts say about one check, for its Alerts tab. */
export interface CheckAlerts {
  rules: (Pick<AlertRuleRow, 'kind' | 'consecutive' | 'threshold' | 'min_agents'> & {
    id: string;
    name: string;
    severity: string;
    enabled: boolean;
    muted: boolean;
    error_contains: string | null;
    check_id: string | null;
    tag: string | null;
    check_type: string | null;
    channels: string | null;
  })[];
  firing: {
    rule_id: string;
    check_id: string;
    agent_id: string;
    rule: string;
    severity: string;
    kind: string;
    threshold: string;
    since: Date;
    reading: string | null;
    acked_by: string | null;
    acked_at: Date | null;
    ack_note: string | null;
    agent: string;
    tickets: TicketLink[];
  }[];
  events: AlertEventRow[];
}

/** The Alerts tab of a check: what is firing on it, which rules watch it, and what happened lately. */
export function checkAlertsPanel(u: User, checkId: string, a: CheckAlerts) {
  const canEdit = can(u, 'alerts.edit');
  return html`
    <section class="csec"><h2>Firing now</h2>
    ${
      a.firing.length
        ? html`<div class="card flush"><table><thead><tr><th style="padding-left:18px">Alert</th><th>Reading</th><th>For</th><th>State</th></tr></thead><tbody>${a.firing.map(
            (f) => {
              const rp = readingParts(f.kind, f.reading);
              return html`<tr><td style="padding-left:18px">${sevChip(f.severity)} <a href="/alerts/state/${f.rule_id}/${f.check_id}/${f.agent_id}"><b>${f.rule}</b></a><div class="mut small">${f.agent}</div></td>
          <td>${rp.main ? html`<b>${rp.main}</b>` : '–'}<div class="mut small">${rp.sub || ruleLimit(f)}</div></td>
          <td>${timeSince(f.since)}<div class="mut small">${when(f.since)}</div></td>
          <td>${f.acked_at ? html`<span class="chip ok" title="${when(f.acked_at)}">acknowledged by ${f.acked_by}</span>${f.ack_note ? html`<div class="mut small">“${f.ack_note}”</div>` : ''}` : html`<span class="chip bad">firing</span>`}${f.tickets.length ? html`<div class="tkts">${ticketChips(f.tickets)}</div>` : ''}</td></tr>`;
            },
          )}</tbody></table></div>`
        : html`<div class="card"><div class="empty"><b>Nothing is firing</b>No alert is open on this check.</div></div>`
    }</section>
    <section class="csec"><h2>Rules that watch this check</h2>
    ${
      a.rules.length
        ? html`<div class="card flush"><table><thead><tr><th style="padding-left:18px">Rule</th><th>Fires when</th><th>Tells</th></tr></thead><tbody>${a.rules.map(
            (r) =>
              html`<tr><td style="padding-left:18px">${dot(r.enabled ? 'ok' : 'off')} <a href="/alerts/rules/${r.id}"><b>${r.name}</b></a>${r.enabled ? '' : html` <span class="badge muted">Off</span>`}${r.muted ? html` <span class="badge warn">muted</span>` : ''}${r.severity !== 'critical' ? html` ${sevChip(r.severity)}` : ''}<div class="mut small">${r.check_id ? 'This check only' : ruleScope({ check_slug: null, tag: r.tag, check_type: r.check_type } as never)}</div></td>
          <td class="small">the check ${ruleCondition(r)}${r.error_contains ? html`, and the error contains “${r.error_contains}”` : ''}</td><td class="small">${r.channels ?? html`<span class="mut">records events only</span>`}</td></tr>`,
          )}</tbody></table></div>`
        : html`<div class="card"><div class="empty"><b>No rule watches this check</b>It will never alert anyone. Add a rule to be told when it fails or slows down.</div></div>`
    }
    ${canEdit ? html`<p style="margin-top:10px"><a class="btn" href="/alerts/rules/new?check=${checkId}">Add a rule for this check</a></p>` : ''}</section>
    <section class="csec"><h2>Recent alert events</h2><div class="card">${
      a.events.length
        ? html`<ul class="tl">${a.events.map((e) => eventItem(e))}</ul>`
        : html`<div class="empty"><b>No events</b>No alert has fired on this check.</div>`
    }</div></section>`;
}

export interface AlertDetail {
  firing: boolean;
  rule: AlertRuleView;
  check: { id: string; name: string; slug: string; type: string };
  /** Whose results it is about. Without a name it is about the check as a whole: a rule that wants several locations, or a heartbeat. */
  agent: { id: string; name: string; site: string | null };
  state: AlertStateRow;
  escalateChannel: string | null;
  tickets: (TicketLink & { created_by?: string; created_at?: Date })[];
  why: string;
  changes: string;
  runs: {
    uid: string;
    ts: Date;
    status: string;
    duration_ms: number | null;
    error: string | null;
    reading: string;
    agent: string;
  }[];
  events: AlertEventRow[];
  flash?: string;
}

/** What became of telling people about an event: which channels have it, which could not be reached, and what is still to come. */
function outcome(e: AlertEventRow): Raw | string {
  if (e.state === 'ack') return 'acknowledged';
  if (e.state === 'ticket') return 'ticket linked';
  if (e.delivery_error === 'muted')
    return e.tell_at ? html`muted; sent at ${when(e.tell_at)} if it is still firing` : 'muted';
  if (e.tell_at) return 'about to be sent';
  const told = ((e.detail as Json | null)?.told ?? []) as Told[];
  if (!told.length) {
    // nobody was to be told, or it was recorded before channels were
    if (e.delivered === null) return 'no channel';
    return e.delivered ? 'delivered' : `delivery failed: ${e.delivery_error}`;
  }
  const names = (some: Told[]) => some.map((t) => t.name).join(', ');
  const [done, waiting] = [
    told.filter((t) => t.delivered),
    told.filter((t) => t.delivered === null),
  ];
  return [
    done.length ? `delivered to ${names(done)}` : '',
    waiting.length ? `on its way to ${names(waiting)}` : '',
    ...told
      .filter((t) => t.delivered === false)
      .map((t) => `${t.name}: delivery failed, ${t.error}${t.again ? '; trying again' : ''}`),
  ]
    .filter(Boolean)
    .join(' · ');
}

function eventItem(e: AlertEventRow, linked = true) {
  const link =
    linked && e.rule_id && e.check_id && e.agent_id
      ? `/alerts/state/${e.rule_id}/${e.check_id}/${e.agent_id}`
      : null;
  return html`<li>${dot(e.delivered === false ? 'bad' : /RESOLVED/i.test(String(e.message)) ? 'ok' : e.state === 'ack' || e.state === 'ticket' ? 'off' : 'warn')}<div>${link ? html`<a href="${link}">${e.message}</a>` : e.message}
    <small>${when(e.ts)} · ${outcome(e)}</small></div></li>`;
}

/** Where this alert is being worked in an outside ITSM tool: the linked tickets, and a field to add one while it is firing. */
function ticketCard(u: User, d: AlertDetail, key: string) {
  const canLink = can(u, 'alerts.ack') && d.firing;
  if (!d.tickets.length && !canLink) return '';
  const [ruleId, checkId, agentId] = key.split('/');
  const back = `/alerts/state/${key}`;
  return html`<div class="card"><h2 style="margin-top:0">ITSM ticket</h2>
    ${
      d.tickets.length
        ? html`<ul class="tl tix">${d.tickets.map(
            (t) =>
              html`<li>${icon('ticket')}<div>${
                t.url
                  ? html`<a href="${t.url}" target="_blank" rel="noopener noreferrer"><b>${t.ref}</b></a>`
                  : html`<b>${t.ref}</b>`
              }<small>linked by ${t.created_by}${t.created_at ? html` · ${when(t.created_at)}` : ''}</small></div>${
                canLink
                  ? html`<form method="post" action="/alerts/tickets/${t.id}/delete" class="inline"><input type="hidden" name="back" value="${back}"><button class="sm" aria-label="Unlink ${t.ref}">Unlink</button></form>`
                  : ''
              }</li>`,
          )}</ul>`
        : html`<p class="mut" style="margin-top:0">No ticket is linked to this alert yet.</p>`
    }
    ${
      canLink
        ? html`<form method="post" action="/alerts/tickets" class="ackbig"><input type="hidden" name="rule_id" value="${ruleId}"><input type="hidden" name="check_id" value="${checkId}"><input type="hidden" name="agent_id" value="${agentId}">
      <input type="text" name="ticket" maxlength="500" required placeholder="ITSM ticket number or its address" aria-label="ITSM ticket number or address"><button class="pri">Link ticket</button></form>
      <p class="mut small" style="margin-bottom:0">The ticket shows beside the alert here, in the alert list and on its check. Give its address to make it a link. Your ITSM tool can also link it for you through the API.</p>`
        : ''
    }</div>`;
}

export function alertDetailPage(u: User, d: AlertDetail) {
  const canAck = can(u, 'alerts.ack');
  const s = d.state;
  const since = new Date(s.since).getTime();
  const r = d.rule;
  const key = `${r.id}/${d.check.id}/${d.agent.id}`;
  const stage = !d.firing
    ? html`<span class="chip ok">resolved</span>`
    : s.acked_at
      ? html`<span class="chip ok">acknowledged</span>`
      : html`<span class="chip bad">firing</span>`;
  // when people hear of it again if nobody takes it on, by the clock (see alertremind.ts)
  const waiting = d.firing && !s.acked_at && r.enabled;
  const time = (t: Date | null) => (t ? new Date(t).getTime() : 0);
  const due = (from: number, minutes: number) =>
    timeUntil(new Date(Math.max(from + minutes * 60_000, r.muted ? time(r.muted_until) : 0)));
  const reminder =
    waiting && r.renotify_minutes && (r.channel_name || r.extra_channels.length)
      ? due(
          Math.max(time(s.told_at), time(s.last_notified), time(s.reminded_at)) || since,
          r.renotify_minutes,
        )
      : '';
  const escalation =
    waiting && !s.escalated_at && r.escalate_after_minutes && d.escalateChannel
      ? due(Math.max(since, time(s.told_at)), r.escalate_after_minutes)
      : '';
  // how long it went on, once it is over: its last event knows when it began
  const end = d.events.find((e) => e.state === 'ok');
  const began = (end?.detail as Json | null)?.since;
  const at = d.agent.name
    ? ` from ${d.agent.name}${d.agent.site ? ` (${d.agent.site})` : ''}`
    : r.min_agents
      ? ' from several locations'
      : '';
  const places = !d.agent.name && d.check.type !== 'heartbeat';
  const channels = channelsOf(r);
  const kpi = (label: string, val: Raw | string, sub: Raw | string = '') =>
    html`<div class="kpi"><span class="v">${val}</span><span class="l">${label}${sub ? html`<br>${sub}` : ''}</span></div>`;
  return layout(
    r.name,
    u,
    '/alerts',
    html`
    ${head(r.name, html`${stage} ${sevChip(r.severity)} <a href="/checks/${d.check.id}">${d.check.name}</a>${at}`, html`${d.firing ? html`<button type="button" class="btn" data-ask="${`Explain the alert "${r.name}" on the check "${d.check.name}": what started it, and what the recent results show.`}">Explain with Argus</button> ` : ''}<a class="btn" href="/alerts/rules/${r.id}">Edit the rule</a>`)}
    ${d.flash ? html`<div class="note">${d.flash}</div>` : ''}
    <div class="card"><p style="margin:0">This alert ${d.firing ? 'fires' : 'fired'} when the check ${ruleCondition(r)}${r.error_contains ? html`, and the error contains “${r.error_contains}”` : ''}.</p>
      ${r.description ? html`<p class="mut" style="margin:6px 0 0">${r.description}</p>` : ''}</div>
    <div class="grid">
      ${
        d.firing
          ? kpi('Firing for', timeSince(s.since), html`since ${when(s.since)}`)
          : kpi(
              'Lasted',
              end && began ? spanText(time(end.ts) - time(began as Date)) : '–',
              html`until ${when(s.since)}`,
            )
      }
      ${(() => {
        const rp = readingParts(r.kind, s.reading);
        return kpi(
          'Reading',
          rp.main || '–',
          rp.sub || ruleLimit({ kind: r.kind, threshold: r.threshold }),
        );
      })()}
      ${kpi('Tells', channels.replace(/^notify /, '') || '–', r.muted ? html`muted until ${when(r.muted_until)}` : s.last_notified ? html`last told ${timeSince(s.last_notified)} ago` : d.firing ? 'not told yet' : '')}
      ${reminder && kpi('Next reminder', reminder, `every ${r.renotify_minutes} min until acknowledged`)}
      ${escalation && kpi('Escalates', escalation, `to ${d.escalateChannel} unless acknowledged`)}
      ${s.escalated_at ? kpi('Escalated', html`${timeSince(s.escalated_at)} ago`, `to ${d.escalateChannel}`) : ''}
    </div>
    ${
      d.firing && canAck
        ? html`<div class="card"><h2 style="margin-top:0">${s.acked_at ? 'Acknowledged' : 'Acknowledge'}</h2>${
            s.acked_at
              ? html`<p>${s.acked_by} acknowledged this ${when(s.acked_at)}${s.ack_note ? html`: “${s.ack_note}”` : ''}. Reminders and escalation have stopped for it. It still resolves by itself when the check recovers.</p>`
              : html`<form method="post" action="/alerts/ack" class="ackbig"><input type="hidden" name="rule_id" value="${r.id}"><input type="hidden" name="check_id" value="${d.check.id}"><input type="hidden" name="agent_id" value="${d.agent.id}"><input type="hidden" name="back" value="detail">
        <input type="text" name="note" maxlength="500" placeholder="What are you doing about it? (shown to everyone, optional)" aria-label="Acknowledgement note"><button class="pri">Acknowledge</button></form>
        <p class="mut small" style="margin-bottom:0">Acknowledging tells your team someone is on it and stops reminders${r.escalate_after_minutes ? ' and escalation' : ''}.</p>`
          }
        ${
          can(u, 'alerts.ack')
            ? html`<form class="inline" method="post" action="/alerts/rules/${r.id}/mute" style="margin-top:8px"><input type="hidden" name="back" value="${key}">${r.muted ? html`<input type="hidden" name="minutes" value="0"><button class="sm">Unmute this rule</button>` : html`<select name="minutes" aria-label="Mute this rule for" onchange="this.form.submit()"><option value="">Mute this rule…</option><option value="60">1 hour</option><option value="480">8 hours</option><option value="1440">1 day</option><option value="10080">7 days</option></select>`}</form>`
            : ''
        }</div>`
        : ''
    }
    ${ticketCard(u, d, key)}
    ${d.why ? html`<div class="card"><h2 style="margin-top:0">What we think is going on</h2><p style="margin:0">${d.why}</p></div>` : ''}
    ${d.changes ? html`<div class="card"><h2 style="margin-top:0">What changed just before</h2><p style="margin:0">${d.changes}</p></div>` : ''}
    <h2>Latest runs${d.agent.name ? ` from ${d.agent.name}` : ''}</h2>
    <div class="card flush"><table><thead><tr><th style="padding-left:18px">Run</th>${places ? html`<th>Location</th>` : ''}<th>Result</th><th>Reading</th><th>Time</th><th>Error</th></tr></thead><tbody>${
      d.runs.length
        ? d.runs.map(
            (x) =>
              html`<tr><td style="padding-left:18px"><a href="/runs/${x.uid}">${when(x.ts)}</a>${x.uid === s.fired_run_uid ? html` <span class="chip">tripped it</span>` : ''}</td>${places ? html`<td>${x.agent || '–'}</td>` : ''}<td><span class="badge ${x.status === 'passed' ? 'ok' : x.status === 'failed' ? 'bad' : 'muted'}">${x.status.charAt(0).toUpperCase() + x.status.slice(1)}</span></td><td>${x.reading || '–'}</td><td>${x.duration_ms != null ? `${x.duration_ms} ms` : '–'}</td><td class="small">${x.error ?? ''}</td></tr>`,
          )
        : html`<tr><td colspan="${places ? 6 : 5}" class="mut" style="padding:14px 18px">No runs yet.</td></tr>`
    }</tbody></table></div>
    <h2>Timeline</h2><div class="card">${
      d.events.length
        ? html`<ul class="tl">${d.events.map((e) => eventItem(e, false))}</ul>`
        : html`<div class="empty"><b>No events</b>Nothing has been recorded for this alert.</div>`
    }</div>`,
  );
}

// ---------------------------------------------------------------- the editor

export interface RuleForm {
  id?: string;
  name: string;
  description: string;
  scope: 'all' | 'check' | 'tag' | 'type';
  check_id: string;
  tag: string;
  check_type: string;
  kind: string;
  threshold: string;
  consecutive: string;
  error_contains: string;
  min_agents: string;
  channel_ids: string[];
  severity: string;
  renotify_minutes: string;
  escalate_channel_id: string;
  escalate_after_minutes: string;
  message_template: string;
  enabled: boolean;
}

export const BLANK_RULE: RuleForm = {
  name: '',
  description: '',
  scope: 'all',
  check_id: '',
  tag: '',
  check_type: '',
  kind: 'consecutive_failures',
  threshold: '0',
  consecutive: '2',
  error_contains: '',
  min_agents: '',
  channel_ids: [],
  severity: 'critical',
  renotify_minutes: '',
  escalate_channel_id: '',
  escalate_after_minutes: '',
  message_template: '',
  enabled: true,
};

/** Ready-made rules: pick one and the form is filled in, change what you want, save. */
export const RULE_TEMPLATES: {
  id: string;
  title: string;
  text: string;
  form: Partial<RuleForm>;
}[] = [
  {
    id: 'down',
    title: 'It is down',
    text: 'The check fails twice in a row. The one rule everybody needs.',
    form: {
      name: 'Down',
      kind: 'consecutive_failures',
      consecutive: '2',
      severity: 'critical',
      renotify_minutes: '30',
    },
  },
  {
    id: 'outage',
    title: 'Down from several places',
    text: 'At least two locations see it fail, so it is the service, not one agent’s network.',
    form: {
      name: 'Down from several locations',
      kind: 'consecutive_failures',
      consecutive: '2',
      min_agents: '2',
      severity: 'critical',
      renotify_minutes: '30',
    },
  },
  {
    id: 'slow',
    title: 'Slower than usual',
    text: 'Compared with what is normal for this check at this time of the week, so you do not have to pick a number.',
    form: {
      name: 'Slower than usual',
      kind: 'duration_anomaly',
      threshold: '4',
      consecutive: '3',
      severity: 'warning',
    },
  },
  {
    id: 'loss',
    title: 'Packet loss',
    text: 'Over 2% of packets lost on the way to the destination for three runs.',
    form: {
      name: 'Packet loss',
      kind: 'dest_loss_over_pct',
      threshold: '2',
      consecutive: '3',
      severity: 'warning',
    },
  },
  {
    id: 'vitals',
    title: 'Page feels slow',
    text: 'Largest Contentful Paint over 2.5 s, the point where Google calls a page slow.',
    form: {
      name: 'Slow page (LCP)',
      kind: 'lcp_over_ms',
      threshold: '2500',
      consecutive: '3',
      severity: 'warning',
      check_type: 'browser',
      scope: 'type',
    },
  },
  {
    id: 'a11y',
    title: 'New accessibility problem',
    text: 'A serious or critical accessibility problem appears on a page a browser check visits.',
    form: {
      name: 'Accessibility problem',
      kind: 'a11y_issues_over',
      threshold: '0',
      consecutive: '2',
      severity: 'warning',
      check_type: 'browser',
      scope: 'type',
    },
  },
  {
    id: 'api',
    title: 'API flow incomplete',
    text: 'Fewer than every step of an API flow passed.',
    form: {
      name: 'API flow incomplete',
      kind: 'api_completion_below',
      threshold: '100',
      consecutive: '2',
      severity: 'error',
      check_type: 'api',
      scope: 'type',
    },
  },
];

export const CONDITIONS: {
  group: string;
  items: { kind: string; label: string; hint?: string }[];
}[] = [
  {
    group: 'Basics',
    items: [
      { kind: 'consecutive_failures', label: 'Check fails', hint: 'No number needed' },
      { kind: 'duration_over_ms', label: 'Takes longer than (ms)' },
      {
        kind: 'duration_anomaly',
        label: 'Slower than usual (baseline)',
        hint: 'Sensitivity 2 (touchy) to 10 (only big jumps); 4 is a good start',
      },
      { kind: 'dest_loss_over_pct', label: 'Destination packet loss over (%)' },
      {
        kind: 'no_data',
        label: 'No data (no agent is reporting for it)',
        hint: 'No number needed. Nothing is running, which is not the same as the check failing',
      },
    ],
  },
  {
    group: 'Network details a run reports',
    items: [
      { kind: 'proxy_loss_over_pct', label: 'Packet loss to the proxy over (%)' },
      { kind: 'proxy_latency_over_ms', label: 'Latency to the proxy over (ms)' },
      { kind: 'proxy_jitter_over_ms', label: 'Jitter to the proxy over (ms)' },
      { kind: 'jitter_over_ms', label: 'Jitter over (ms; ping, voice)' },
      {
        kind: 'hop_count_over',
        label: 'Hops to the destination over',
        hint: 'A longer path than usual means a detour',
      },
      {
        kind: 'path_mtu_below',
        label: 'Path MTU below (bytes)',
        hint: '1500 is normal; traceroute with Measure the path MTU',
      },
      { kind: 'ntp_offset_over_ms', label: 'Clock offset over (ms; NTP)' },
    ],
  },
  {
    group: 'API flow',
    items: [
      {
        kind: 'api_completion_below',
        label: 'Steps passed below (%)',
        hint: '100 means every step',
      },
      { kind: 'api_time_over_ms', label: 'Transaction time over (ms)', hint: 'The whole flow' },
    ],
  },
  {
    group: 'Web vitals (browser checks)',
    items: [
      {
        kind: 'lcp_over_ms',
        label: 'Largest Contentful Paint over (ms)',
        hint: 'Good is under 2500',
      },
      { kind: 'cls_over', label: 'Layout shift (CLS) over', hint: 'Good is under 0.1' },
      {
        kind: 'inp_over_ms',
        label: 'Interaction to Next Paint over (ms)',
        hint: 'Good is under 200',
      },
    ],
  },
  {
    group: 'Page quality (browser checks)',
    items: [
      {
        kind: 'perf_score_below',
        label: 'Performance score below (0 to 100)',
        hint: '90 and over is good, under 50 is poor',
      },
      {
        kind: 'a11y_issues_over',
        label: 'Serious accessibility problems over',
        hint: '0 alerts on the first one',
      },
      {
        kind: 'page_weight_over_kb',
        label: 'Page weight over (KB)',
        hint: 'Everything the pages downloaded',
      },
      { kind: 'js_weight_over_kb', label: 'JavaScript over (KB)' },
    ],
  },
];

export function ruleFormPage(
  u: User,
  d: {
    form: RuleForm;
    channels: Pick<AlertChannelRow, 'id' | 'name' | 'kind'>[];
    checks: Pick<CheckRow, 'id' | 'name'>[];
    tags: string[];
    types: string[];
    error?: string;
    preview?: string;
  },
) {
  const f = d.form;
  const editing = !!f.id;
  const sel = (a: string, b: string) => (a === b ? raw('selected') : '');
  const canEdit = can(u, 'alerts.edit');
  return layout(
    editing ? `Edit ${f.name}` : 'New alert rule',
    u,
    '/alerts',
    html`
    ${head(editing ? f.name || 'Edit rule' : 'New alert rule', 'Say what to watch, when it counts as a problem and who to tell.')}
    ${d.error ? html`<div class="err">${d.error}</div>` : ''}
    ${
      editing
        ? ''
        : html`<div class="card"><h2 style="margin-top:0">Start from a template</h2><div class="rtiles">${RULE_TEMPLATES.map(
            (t) =>
              html`<a class="rtile" href="/alerts/rules/new?template=${t.id}"><b>${t.title}</b><span class="mut small">${t.text}</span></a>`,
          )}</div>
          ${
            canEdit && d.channels.length
              ? html`<form method="post" action="/alerts/rules/starter" class="inl" style="margin-top:12px"><span><b>Or add the standard set</b> <span class="mut small">(down from several places, slower than usual, packet loss) for every check, telling</span></span> <select name="channel_id" aria-label="Channel for the standard set">${d.channels.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select> <button class="sm">Add the set</button></form>`
              : ''
          }</div>`
    }
    <form method="post" action="${editing ? `/alerts/rules/${f.id}` : '/alerts/rules'}" class="card ruleform" id="ruleform">
      <h2 style="margin-top:0">What it is</h2>
      <div class="row"><div><label>Name</label><input type="text" name="name" required maxlength="120" value="${f.name}" placeholder="Checkout failing"></div>
      <div><label>Note <small>(optional; shown on the alert, say what to do)</small></label><input type="text" name="description" maxlength="300" value="${f.description}" placeholder="Page the on-call; runbook at wiki/checkout"></div></div>
      <h2>What it watches</h2>
      <div class="row"><div><label>Applies to</label><select name="scope" id="rscope"><option value="all" ${sel(f.scope, 'all')}>Every check</option><option value="check" ${sel(f.scope, 'check')}>One check</option><option value="tag" ${sel(f.scope, 'tag')}>Checks with a tag</option><option value="type" ${sel(f.scope, 'type')}>One kind of check</option></select></div>
      <div data-scope="check"><label>Check</label><select name="check_id"><option value="">Choose a check</option>${d.checks.map((c) => html`<option value="${c.id}" ${sel(f.check_id, c.id)}>${c.name}</option>`)}</select></div>
      <div data-scope="tag"><label>Tag</label><input type="text" name="tag" list="rtags" maxlength="60" value="${f.tag}" placeholder="production"><datalist id="rtags">${d.tags.map((t) => html`<option value="${t}">`)}</datalist></div>
      <div data-scope="type"><label>Kind of check</label><select name="check_type"><option value="">Choose a kind</option>${d.types.map((t) => html`<option value="${t}" ${sel(f.check_type, t)}>${typeLabel(t)}</option>`)}</select></div></div>
      <div class="row"><div><label>It counts as a problem when</label><select name="kind" id="rkind">${CONDITIONS.map((g) => html`<optgroup label="${g.group}">${g.items.map((i) => html`<option value="${i.kind}" data-hint="${i.hint ?? ''}" ${sel(f.kind, i.kind)}>${i.label}</option>`)}</optgroup>`)}</select></div>
      <div id="rthr"><label>Limit <small id="rhint"></small></label><input type="number" name="threshold" step="any" value="${f.threshold}"></div>
      <div><label>For how many runs in a row</label><input type="number" name="consecutive" min="1" max="100" value="${f.consecutive}"></div></div>
      <div class="row"><div><label>Only when the error contains <small>(failure rules)</small></label><input type="text" name="error_contains" maxlength="200" value="${f.error_contains}" placeholder="timeout"></div>
      <div><label>Only when at least this many locations see it <small>(empty = each location on its own)</small></label><input type="number" name="min_agents" min="1" max="100" value="${f.min_agents}" placeholder="2"><div class="hint">Empty: every location is judged on its own, so one location failing alerts for that location only and only its part of the chart is shaded. A number: locations are counted together, and one alert covers the whole check once that many see the problem.</div></div></div>
      <h2>Who to tell</h2>
      ${
        d.channels.length
          ? html`<div class="chpick">${d.channels.map((c) => html`<label class="chk"><input type="checkbox" name="channels" value="${c.id}" ${f.channel_ids.includes(c.id) ? raw('checked') : ''}> ${c.name} <span class="chip">${c.kind}</span></label>`)}</div><p class="mut small">Pick as many as you like. With none, the rule only records events.</p>`
          : html`<p class="mut">No channels yet. <a href="/alerts/channels/new">Add one</a> to be told; until then the rule only records events.</p>`
      }
      <div class="row"><div><label>Severity <small>(PagerDuty, Opsgenie, and shown on the alert)</small></label><select name="severity">${['critical', 'error', 'warning', 'info'].map((s) => html`<option value="${s}" ${sel(f.severity, s)}>${s.charAt(0).toUpperCase() + s.slice(1)}</option>`)}</select></div>
      <div><label>Remind every <small>(minutes; empty = never; stops when acknowledged)</small></label><input type="number" name="renotify_minutes" min="5" max="10080" value="${f.renotify_minutes}" placeholder="30"></div></div>
      <div class="row"><div><label>Escalate to <small>(if still unacknowledged)</small></label><select name="escalate_channel_id"><option value="">Nobody</option>${d.channels.map((c) => html`<option value="${c.id}" ${sel(f.escalate_channel_id, c.id)}>${c.name}</option>`)}</select></div>
      <div><label>After <small>(minutes)</small></label><input type="number" name="escalate_after_minutes" min="5" max="10080" value="${f.escalate_after_minutes}" placeholder="30"></div></div>
      <details style="margin:8px 0" ${f.message_template ? raw('open') : ''}><summary class="mut" style="cursor:pointer">Write the message yourself</summary>
      <label>Message <small>(fields such as {{status}} {{rule}} {{check_name}} {{agent}} {{site}} {{error}} {{duration}} {{link}} {{why}}; filters like {{error|truncate:80}} and {{#if error}}…{{/if}}. Every field is listed in the channel editor.)</small></label><input type="text" name="message_template" maxlength="2000" value="${f.message_template}" placeholder="{{state}} {{check}} from {{agent}}: {{error}} {{link}}"></details>
      <p class="rulesays" id="rulesays" aria-live="polite"></p>
      ${formFoot({
        toggle: { name: 'enabled', on: f.enabled, label: 'On', hint: 'watches and alerts' },
        del: editing
          ? {
              action: `/alerts/rules/${f.id}/delete`,
              title: 'Delete this rule?',
              text: `Delete the rule “${f.name}”? Its open alerts close and it stops watching.`,
              ok: 'Delete rule',
            }
          : undefined,
        cancel: '/alerts',
        save: editing ? 'Save changes' : 'Add rule',
      })}
    </form>
    <script>(function(){var s=document.getElementById('rscope'),k=document.getElementById('rkind'),h=document.getElementById('rhint'),t=document.getElementById('rthr'),f=document.getElementById('ruleform');
    function sync(){document.querySelectorAll('[data-scope]').forEach(function(e){e.hidden=e.getAttribute('data-scope')!==s.value});
      var o=k.options[k.selectedIndex];h.textContent=o.getAttribute('data-hint')||'';t.hidden=k.value==='consecutive_failures';
      var n=f.elements.name.value||'This rule',l=o.textContent,th=f.elements.threshold.value,c=f.elements.consecutive.value;
      document.getElementById('rulesays').textContent=k.value==='consecutive_failures'?'Fires when a check fails '+c+' time'+(c==='1'?'':'s')+' in a row.':'Fires when '+(function(){var u=(/\\(([^)]*)\\)/.exec(l)||[])[1]||'',w=l.replace(/\\s*\\(.*$/,'');w=w.charAt(0).toLowerCase()+w.slice(1);if(!th)return w;var n=Number(th);return w+' '+(u==='ms'&&n>=1000?(Math.round(n/100)/10)+' s':th+(u?(u==='%'?'%':' '+u):''))})()+' for '+c+' run'+(c==='1'?'':'s')+' in a row.'}
    ['change','input'].forEach(function(e){f.addEventListener(e,sync)});sync()})();</script>`,
  );
}
