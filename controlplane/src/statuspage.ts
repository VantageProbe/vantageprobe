import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db';
import { createHash } from 'node:crypto';
import { esc, headCommon, logoMark, THEME_SCRIPT } from './views';
import { baseUrlFor } from './config';
import {
  currentStates,
  dailyAvailability,
  outages,
  windowAvailability,
  type ComponentState,
} from './sla';

const DAYS = 90;
const LABEL: Record<ComponentState, string> = {
  operational: 'Operational',
  degraded: 'Degraded performance',
  down: 'Outage',
  maintenance: 'Under maintenance',
  unknown: 'No recent data',
};
const RANK: Record<ComponentState, number> = {
  operational: 0,
  unknown: 1,
  maintenance: 2,
  degraded: 3,
  down: 4,
};

/** Set when the server can send email, so the public page offers subscriptions. */
let subscribeOn = false;
export const setSubscribeEnabled = (on: boolean) => {
  subscribeOn = on;
};

export interface PublicStatus {
  slug: string;
  title: string;
  description: string;
  banner: string;
  accent: string | null;
  footer: string;
  home_url: string;
  has_logo: boolean;
  overall: ComponentState;
  overall_label: string;
  components: {
    name: string;
    status: ComponentState;
    status_label: string;
    uptime_90d: number | null;
    daily: (number | null)[];
  }[];
  maintenance: { name: string; starts_at: string; ends_at: string; active: boolean }[];
  incidents: { component: string; started: string; ended: string | null; minutes: number }[];
  posted: PostedIncident[]; // written by people, newest first: active ones and those resolved in the last 14 days
  updated_at: string;
}

export interface PostedIncident {
  title: string;
  impact: 'none' | 'minor' | 'major';
  status: string;
  started: string;
  resolved: string | null;
  updates: { status: string; body: string; at: string }[];
}

const cache = new Map<string, { at: number; data: PublicStatus | null }>();
import { refreshDomains } from './customdomains';
let domainDb: Db | null = null;
export const bindDomainRefresh = (db: Db) => {
  domainDb = db;
};
/** Called whenever a page is saved: its cached copy goes, and so does the host map's old idea of it. */
export const clearStatusCache = () => {
  cache.clear();
  if (domainDb) void refreshDomains(domainDb).catch(() => undefined);
};

/** Everything a public page may show. Only labels and numbers: no targets, agents, errors or ids. */
export async function loadStatus(db: Db, slug: string): Promise<PublicStatus | null> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < 30_000) return hit.data;
  const data = await build(db, slug);
  cache.set(slug, { at: Date.now(), data });
  return data;
}

