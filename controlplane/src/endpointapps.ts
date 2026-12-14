import { hostOf } from './beyond';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db';
import type { User } from './auth';
import { can } from './permissions';
import { html, layout, type Input } from './views';
import { tabs } from './endpointpages';

/**
 * What people actually experience of the apps a team cares about, measured by the browser on their own device.
 *
 * The team chooses the domains. A browser extension on the device reports on those and nothing else (the browser asks the person before the
 * extension may see any of them), the endpoint agent hands the reports to the control plane, and this file keeps only what matches a chosen domain,
 * whatever it was sent. What is stored is one row per device, domain and minute: counts and timings, never an address beyond the domain.
 */

// ---- domains ----

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A domain as the team wrote it ("https://App.Example.com/login", "*.example.com") reduced to the one thing kept: "app.example.com" or "*.example.com". */
export function normalizeDomain(input: unknown): string | null {
  let s = String(input ?? '')
    .trim()
    .toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ''); // a scheme
  s = s.split(/[/?#]/)[0]; // a path, query or fragment
  s = s.replace(/^[^@]*@/, ''); // credentials
  s = s.replace(/:\d+$/, ''); // a port: the browser's view of a domain does not depend on it
  s = s.replace(/\.$/, '');
  if (!s || s.length > 253) return null;
  const wild = s.startsWith('*.');
  const host = wild ? s.slice(2) : s;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    // an address: an internal app often has no name
    return !wild && host.split('.').every((p) => Number(p) <= 255) ? host : null;
  }
  const labels = host.split('.');
  if (!labels.every((l) => LABEL.test(l))) return null;
  if (wild && labels.length < 2) return null; // "*.com" would be everything
  if (/^\d+$/.test(labels[labels.length - 1])) return null; // a name never ends in a number: that is a mistyped address
  return s;
}

/** Whether a host is one of the chosen domains: the same name, or a subdomain of a "*." entry. */
export function matchesApp(host: string, app: string): boolean {
  const h = host.toLowerCase();
  if (app.startsWith('*.')) {
    const base = app.slice(2);
    return h === base || h.endsWith(`.${base}`);
  }
  return h === app;
}

// ---- what a device reports ----

const num = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null;
const int = (v: unknown, lo: number, hi: number): number | null => {
  const n = num(v, lo, hi);
  return n === null ? null : Math.round(n);
};

export interface AppMinute {
  domain: string;
  ts: Date;
  requests: number;
  errors: number;
  pages: number;
  ttfb_p50: number | null;
  ttfb_p95: number | null;
  total_p50: number | null;
  total_p95: number | null;
  bytes: number | null;
}

export const MAX_MINUTES_PER_CHECKIN = 600;
const MAX_HOSTS_PER_CHECKIN = 60;

/**
 * The minutes a device reported, cleaned. A minute is kept only when its domain is one the team chose (a wildcard entry keeps the concrete host),
 * its time is a recent minute, and its numbers are plausible; everything else is dropped, so a device that reports more than it was asked to
 * (or something other than the extension) leaves nothing behind.
 */
export function cleanMinutes(raw: unknown, chosen: string[], now = Date.now()): AppMinute[] {
  if (!Array.isArray(raw) || !chosen.length) return [];
  const out: AppMinute[] = [];
  const hosts = new Set<string>();
  for (const r of raw.slice(0, MAX_MINUTES_PER_CHECKIN)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const host = normalizeDomain(o.domain);
    if (!host || host.startsWith('*.')) continue;
    if (!chosen.some((a) => matchesApp(host, a))) continue;
    if (!hosts.has(host) && hosts.size >= MAX_HOSTS_PER_CHECKIN) continue;
    const t = typeof o.ts === 'number' ? o.ts : Date.parse(String(o.ts));
    if (!Number.isFinite(t) || t < now - 3 * 3600_000 || t > now + 300_000) continue;
    const requests = int(o.requests, 1, 1_000_000);
    if (requests === null) continue;
    const errors = Math.min(requests, int(o.errors, 0, 1_000_000) ?? 0);
    hosts.add(host);
    out.push({
      domain: host,
      ts: new Date(Math.floor(t / 60_000) * 60_000),
      requests,
      errors,
      pages: Math.min(requests, int(o.pages, 0, 1_000_000) ?? 0),
      ttfb_p50: num(o.ttfb_p50, 0, 600_000),
      ttfb_p95: num(o.ttfb_p95, 0, 600_000),
      total_p50: num(o.total_p50, 0, 3_600_000),
      total_p95: num(o.total_p95, 0, 3_600_000),
      bytes: int(o.bytes, 0, 1e13),
    });
  }
  return out;
}

