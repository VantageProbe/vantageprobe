import type { Db } from './db';
import { fmtMs, html, type Raw } from './views';

/**
 * What people see of the site a check watches, beside what the agents measure: visits to it from real browsers (a Real users site
 * that may report from the check's host), and employees' traffic to it from their devices (an app on the Endpoints list whose
 * domain is the host, or a wildcard that covers it). Matched by host, so a check of https://shop.example.com/cart meets the site that reports
 * from shop.example.com and the app *.example.com.
 */
export interface Beyond {
  host: string;
  rum: {
    siteId: string;
    site: string;
    /** The check's own page, when visitors reported from it; else the whole site. */
    page: string | null;
    views: number;
    lcp: number | null;
    inp: number | null;
    cls: number | null;
    ttfb: number | null;
  } | null;
  /** The same vitals from the check's own runs (browser checks): the median of runs, and the 75th percentile to set beside the visitors'. */
  synthetic: {
    lcp: number | null;
    cls: number | null;
    ttfb: number | null;
    p75: { lcp: number | null; cls: number | null; ttfb: number | null };
  } | null;
  app: {
    domain: string;
    label: string;
    devices: number;
    requests: number;
    errors: number;
    /** each minute's median, weighted by requests */
    responseMs: number | null;
  } | null;
  /** The check's own median run time over the same day, from runs that passed. */
  checkMs: number | null;
}

export function hostOf(target: string): string | null {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `https://${target}`);
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}
const pathOf = (target: string) => {
  try {
    return new URL(target).pathname || '/';
  } catch {
    return '/';
  }
};
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function beyondAgents(
  db: Db,
  orgId: string,
  c: { id: string; type: string; target: string },
): Promise<Beyond | null> {
  if (!['http', 'api', 'browser'].includes(c.type)) return null;
  const host = hostOf(c.target);
  if (!host) return null;
  const [site, app, own] = await Promise.all([
    db.query(
      `SELECT id, name FROM rum_sites WHERE org_id = $1 AND enabled AND ($2 = ANY(origins) OR EXISTS (SELECT 1 FROM unnest(origins) o WHERE o LIKE '*.%' AND $2 LIKE '%' || substr(o, 2))) ORDER BY name LIMIT 1`,
      [orgId, host],
    ),
    db.query(
      `SELECT domain, label FROM endpoint_apps WHERE org_id = $1
          AND ($2 = domain OR (left(domain, 2) = '*.' AND ($2 = substr(domain, 3) OR $2 LIKE '%.' || substr(domain, 3))))
        ORDER BY (domain = $2) DESC, length(domain) DESC LIMIT 1`,
      [orgId, host],
    ),
    db.query(
      `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)::float8 AS ms,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY (extra #>> '{data,vitals,lcp_ms}')::float8)::float8 AS lcp,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY (extra #>> '{data,vitals,cls}')::float8)::float8 AS cls,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY (extra #>> '{data,vitals,ttfb_ms}')::float8)::float8 AS ttfb,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY (extra #>> '{data,vitals,lcp_ms}')::float8)::float8 AS lcp75,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY (extra #>> '{data,vitals,cls}')::float8)::float8 AS cls75,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY (extra #>> '{data,vitals,ttfb_ms}')::float8)::float8 AS ttfb75
         FROM runs WHERE check_id = $1 AND org_id = $2 AND status = 'passed' AND ts > now() - interval '24 hours'
          AND NOT COALESCE(manual, false) AND NOT COALESCE(maintenance, false)`,
      [c.id, orgId],
    ),
  ]);
  let rum: Beyond['rum'] = null;
  if (site.rows[0]) {
    const s = site.rows[0];
    const stats = (page: string | null) =>
      db.query(
        `SELECT count(*)::int AS views,
                percentile_cont(0.75) WITHIN GROUP (ORDER BY lcp_ms)::float8 AS lcp, percentile_cont(0.75) WITHIN GROUP (ORDER BY inp_ms)::float8 AS inp,
                percentile_cont(0.75) WITHIN GROUP (ORDER BY cls)::float8 AS cls, percentile_cont(0.75) WITHIN GROUP (ORDER BY ttfb_ms)::float8 AS ttfb
           FROM rum_views WHERE site_id = $1 AND org_id = $2 AND ts > now() - interval '24 hours' AND ($3::text IS NULL OR page = $3)`,
        [s.id, orgId, page],
      );
    const path = pathOf(c.target);
    let page: string | null = path;
    let r = (await stats(path)).rows[0];
    if (!Number(r.views)) {
      page = null;
      r = (await stats(null)).rows[0];
    }
    rum = {
      siteId: s.id,
      site: s.name,
      page,
      views: Number(r.views),
      lcp: n(r.lcp),
      inp: n(r.inp),
      cls: n(r.cls),
      ttfb: n(r.ttfb),
    };
  }
  let appRow: Beyond['app'] = null;
  if (app.rows[0]) {
    const a = app.rows[0];
    const r = (
      await db.query(
        `SELECT count(DISTINCT endpoint_id)::int AS devices, COALESCE(sum(requests), 0)::int AS requests, COALESCE(sum(errors), 0)::int AS errors,
                (sum(total_p50 * requests) / NULLIF(sum(requests) FILTER (WHERE total_p50 IS NOT NULL), 0))::float8 AS ms
           FROM endpoint_app_minutes WHERE org_id = $1 AND domain = $2 AND ts > now() - interval '24 hours'`,
        [orgId, host],
      )
    ).rows[0];
    appRow = {
      domain: host,
      label: a.label || a.domain,
      devices: Number(r.devices),
      requests: Number(r.requests),
      errors: Number(r.errors),
      responseMs: n(r.ms),
    };
  }
  if (!rum && !appRow) return null;
  const o = own.rows[0] ?? {};
  return {
    host,
    rum,
    synthetic:
      c.type === 'browser'
        ? {
            lcp: n(o.lcp),
            cls: n(o.cls),
            ttfb: n(o.ttfb),
            p75: { lcp: n(o.lcp75), cls: n(o.cls75), ttfb: n(o.ttfb75) },
          }
        : null,
    app: appRow,
    checkMs: n(o.ms),
  };
}