async function build(db: Db, slug: string): Promise<PublicStatus | null> {
  const page = (
    await db.query(
      'SELECT id, org_id, title, description, banner, accent, footer, home_url, (logo_type IS NOT NULL) AS has_logo FROM status_pages WHERE slug = $1 AND published',
      [slug],
    )
  ).rows[0];
  if (!page) return null;
  const comps = (
    await db.query(
      'SELECT check_id, label FROM status_page_components WHERE page_id = $1 ORDER BY position, label',
      [page.id],
    )
  ).rows;
  const ids = comps.map((c) => c.check_id as string);
  const [states, daily, uptime, out, maint, inc] = await Promise.all([
    currentStates(db, page.org_id, ids),
    dailyAvailability(db, page.org_id, ids, DAYS),
    windowAvailability(db, page.org_id, ids, DAYS),
    outages(db, page.org_id, ids, new Date(Date.now() - 30 * 86400000), new Date()),
    db.query(
      `SELECT w.name, w.starts_at, w.ends_at, (now() >= w.starts_at AND now() < w.ends_at) AS active FROM maintenance_windows w
              WHERE w.org_id = $1 AND NOT w.weekly AND w.ends_at > now() AND w.starts_at < now() + interval '14 days' AND (w.check_id IS NULL OR w.check_id = ANY($2))
              ORDER BY w.starts_at`,
      [page.org_id, ids],
    ),
    db.query(
      `SELECT i.id, i.title, i.impact, i.status, i.created_at, i.resolved_at,
                     COALESCE((SELECT jsonb_agg(jsonb_build_object('status', u.status, 'body', u.body, 'at', u.created_at) ORDER BY u.created_at DESC, u.id DESC) FROM status_incident_updates u WHERE u.incident_id = i.id), '[]'::jsonb) AS updates
              FROM status_incidents i WHERE i.page_id = $1 AND (i.resolved_at IS NULL OR i.resolved_at > now() - interval '14 days') ORDER BY i.created_at DESC LIMIT 30`,
      [page.id],
    ),
  ]);
  const posted: PostedIncident[] = inc.rows.map((i) => ({
    title: i.title,
    impact: i.impact,
    status: i.status,
    started: new Date(i.created_at).toISOString(),
    resolved: i.resolved_at ? new Date(i.resolved_at).toISOString() : null,
    updates: i.updates,
  }));
  const components = comps.map((c) => {
    const d = daily.get(c.check_id) ?? [];
    const status = states.get(c.check_id) ?? 'unknown';
    return {
      name: c.label as string,
      status,
      status_label: LABEL[status],
      uptime_90d: uptime.get(c.check_id) ?? null,
      daily: d,
    };
  });
  let worst = components.reduce<ComponentState>(
    (w, c) => (RANK[c.status] > RANK[w] ? c.status : w),
    'operational',
  );
  for (const i of posted)
    if (!i.resolved && i.impact !== 'none') {
      const st: ComponentState = i.impact === 'major' ? 'down' : 'degraded';
      if (RANK[st] > RANK[worst]) worst = st;
    } // a person says it is broken: the page agrees
  const label = new Map(comps.map((c) => [c.check_id, c.label as string]));
  return {
    slug,
    title: page.title,
    description: page.description,
    banner: page.banner,
    accent: page.accent ?? null,
    footer: page.footer ?? '',
    home_url: page.home_url ?? '',
    has_logo: !!page.has_logo,
    overall: worst,
    overall_label:
      worst === 'operational'
        ? 'All systems operational'
        : worst === 'down'
          ? 'Service disruption'
          : worst === 'degraded'
            ? 'Partial disruption'
            : worst === 'maintenance'
              ? 'Maintenance in progress'
              : 'Waiting for data',
    components,
    posted,
    maintenance: maint.rows.map((m) => ({
      name: m.name,
      starts_at: new Date(m.starts_at).toISOString(),
      ends_at: new Date(m.ends_at).toISOString(),
      active: m.active,
    })),
    incidents: out
      .slice(-20)
      .reverse()
      .map((o) => ({
        component: label.get(o.check_id) ?? '',
        started: o.started.toISOString(),
        ended: o.ended ? o.ended.toISOString() : null,
        minutes: Math.round(((o.ended ?? new Date()).getTime() - o.started.getTime()) / 60000),
      })),
    updated_at: new Date().toISOString(),
  };
}

const IMPACT_TONE = { none: 'info', minor: 'warn', major: 'bad' } as const;
const STATUS_LABEL: Record<string, string> = {
  investigating: 'Investigating',
  identified: 'Identified',
  monitoring: 'Monitoring',
  resolved: 'Resolved',
};
function postedHtml(list: PostedIncident[], heading: string, fmt: (iso: string) => string): string {
  if (!list.length) return '';
  return `<h2 class="sp-h">${heading}</h2><div class="sp-card">${list
    .map(
      (
        i,
      ) => `<div class="sp-li"><div class="sp-line"><b>${esc(i.title)}</b><span class="sp-st"><span class="dot ${IMPACT_TONE[i.impact]}"></span>${esc(STATUS_LABEL[i.status] ?? i.status)}</span></div>
${i.updates.map((u) => `<div class="sp-up"><b>${esc(STATUS_LABEL[u.status] ?? u.status)}</b> <span class="mut">${esc(fmt(u.at))}</span><div>${esc(u.body)}</div></div>`).join('')}</div>`,
    )
    .join('')}</div>`;
}