/** The domains the team chose to watch. */
export async function chosenApps(db: Db, org: string): Promise<string[]> {
  const { rows } = await db.query<{ domain: string }>(
    'SELECT domain FROM endpoint_apps WHERE org_id = $1 ORDER BY domain',
    [org],
  );
  return rows.map((r) => r.domain);
}

/** Keeps the cleaned minutes; a minute reported again (a retry) replaces the earlier one. */
export async function saveMinutes(
  db: Db,
  endpoint: string,
  org: string,
  minutes: AppMinute[],
): Promise<void> {
  for (const m of minutes)
    await db.query(
      `INSERT INTO endpoint_app_minutes (endpoint_id, org_id, domain, ts, requests, errors, pages, ttfb_p50, ttfb_p95, total_p50, total_p95, bytes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (endpoint_id, domain, ts) DO UPDATE SET requests = EXCLUDED.requests, errors = EXCLUDED.errors, pages = EXCLUDED.pages,
         ttfb_p50 = EXCLUDED.ttfb_p50, ttfb_p95 = EXCLUDED.ttfb_p95, total_p50 = EXCLUDED.total_p50, total_p95 = EXCLUDED.total_p95, bytes = EXCLUDED.bytes`,
      [
        endpoint,
        org,
        m.domain,
        m.ts,
        m.requests,
        m.errors,
        m.pages,
        m.ttfb_p50,
        m.ttfb_p95,
        m.total_p50,
        m.total_p95,
        m.bytes,
      ],
    );
}

// ---- the page where the team chooses ----

export interface AppStat {
  domain: string;
  label: string;
  devices: number;
  requests: number;
  errors: number;
  ttfb_p50: number | null;
  total_p50: number | null;
  /** Checks of the hosts it covers. */
  checks?: Array<{ id: string; name: string }>;
}

const ms = (v: number | null) =>
  v === null
    ? '–'
    : v < 10
      ? `${v.toFixed(1)} ms`
      : v >= 1000
        ? `${(v / 1000).toFixed(1)} s`
        : `${Math.round(v)} ms`;
const pct = (n: number, d: number) =>
  d ? `${(Math.round((1000 * n) / d) / 10).toString()}%` : '–';
const admin = (u: User) => can(u, 'endpoints.edit') && !u.groups;

