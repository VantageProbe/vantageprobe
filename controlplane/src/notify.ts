import { checkDestination } from './destinations';
import { createHmac } from 'node:crypto';
import type { Config } from './config';
import type { Db } from './db';
import type { Mailer } from './mailer';
import { loadSecretValues, secretRefs, unavailableSecrets } from './secrets';
import type { FetchLike } from './alerts';
import {
  buildEmail,
  buildHttp,
  secretsIn,
  type BuiltRequest,
  type Settings,
} from './channelsettings';
import { render, type Fields } from './templating';

export type ChannelKind =
  | 'webhook'
  | 'slack'
  | 'email'
  | 'pagerduty'
  | 'opsgenie'
  | 'teams'
  | 'sms';
export interface Channel {
  kind: ChannelKind;
  url: string;
  sign_secret?: string | null;
  org_id: string;
  settings?: Settings | null;
}
export interface AlertEvent {
  state: 'firing' | 'ok' | 'test';
  rule: string;
  check: string;
  check_name?: string; // what people call it; check is the slug, which stays fixed for dedup keys and checks as code
  agent: string;
  message: string;
  run?: string;
  dedup?: string; // stable per rule+check+agent so PagerDuty and Opsgenie can resolve what they opened
  severity?: string; // critical | error | warning | info
  reminder?: boolean; // a repeat of a problem that is still firing
  fields?: Fields; // everything a template can refer to (see FIELDS in templating.ts); made from the event when absent
}

/** The fields a template sees when the caller gave only the basics (the test button, escalations). */
export function fieldsOf(ev: AlertEvent): Fields {
  if (ev.fields) return ev.fields;
  const status =
    ev.state === 'firing'
      ? ev.reminder
        ? 'STILL FIRING'
        : 'FIRING'
      : ev.state === 'ok'
        ? 'RESOLVED'
        : 'TEST';
  return {
    state: ev.state,
    status,
    reminder: String(ev.reminder ?? false),
    severity: ev.severity ?? 'critical',
    rule: ev.rule,
    condition: '',
    threshold: '',
    check: ev.check,
    check_name: ev.check_name ?? ev.check,
    check_type: '',
    target: '',
    group: '',
    agent: ev.agent,
    locations: ev.agent,
    locations_failing: '1',
    locations_total: '1',
    site: '',
    team: '',
    error: '',
    duration: '',
    duration_ms: '',
    why: '',
    changes: '',
    time: new Date().toISOString(),
    since: '',
    link: ev.run ?? '',
    run_id: '',
    dedup: ev.dedup ?? '',
    message: ev.message,
  };
}

export const PAGERDUTY_URL = 'https://events.pagerduty.com/v2/enqueue';
export const OPSGENIE_URL = 'https://api.opsgenie.com/v2/alerts';
const PD_SEVERITY: Record<string, string> = {
  critical: 'critical',
  error: 'error',
  warning: 'warning',
  info: 'info',
};
const OG_PRIORITY: Record<string, string> = {
  critical: 'P1',
  error: 'P2',
  warning: 'P3',
  info: 'P5',
};