const TONE: Record<ComponentState, string> = {
  operational: 'ok',
  degraded: 'warn',
  down: 'bad',
  maintenance: 'info',
  unknown: 'off',
};
const tickClass = (v: number | null) =>
  v === null ? 'n' : v >= 99.9 ? 'o' : v >= 99 ? 'g' : v >= 95 ? 'w' : 'b';

const xml = (t: string) =>
  t.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!,
  );
/** Incidents as an Atom feed: one entry per incident, updated when it was last updated, its updates as the content. */
export function atomFeed(s: PublicStatus, base: string): string {
  const page = `${base}/status/${s.slug}`;
  const entries = s.posted
    .map((i) => {
      const updated = i.updates[0]?.at ?? i.resolved ?? i.started;
      const id = createHash('sha256')
        .update(`${s.slug}|${i.started}|${i.title}`)
        .digest('hex')
        .slice(0, 24);
      const body = i.updates
        .map((u) => `${STATUS_LABEL[u.status] ?? u.status} (${u.at}): ${u.body}`)
        .join('\n\n');
      return `<entry><id>urn:vantageprobe:status:${xml(s.slug)}:${id}</id><title>${xml(`${i.resolved ? 'Resolved: ' : ''}${i.title}`)}</title><link href="${xml(page)}"/><published>${xml(i.started)}</published><updated>${xml(updated)}</updated><category term="${xml(i.impact)}"/><content type="text">${xml(body)}</content></entry>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><id>urn:vantageprobe:status:${xml(s.slug)}</id><title>${xml(s.title)} status</title><subtitle>${xml(s.overall_label)}</subtitle><link rel="self" href="${xml(page)}/feed.atom"/><link href="${xml(page)}"/><updated>${xml(s.posted[0]?.updates[0]?.at ?? s.updated_at)}</updated>${entries}</feed>`;
}

export function renderStatus(s: PublicStatus): string {
  const fmt = (iso: string) => new Date(iso).toUTCString().replace(' GMT', ' UTC');
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const bars = (d: (number | null)[]) =>
    d
      .map((v, i) => {
        const day = new Date(today.getTime() - (d.length - 1 - i) * 86400000)
          .toISOString()
          .slice(0, 10);
        return `<i class="${tickClass(v)}" title="${day}: ${v === null ? 'no data' : v + '% available'}"></i>`;
      })
      .join('');
  return `<!doctype html><html lang="en"><head>${headCommon(`${s.title} status`)}<meta name="robots" content="noindex"><style>
body{min-height:100vh}main.sp-main{max-width:720px;margin:0 auto;padding:44px 20px 72px;animation:rise .3s var(--ease) both}
.sp-top{display:flex;align-items:center;gap:12px;margin-bottom:6px}.sp-top .tile{width:28px;height:28px;border-radius:8px}
h1.sp-t{margin:0;font-size:22px;letter-spacing:-.02em}.sp-d{color:var(--mut);margin:2px 0 22px}
.sp-note{background:var(--acc2);border:1px solid color-mix(in oklab,var(--acc) 28%,var(--line));border-radius:10px;padding:11px 14px;margin:0 0 14px}
.sp-hero{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:0 0 18px;font-size:16px;font-weight:600;letter-spacing:-.01em}
.sp-hero .big{width:12px;height:12px;border-radius:50%;flex:none}.sp-hero.ok .big{background:var(--ok);box-shadow:0 0 0 5px var(--okbg)}.sp-hero.warn .big{background:var(--warn);box-shadow:0 0 0 5px var(--warnbg)}
.sp-hero.bad .big{background:var(--bad);box-shadow:0 0 0 5px var(--badbg)}.sp-hero.info .big{background:var(--acc);box-shadow:0 0 0 5px var(--acc2)}.sp-hero.off .big{background:var(--line2)}
.sp-card{background:var(--panel);border:1px solid var(--line);border-radius:12px;margin:0 0 20px}
.sp-row{padding:16px 18px;border-top:1px solid var(--line)}.sp-row:first-child{border-top:0}
.sp-line{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:baseline}.sp-line b{font-weight:600}
.sp-st{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--ink2)}.sp-st .dot{margin:0}.dot.info{background:var(--acc)}
.sp-bars{display:flex;gap:2px;height:30px;margin:11px 0 6px}.sp-bars i{flex:1;border-radius:2px;min-width:1px;background:color-mix(in oklab,var(--ok) 38%,var(--panel))}
.sp-bars i.g{background:color-mix(in oklab,var(--ok) 20%,var(--warn))}.sp-bars i.w{background:var(--warn)}.sp-bars i.b{background:var(--bad)}.sp-bars i.n{background:var(--line)}
.sp-bars i:hover{opacity:.7}.sp-sub{display:flex;justify-content:space-between;color:var(--mut);font-size:12px}
.sp-h{font-size:13px;font-weight:600;margin:28px 0 8px}.sp-li{padding:12px 18px;border-top:1px solid var(--line)}.sp-li:first-child{border-top:0}
.sp-up{margin:8px 0 0;padding-left:12px;border-left:2px solid var(--line)}.sp-up .mut{font-size:12px}.sp-up div{margin-top:2px;white-space:pre-wrap}
.sp-foot{color:var(--mut);font-size:12px;text-align:center;margin-top:34px}.sp-foot a{text-decoration:underline;text-underline-offset:2px}
${s.accent ? `:root{--acc:${s.accent};--acc2:color-mix(in oklab,${s.accent} 11%,transparent)}.sp-foot a,.sp-note,h1.sp-t a{color:${s.accent}}` : ''}.sp-logo{max-height:40px;max-width:200px;width:auto;height:auto}h1.sp-t a{color:inherit;text-decoration:none}
</style></head><body><main class="sp-main">
<div class="sp-top">${s.has_logo ? `<img class="sp-logo" src="/status/${esc(s.slug)}/logo" alt="">` : `<span class="tile">${logoMark(15)}</span>`}</div>
<h1 class="sp-t">${s.home_url ? `<a href="${esc(s.home_url)}" rel="noopener">${esc(s.title)}</a>` : esc(s.title)}</h1>${s.description ? `<p class="sp-d">${esc(s.description)}</p>` : '<div style="height:18px"></div>'}
${s.banner ? `<div class="sp-note">${esc(s.banner)}</div>` : ''}
<div class="sp-hero ${TONE[s.overall]}" role="status"><span class="big"></span>${esc(s.overall_label)}</div>
${postedHtml(
  s.posted.filter((i) => !i.resolved),
  'Active incidents',
  fmt,
)}<div class="sp-card">${
    s.components.length
      ? s.components
          .map(
            (
              c,
            ) => `<div class="sp-row"><div class="sp-line"><b>${esc(c.name)}</b><span class="sp-st"><span class="dot ${TONE[c.status]}"></span>${esc(c.status_label)}</span></div>
<div class="sp-bars" aria-hidden="true">${bars(c.daily)}</div><div class="sp-sub"><span>${c.daily.length} days ago</span><span>${c.uptime_90d === null ? 'no data' : c.uptime_90d + '% uptime'}</span><span>Today</span></div></div>`,
          )
          .join('')
      : '<div class="sp-row mut">Nothing to show yet.</div>'
  }</div>
${s.maintenance.length ? `<h2 class="sp-h">Scheduled maintenance</h2><div class="sp-card">${s.maintenance.map((m) => `<div class="sp-li"><b>${esc(m.name)}</b><div class="mut">${m.active ? 'In progress, until ' : ''}${esc(fmt(m.starts_at))} to ${esc(fmt(m.ends_at))}</div></div>`).join('')}</div>` : ''}
${postedHtml(
  s.posted.filter((i) => i.resolved),
  'Resolved incidents',
  fmt,
)}<h2 class="sp-h">Past 30 days</h2><div class="sp-card">${s.incidents.length ? s.incidents.map((i) => `<div class="sp-li"><b>${esc(i.component)}</b> ${i.ended ? '' : '<span class="badge bad">Ongoing</span>'}<div class="mut">${esc(fmt(i.started))} · ${i.minutes} minute${i.minutes === 1 ? '' : 's'}</div></div>`).join('') : '<div class="sp-li mut">No outages in the past 30 days.</div>'}</div>
<div class="sp-foot">${s.footer ? `${esc(s.footer)}<br>` : ''}Updated ${esc(fmt(s.updated_at))} · <a href="?format=json">JSON</a> · <a href="/status/${esc(s.slug)}/feed.atom">Atom feed</a>${subscribeOn ? ` · <a href="/status/${esc(s.slug)}/subscribe">Subscribe to updates</a>` : ''}</div></main></body></html>`;
}

/** Public routes: no sign-in. Answers 404 for unknown or unpublished pages, and never reveals which. */
export function registerPublicStatus(
  app: FastifyInstance,
  db: Db,
  cfg: { publicUrl: string },
): void {
  const send = async (req: FastifyRequest, reply: FastifyReply) => {
    const slug = String((req.params as { slug: string }).slug).replace(/\.json$/, '');
    const wantsJson =
      (req.params as { slug: string }).slug.endsWith('.json') ||
      (req.query as { format?: string }).format === 'json';
    const s = /^[a-z0-9-]{2,49}$/.test(slug) ? await loadStatus(db, slug) : null;
    if (!s) return reply.code(404).type('text/plain').send('Not found');
    reply
      .header('cache-control', 'public, max-age=30')
      .header('x-content-type-options', 'nosniff')
      // No third parties: our own stylesheet and fonts, one inline style block, and the single
      // theme script (pinned by hash).
      .header(
        'content-security-policy',
        `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; script-src 'sha256-${createHash('sha256').update(THEME_SCRIPT).digest('base64')}'; base-uri 'none'; form-action 'none'`,
      );
    if (wantsJson)
      return reply
        .header('access-control-allow-origin', '*')
        .send({ ...s, components: s.components.map(({ daily, ...c }) => c) });
    return reply.type('text/html; charset=utf-8').send(renderStatus(s));
  };
  app.get('/status/:slug', send);

  /** The page's logo, if one was uploaded: a PNG or JPEG only (never SVG, which can carry script). */
  app.get('/status/:slug/logo', async (req, reply) => {
    const slug = String((req.params as { slug: string }).slug);
    const r = /^[a-z0-9-]{2,49}$/.test(slug)
      ? (
          await db.query(
            'SELECT logo, logo_type FROM status_pages WHERE slug = $1 AND published AND logo IS NOT NULL',
            [slug],
          )
        ).rows[0]
      : undefined;
    if (!r) return reply.code(404).type('text/plain').send('Not found');
    return reply
      .header('cache-control', 'public, max-age=3600')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .type(r.logo_type)
      .send(r.logo);
  });

  /** An Atom feed of incidents with their updates, for readers, Slack's /feed and anything else that follows feeds. */
  app.get('/status/:slug/feed.atom', async (req, reply) => {
    const slug = String((req.params as { slug: string }).slug);
    const s = /^[a-z0-9-]{2,49}$/.test(slug) ? await loadStatus(db, slug) : null;
    if (!s) return reply.code(404).type('text/plain').send('Not found');
    return reply
      .header('cache-control', 'public, max-age=60')
      .header('x-content-type-options', 'nosniff')
      .type('application/atom+xml; charset=utf-8')
      .send(atomFeed(s, `${baseUrlFor(cfg, req)}`));
  });
}