export function appsPage(u: User, d: { stats: AppStat[]; flash?: string; ok?: string }) {
  return layout(
    'Apps people use',
    u,
    '/endpoints',
    html`
    <div class="head"><div><h1>Apps people use</h1><div class="sub">What people actually experience of the apps you choose, measured by the browser on their own device, next to what the tests see.</div></div></div>
    ${tabs('apps')}${d.flash ? html`<div class="err" role="alert">${d.flash}</div>` : ''}${d.ok ? html`<div class="note" role="status">${d.ok}</div>` : ''}
    <div class="card"><h2 style="margin-top:0">How it works</h2>
      <p>Install the <b>VantageProbe app experience</b> browser extension on a device that runs the endpoint agent. The extension lists the domains below and asks the person to allow each one; <b>it can see nothing else</b>, and the control plane throws away anything it is sent about a domain that is not on this list. Per device, domain and minute, it keeps how many requests there were, how many failed, and how long the first byte and the whole answer took. It does not keep addresses, pages, cookies, headers or content.</p></div>
    ${
      admin(u)
        ? html`<form class="card inline-form" method="post" action="/endpoints/apps" style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap"><div><label for="app-domain">Add an app</label><input id="app-domain" name="domain" required placeholder="payroll.example.com or *.example.com" style="min-width:300px"></div><div><label for="app-label">Name <small>(optional)</small></label><input id="app-label" name="label" maxlength="60" placeholder="Payroll"></div><button class="pri">Add</button></form>`
        : ''
    }
    <h2>Chosen apps <span class="mut" style="font-weight:400;font-size:13px">last 24 hours</span></h2>
    ${
      d.stats.length
        ? html`<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">App</th><th class="n">Devices</th><th class="n">Requests</th><th class="n">Failed</th><th class="n">First byte</th><th class="n">Whole answer</th><th></th></tr></thead><tbody>
        ${d.stats.map(
          (
            s,
          ) => html`<tr><td style="padding-left:18px"><b>${s.label || s.domain}</b>${s.label ? html`<div class="mut mono" style="font-size:12px">${s.domain}</div>` : ''}${s.checks?.length ? html`<div class="mut" style="font-size:12px">Checked by ${s.checks.map((c, i) => html`${i ? ', ' : ''}<a href="/checks/${c.id}">${c.name}</a>`)}</div>` : ''}</td><td class="n">${s.devices}</td><td class="n">${s.requests.toLocaleString('en-US')}</td><td class="n">${pct(s.errors, s.requests)}</td><td class="n">${ms(s.ttfb_p50)}</td><td class="n">${ms(s.total_p50)}</td>
          <td>${admin(u) ? html`<form class="inline" method="post" action="/endpoints/apps/remove" data-confirm-title="Stop watching ${s.domain}?" data-confirm="Its history is kept until it ages out." data-confirm-ok="Stop watching"><input type="hidden" name="domain" value="${s.domain}"><button class="sm dng">Remove</button></form>` : ''}</td></tr>`,
        )}
        </tbody></table></div>
        <p class="mut" style="margin-top:8px;font-size:12.5px">Medians over the minutes each device reported. A device appears here only while it has the extension installed and has allowed the domain.</p>`
        : html`<div class="card empty"><b>No apps chosen yet</b>Add the domain of an app people use (an address or <span class="mono">*.example.com</span>) and install the extension.</div>`
    }`,
  );
}

export function registerEndpointApps(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const back = (reply: FastifyReply, q: string) => reply.redirect(`/endpoints/apps${q}`);

  ui.get('/endpoints/apps', async (req, reply) => {
    const org = U(req).orgId;
    const q = req.query as Input;
    const { rows } = await db.query(
      `SELECT a.domain, a.label,
              count(DISTINCT m.endpoint_id)::int AS devices, COALESCE(sum(m.requests), 0)::int AS requests, COALESCE(sum(m.errors), 0)::int AS errors,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY m.ttfb_p50) AS ttfb_p50, percentile_cont(0.5) WITHIN GROUP (ORDER BY m.total_p50) AS total_p50
         FROM endpoint_apps a
         LEFT JOIN endpoint_app_minutes m ON m.org_id = a.org_id AND m.ts > now() - interval '24 hours'
              AND (m.domain = a.domain OR (left(a.domain, 2) = '*.' AND (m.domain = substr(a.domain, 3) OR m.domain LIKE '%.' || substr(a.domain, 3))))
        WHERE a.org_id = $1 GROUP BY a.domain, a.label ORDER BY a.domain`,
      [org],
    );
    // the checks of each app's hosts, so the page can link what the devices see to what the agents see
    const checks = (
      await db.query<{ id: string; name: string; target: string }>(
        `SELECT id, name, target FROM checks WHERE org_id = $1 AND type IN ('http', 'api', 'browser') ORDER BY lower(name)`,
        [org],
      )
    ).rows.map((c) => ({ ...c, host: hostOf(c.target) ?? '' }));
    const covers = (domain: string, host: string) =>
      host === domain ||
      (domain.startsWith('*.') && (host === domain.slice(2) || host.endsWith(domain.slice(1))));
    const stats: AppStat[] = rows.map((r) => ({
      checks: checks.filter((c) => covers(r.domain, c.host)).slice(0, 5),
      domain: r.domain,
      label: r.label,
      devices: Number(r.devices),
      requests: Number(r.requests),
      errors: Number(r.errors),
      ttfb_p50: r.ttfb_p50 === null ? null : Number(r.ttfb_p50),
      total_p50: r.total_p50 === null ? null : Number(r.total_p50),
    }));
    return page(
      reply,
      appsPage(U(req), { stats, flash: String(q.err ?? ''), ok: String(q.ok ?? '') }),
    );
  });

  ui.post('/endpoints/apps', async (req, reply) => {
    if (!admin(U(req))) return reply.code(403).send('Only team admins can choose apps.');
    const b = req.body as Input;
    const domain = normalizeDomain(b.domain);
    if (!domain)
      return back(
        reply,
        `?err=${encodeURIComponent('That is not a domain. Use a name like payroll.example.com, an address, or *.example.com.')}`,
      );
    const label = String(b.label ?? '')
      .trim()
      .slice(0, 60);
    const { rowCount } = await db.query(
      `INSERT INTO endpoint_apps (org_id, domain, label, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id, domain) DO UPDATE SET label = CASE WHEN EXCLUDED.label = '' THEN endpoint_apps.label ELSE EXCLUDED.label END`,
      [U(req).orgId, domain, label, U(req).name],
    );
    return back(
      reply,
      rowCount
        ? `?ok=${encodeURIComponent(`${domain} is on the list. Devices pick it up at their next check-in.`)}`
        : '',
    );
  });

  ui.post('/endpoints/apps/remove', async (req, reply) => {
    if (!admin(U(req))) return reply.code(403).send('Only team admins can choose apps.');
    const domain = normalizeDomain((req.body as Input).domain);
    if (domain)
      await db.query('DELETE FROM endpoint_apps WHERE org_id = $1 AND domain = $2', [
        U(req).orgId,
        domain,
      ]);
    return back(reply, '');
  });
}