export const escapeSlack = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A Teams card reads Markdown and some HTML in its text: neutralise links, emphasis and tags from outside. */
export const escapeTeams = (s: string): string =>
  s.replace(/[\\`*_{}[\]()<>#+!|~]/g, (c) => `\\${c}`);

/** The HTTP request for one channel kind. Keys for PagerDuty and Opsgenie live in the channel's url field (they may be {{secret.NAME}}). */
export function requestFor(
  ch: Channel,
  ev: AlertEvent,
  target: string,
): { url: string; headers: Record<string, string>; body: string } {
  const json = { 'content-type': 'application/json' };
  const sev = ev.severity ?? 'critical';
  if (ch.kind === 'slack')
    return { url: target, headers: json, body: JSON.stringify({ text: ev.message }) };
  if (ch.kind === 'teams')
    return {
      url: target,
      headers: json,
      body: JSON.stringify({
        '@type': 'MessageCard',
        '@context': 'https://schema.org/extensions',
        summary: ev.message.slice(0, 120),
        themeColor: ev.state === 'firing' ? 'D13438' : ev.state === 'ok' ? '2E7D32' : '0078D4',
        title: `${ev.rule}`,
        text: ev.message,
        ...(ev.run
          ? {
              potentialAction: [
                { '@type': 'OpenUri', name: 'Open run', targets: [{ os: 'default', uri: ev.run }] },
              ],
            }
          : {}),
      }),
    };
  if (ch.kind === 'pagerduty')
    return {
      url: PAGERDUTY_URL,
      headers: json,
      body: JSON.stringify({
        routing_key: target,
        event_action: ev.state === 'ok' ? 'resolve' : 'trigger',
        dedup_key: ev.dedup ?? `${ev.rule}:${ev.check}:${ev.agent}`,
        payload: {
          summary: ev.message.slice(0, 1000),
          source: ev.agent || 'vantageprobe',
          severity: PD_SEVERITY[sev] ?? 'critical',
          component: ev.check,
          custom_details: { rule: ev.rule, check: ev.check, agent: ev.agent },
        },
        ...(ev.run ? { links: [{ href: ev.run, text: 'Run details' }] } : {}),
      }),
    };
  if (ch.kind === 'opsgenie') {
    const alias = (ev.dedup ?? `${ev.rule}:${ev.check}:${ev.agent}`).slice(0, 512);
    const headers = { ...json, authorization: `GenieKey ${target}` };
    return ev.state === 'ok'
      ? {
          url: `${OPSGENIE_URL}/${encodeURIComponent(alias)}/close?identifierType=alias`,
          headers,
          body: JSON.stringify({ note: ev.message }),
        }
      : {
          url: OPSGENIE_URL,
          headers,
          body: JSON.stringify({
            message: ev.message.slice(0, 130),
            alias,
            description: ev.message,
            priority: OG_PRIORITY[sev] ?? 'P1',
            source: 'VantageProbe',
            details: { rule: ev.rule, check: ev.check, agent: ev.agent },
          }),
        };
  }
  return {
    url: target,
    headers: json,
    body: JSON.stringify({
      state: ev.state,
      rule: ev.rule,
      check: ev.check,
      agent: ev.agent,
      message: ev.message,
      run: ev.run,
      severity: sev,
      reminder: ev.reminder ?? false,
      ts: new Date().toISOString(),
    }),
  };
}

/** An address is something@domain.tld with none of the characters that give an address list its structure: space, comma, semicolon, colon, quotes, brackets and backslash. */
export const EMAIL_RE = /^[^\s@,;:<>()"\\]+@[^\s@,;:<>()"\\]+\.[^\s@,;:<>()"\\]+$/;
export const recipientsOf = (s: string): string[] =>
  s
    .split(/[,;\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

/** Hex HMAC-SHA256 of `${timestamp}.${body}`. Receivers recompute it with the shared secret and reject old timestamps. */
export const signBody = (secret: string, ts: string, body: string): string =>
  createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends one alert to one channel. Webhook and Slack URLs may contain {{secret.NAME}} (Slack URLs
 * are credentials),
 * and a webhook can be signed with a team secret. A failed webhook is retried once after a second.
 */
export async function deliver(
  db: Db,
  cfg: Config,
  fetchFn: FetchLike,
  mail: Mailer | undefined,
  ch: Channel,
  ev: AlertEvent,
): Promise<{ delivered: boolean; error: string | null }> {
  try {
    if (ch.kind === 'email') {
      if (!mail)
        return { delivered: false, error: 'email is not set up on this server (SMTP_URL)' };
      // what is stored is checked again here: an address with a line break or an angle bracket in
      // it is not an address
      const to = recipientsOf(ch.url).filter((a) => EMAIL_RE.test(a));
      if (!to.length) return { delivered: false, error: 'no recipients' };
      if (ch.settings) {
        const m = buildEmail(ch.settings, fieldsOf(ev));
        await mail({ to: to.join(', '), ...m });
        return { delivered: true, error: null };
      }
      const label = ev.state === 'firing' ? 'FIRING' : ev.state === 'ok' ? 'RESOLVED' : 'TEST';
      await mail({
        to: to.join(', '),
        subject: `[${label}] ${ev.rule}${ev.check ? `: ${ev.check_name ?? ev.check}` : ''}`,
        text: `${ev.message}\n\n${ev.run ? `Details: ${ev.run}\n` : ''}`,
      });
      return { delivered: true, error: null };
    }
    const names = new Set([
      ...secretRefs(ch.url, null),
      ...(ch.sign_secret ? [ch.sign_secret.toUpperCase()] : []),
      ...(ch.settings ? secretsIn(ch.settings) : []),
    ]);
    const { values, missing, external } = await loadSecretValues(db, cfg, ch.org_id, names);
    if (missing.length) return { delivered: false, error: unavailableSecrets(missing, external) };
    const target = ch.url.replace(
      /\{\{\s*secret\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g,
      (_m, n: string) =>
        ch.kind === 'pagerduty' || ch.kind === 'opsgenie'
          ? (values.get(n.toUpperCase()) ?? '')
          : encodeURIComponent(values.get(n.toUpperCase()) ?? ''),
    );
    let requests: BuiltRequest[];
    const f = fieldsOf(ev);
    if (ch.settings && (ch.kind === 'webhook' || ch.kind === 'sms')) {
      requests = buildHttp(ch.kind, target, ch.settings, f, values);
    } else {
      // Slack, Teams, PagerDuty and Opsgenie have fixed formats; the text they show can be written
      // by hand.
      // Text from the monitored target can reach a message ({{error}}, {{what}}), so Slack gets
      // & < > escaped (no <!channel> or disguised links) and Teams gets markup characters escaped.
      const mode = ch.kind === 'slack' ? 'slack' : 'text';
      const shown = ch.settings?.text
        ? { ...ev, message: render(ch.settings.text, f, { mode }).slice(0, 2000) }
        : ch.kind === 'slack'
          ? { ...ev, message: escapeSlack(ev.message) }
          : ch.kind === 'teams'
            ? { ...ev, message: escapeTeams(ev.message) }
            : ev;
      const req = requestFor(ch, shown, target);
      requests = [{ method: 'POST', ...req }];
    }
    const failures: string[] = [];
    for (const r of requests) {
      const headers = { ...r.headers };
      if (ch.kind === 'webhook' && ch.sign_secret) {
        const ts = String(Math.floor(Date.now() / 1000));
        headers['x-vantageprobe-timestamp'] = ts;
        headers['x-vantageprobe-signature'] =
          'sha256=' + signBody(values.get(ch.sign_secret.toUpperCase())!, ts, r.body);
      }
      const err = await send(fetchFn, r.url, r.method, headers, r.body, cfg.webhookBlockPrivate);
      if (err) failures.push(r.to ? `${r.to}: ${err}` : err);
    }
    return failures.length
      ? { delivered: false, error: failures.join('; ') }
      : { delivered: true, error: null };
  } catch (e) {
    return { delivered: false, error: explain(e, false) };
  }
}

/** One HTTP call, retried once after a second when the receiver was busy or unreachable. Returns what went wrong, or null. */
async function send(
  fetchFn: FetchLike,
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string,
  blockPrivate = false,
): Promise<string | null> {
  const dest = await checkDestination(url, blockPrivate);
  if (!dest.ok) return dest.reason ?? 'that destination is not allowed';
  let last = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await sleep(1000);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const res = await fetchFn(url, { method, headers, body, signal: ctl.signal });
      if (res.ok) return null;
      last = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429) break; // the receiver said no; trying again will not help
    } catch (e) {
      last = explain(e, ctl.signal.aborted);
    } finally {
      clearTimeout(timer);
    }
  }
  return last;
}

const CERT_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Node's fetch reports every network failure as "fetch failed" and hides the reason in `cause`. Say
 * what happened,
 * and for the two usual office-network problems (a private certificate authority, a required proxy)
 * say what to set.
 */
export function explain(e: unknown, timedOut: boolean): string {
  if (timedOut)
    return 'timed out after 5 s (if this server must use a proxy, set HTTPS_PROXY on the control plane)';
  const err = e as Error & { cause?: { code?: string; message?: string } };
  const code = err.cause?.code,
    detail = err.cause?.message;
  if (code && CERT_CODES.has(code))
    return `the server's certificate is not trusted (${code}). Put your certificate authority in EXTRA_CA_CERTS on the control plane and restart.`;
  if (code === 'ENOTFOUND')
    return `could not resolve the host name (${detail ?? code}). If the control plane needs a proxy to reach it, set HTTPS_PROXY.`;
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ETIMEDOUT'
  )
    return `could not connect (${code}${detail ? `: ${detail}` : ''}). If the control plane needs a proxy to get out, set HTTPS_PROXY.`;
  return err.cause ? `${err.message}: ${detail ?? code ?? String(err.cause)}` : err.message;
}
