import type { CheckRow } from './dbtypes';
import { BROWSER_SETTINGS, settingsOf } from './browsersettings';
import { everyLabel } from './pages.checks';
import { msText } from './pages.alerts';
import { html, type Raw } from './views';

/** Names people read for the settings a check keeps, the same words the form uses. */
const LABELS: Record<string, string> = {
  method: 'Method',
  expect_status: 'Expected status',
  body_contains: 'Body must contain',
  cert_warn_days: 'Certificate days left',
  http3: 'HTTP/3',
  headers: 'Headers',
  body: 'Body',
  follow_redirects: 'Follow redirects',
  proxy: 'Proxy',
  insecure_tls: 'Trusted certificate required',
  traceparent: 'Send traceparent',
  network_path: 'Network path',
  capture_on_failure: 'Keep packets on failure',
  capture_headers: 'Keep request and response headers',
  spec: 'Test',
  devices: 'Devices',
  visual: 'Compare screenshots',
  visual_tolerance: 'Screenshot tolerance (%)',
  visual_fail: 'Fail on a visual change',
  record_type: 'Record type',
  server: 'Resolver',
  servers: 'Compare resolvers',
  agreement: 'Resolvers agree when',
  expect: 'Answer must contain',
  count: 'Packets per run',
  loss_threshold: 'Fail above loss (%)',
  max_avg_ms: 'Fail above average',
  warn_days: 'Alert when days left',
  protocol: 'Probe protocol',
  port: 'Port',
  cycles: 'Probes per hop',
  max_ttl: 'Stop at hop',
  flows: 'Flows',
  rdns: 'Router names',
  mtu: 'Measure path MTU',
  steps: 'Steps',
  assertions: 'Assertions',
  environment: 'Environment',
};

/** Settings shown in their own group, not under How it checks. */
const FAILS = new Set(['retries', 'retry_delay_seconds', 'degraded_ms']);
const HIDDEN = new Set(['assertions_text', 'steps_text', 'secrets', 'browser']);
/** A value that may carry a credential is said to be set, never shown. */
const PRIVATE = /auth|password|passwd|token|secret|cert(?!_warn)|key|cookie/i;

const human = (k: string) => {
  const t = k.replace(/_/g, ' ').replace(/\bms\b/, '(ms)');
  return t.charAt(0).toUpperCase() + t.slice(1);
};

function shown(k: string, v: unknown): string {
  if (PRIVATE.test(k)) return v === '' || v == null ? 'not set' : 'set';
  if (k === 'insecure_tls') return v ? 'No' : 'Yes';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (k.endsWith('_ms') && v !== '' && Number.isFinite(Number(v))) return msText(Number(v));
  if (Array.isArray(v))
    return v.length ? v.map((x) => (typeof x === 'object' ? '…' : String(x))).join(', ') : 'none';
  if (v && typeof v === 'object') {
    const n = Object.keys(v).length;
    return n ? `${n} set` : 'none';
  }
  return String(v);
}

const group = (
  title: string,
  edit: string,
  rows: [string, string | Raw][],
  more: Raw | string = '',
) =>
  rows.length || String(more)
    ? html`<div class="sgroup"><div class="sgroup-h"><h3>${title}</h3>${edit ? html`<a class="sm btn" href="${edit}">Change</a>` : ''}</div>
      ${rows.length ? html`<dl class="sfacts">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>` : ''}${more}</div>`
    : '';

/** The Settings tab of a check: what it is set to, in the form's own groups and words, each with a way to change it. */
export function checkSettings(
  c: CheckRow,
  parts: { uses?: Raw | string; origin?: Raw | string; limits?: Raw | string },
  measuredFrom: string,
  canEdit: boolean,
  envName?: string | null,
) {
  const cfg = (c.config ?? {}) as Record<string, unknown>;
  const edit = (anchor: string) => (canEdit ? `/checks/${c.id}/edit${anchor}` : '');
  const browserKeys = new Set<string>(BROWSER_SETTINGS.map((x) => x.key));
  const ownBrowser = Object.keys(settingsOf(cfg)).length;
  const how: [string, string][] = [];
  for (const [k, v] of Object.entries(cfg)) {
    if (
      browserKeys.has(k) ||
      HIDDEN.has(k) ||
      FAILS.has(k) ||
      k.endsWith('_set') ||
      // the test is listed with what the check uses, where it says whether it exists
      (k === 'spec' && String(parts.uses ?? '')) ||
      v === '' ||
      v == null
    )
      continue;
    if (k === 'steps' && Array.isArray(v)) how.push(['Steps', `${v.length}`]);
    else if (k === 'assertions' && Array.isArray(v)) how.push(['Assertions', `${v.length}`]);
    else how.push([LABELS[k] ?? human(k), shown(k, v)]);
  }
  const retries = Number(cfg.retries ?? 0);
  const fails: [string, string][] = [
    ['Retry on failure', retries ? `${retries} time${retries === 1 ? '' : 's'}` : 'no'],
  ];
  if (retries) fails.push(['Wait between tries', `${Number(cfg.retry_delay_seconds ?? 5)} s`]);
  fails.push(['Marked degraded above', cfg.degraded_ms ? msText(Number(cfg.degraded_ms)) : 'off']);
  const org: [string, string][] = [];
  if (c.group_name) org.push(['Group', c.group_name]);
  if (c.tags?.length) org.push(['Tags', c.tags.join(', ')]);
  if (envName) org.push(['Environment', envName]);
  if (c.slug) org.push(['Slug', String(c.slug)]);
  return html`<div class="card ssum">
    ${group('When and where it runs', edit(''), [
      ['State', c.enabled ? 'Enabled' : html`<span class="badge warn">Paused</span>`],
      ['Runs every', everyLabel(c.interval_seconds)],
      ['Timeout', `${c.timeout_seconds} s`],
      [
        c.type === 'heartbeat' ? 'Reports' : 'Measured from',
        c.type === 'heartbeat' ? 'your job calls the ping address' : measuredFrom,
      ],
    ])}
    ${how.length || c.type !== 'browser' ? group('How it checks', edit('#howsec'), how.length ? how : [['Settings', 'the defaults for this kind of check']]) : ''}
    ${group('What it uses', '', [], parts.uses ?? '')}
    ${c.type === 'browser' ? group('Browser settings', edit('#pwsettings'), [['Applies', ownBrowser ? html`${ownBrowser} changed for this check, the rest from the team's <a href="/tests/defaults">Browser defaults</a>` : html`the team's <a href="/tests/defaults">Browser defaults</a>`]], html`${parts.origin ?? ''}${parts.limits ?? ''}`) : ''}
    ${group('If it fails', edit('#rel'), fails)}
    ${group('Organising', edit('#more'), org)}
  </div>`;
}