const ms = (v: number | null) => (v === null ? '–' : fmtMs(v));

/** The card on the check page. */
export function beyondCard(b: Beyond): Raw {
  const rum = b.rum;
  const app = b.app;
  const enc = encodeURIComponent;
  return html`<section class="csec" id="beyond" data-section="beyond"><h2>Beyond your agents <span class="mut">last 24 hours</span></h2>
    <div class="card beyond">
    ${
      rum
        ? html`<div class="bey-part"><h3>Real visitors to ${rum.page ? html`<span class="mono">${rum.page}</span>` : rum.site}</h3>
      ${
        rum.views
          ? html`<table class="bt"><thead><tr><th></th><th class="n">Visitors, 75th percentile</th>${b.synthetic ? html`<th class="n">This check, 75th percentile</th><th class="n">This check, median</th>` : ''}</tr></thead><tbody>
        <tr><td>Largest Contentful Paint</td><td class="n">${ms(rum.lcp)}</td>${b.synthetic ? html`<td class="n">${ms(b.synthetic.p75.lcp)}</td><td class="n mut">${ms(b.synthetic.lcp)}</td>` : ''}</tr>
        <tr><td>Time to first byte</td><td class="n">${ms(rum.ttfb)}</td>${b.synthetic ? html`<td class="n">${ms(b.synthetic.p75.ttfb)}</td><td class="n mut">${ms(b.synthetic.ttfb)}</td>` : ''}</tr>
        <tr><td>Interaction to Next Paint</td><td class="n">${ms(rum.inp)}</td>${b.synthetic ? html`<td class="n mut" colspan="2">not measured by a check</td>` : ''}</tr>
        <tr><td>Cumulative Layout Shift</td><td class="n">${rum.cls === null ? '–' : rum.cls.toFixed(3)}</td>${b.synthetic ? html`<td class="n">${b.synthetic.p75.cls === null ? '–' : b.synthetic.p75.cls.toFixed(3)}</td><td class="n mut">${b.synthetic.cls === null ? '–' : b.synthetic.cls.toFixed(3)}</td>` : ''}</tr>
      </tbody></table>
      <p class="mut bq-foot">${rum.views.toLocaleString('en-US')} visit${rum.views === 1 ? '' : 's'}${rum.page ? '' : ' to the whole site (none reported from this page)'} · <a href="/real-users/${rum.siteId}">${rum.site}</a> · <a href="/explore?measure=rum:lcp&amp;site=${enc(rum.site)}${rum.page ? `&amp;page=${enc(rum.page)}` : ''}&amp;by=device">Explore</a></p>`
          : html`<p class="mut">No visits reported in the last day. <a href="/real-users/${rum.siteId}">${rum.site}</a></p>`
      }</div>`
        : ''
    }
    ${
      app
        ? html`<div class="bey-part"><h3>Employees using ${app.label}</h3>
      ${
        app.requests
          ? html`<div class="facts"><div><span>Their response time, median</span>${ms(app.responseMs)}</div><div><span>This check, median</span>${ms(b.checkMs)}</div><div><span>Devices</span>${app.devices}</div><div><span>Requests</span>${app.requests.toLocaleString('en-US')}</div><div><span>Failed</span>${app.errors ? html`<span class="worse">${((100 * app.errors) / app.requests).toFixed(1)}%</span>` : '0%'}</div></div>
      <p class="mut bq-foot">From the devices' own browsers, on their own networks. <a href="/explore?measure=app:response&amp;app=${enc(app.domain)}&amp;by=device">By device in Explore</a> · <a href="/endpoints/apps">Apps</a></p>`
          : html`<p class="mut">No traffic from employees' devices in the last day. <a href="/endpoints/apps">Apps</a></p>`
      }</div>`
        : ''
    }
    </div></section>`;
}
