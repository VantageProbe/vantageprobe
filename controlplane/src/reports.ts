import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sectionTabs, typeLabel } from './pages.kit';
import { baseUrlFor } from './config';
import type { User } from './auth';
import { can } from './permissions';
import type { Config } from './config';
import type { Db } from './db';
import { clearStatusCache } from './statuspage';
import { monthRange, slaReport, type SlaRow } from './sla';
import { fmtMs, html, layout, raw, when, type Input } from './views';
import type {
  AlertChannelRow,
  CheckRow,
  StatusIncidentRow,
  StatusPageChannelRow,
  StatusPageComponentRow,
  StatusPageRow,
  StatusSubscriberRow,
} from './dbtypes';
import { newSubscriberToken, notifySubscribers } from './subscribe';
import { ManageError, readBranding } from './manage';
import type { Deps } from './ingest';
import { param } from './input';

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const thisMonth = () => new Date().toISOString().slice(0, 7);
const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function slaCsv(rows: SlaRow[], month: string, target: number): string {
  const head = [
    'check',
    'type',
    'group',
    'month',
    'runs',
    'passed',
    'availability_pct',
    'target_pct',
    'target_met',
    'outages',
    'outage_minutes',
    'longest_outage_minutes',
    'p50_ms',
    'p95_ms',
    'runs_in_maintenance_excluded',
    'flaky_pct',
  ];
  return (
    [
      head,
      ...rows.map((r) => [
        r.name,
        r.type,
        r.group_name,
        month,
        r.total,
        r.passed,
        r.availability,
        target,
        r.met === null ? '' : r.met ? 'yes' : 'no',
        r.outages,
        r.outage_minutes,
        r.longest_outage_minutes,
        r.p50_ms,
        r.p95_ms,
        r.excluded,
        r.flaky_pct,
      ]),
    ]
      .map((l) => l.map(csvCell).join(','))
      .join('\r\n') + '\r\n'
  );
}

/** Parses ?month=YYYY-MM&target=99.9&group=… into a validated report request. */
export function parseSlaQuery(q: Input): {
  month: string;
  from: Date;
  to: Date;
  target: number;
  group?: string;
} {
  const month = monthRange(String(q.month ?? '')) ? String(q.month) : thisMonth();
  const r = monthRange(month)!;
  const t = Number(q.target);
  return {
    month,
    from: r.from,
    to: r.to,
    target: Number.isFinite(t) && t > 0 && t <= 100 ? t : 99.9,
    group: String(q.group ?? '').trim() || undefined,
  };
}

function slaPage(
  u: User,
  d: { q: ReturnType<typeof parseSlaQuery>; rows: SlaRow[]; groups: string[] },
): string {
  const { q, rows } = d;
  const withRuns = rows.filter((r) => r.availability !== null);
  const met = withRuns.filter((r) => r.met).length;
  const qs = `month=${q.month}&target=${q.target}${q.group ? `&group=${encodeURIComponent(q.group)}` : ''}`;
  return layout(
    'SLA report',
    u,
    '/sla',
    html`<div class="head"><div><h1>SLA report</h1><div class="sub">Availability against a target, one row per check. Runs during maintenance windows are left out.</div></div>
    <div class="right"><a class="btn" href="/sla.csv?${qs}">Download CSV</a></div></div>
    ${sectionTabs(u, '/sla')}
    <div class="card"><form method="get" action="/sla" class="inl">
      <label style="margin:0">Month <input type="month" name="month" value="${q.month}" style="width:auto"></label>
      <label style="margin:0">Target % <input type="number" name="target" value="${q.target}" min="1" max="100" step="0.001" style="width:100px"></label>
      <label style="margin:0">Group <select name="group" style="width:auto"><option value="">All checks</option>${d.groups.map((g) => html`<option ${g === q.group ? raw('selected') : ''}>${g}</option>`)}</select></label>
      <button class="pri">Show</button></form></div>
    <div class="card"><p style="margin:0 0 10px"><b>${met} of ${withRuns.length}</b> checks met ${q.target}% in ${q.month}${q.month === thisMonth() ? ' (month to date)' : ''}.</p>
    ${
      rows.length
        ? html`<table><thead><tr><th>Check</th><th>Availability</th><th>Target</th><th>Outages</th><th>Outage time</th><th>Longest</th><th>p95</th><th title="Runs that passed only after a retry">Flaky</th><th>Runs</th></tr></thead><tbody>
      ${rows.map(
        (r) => html`<tr><td>${r.name} <span class="mut">${typeLabel(r.type)}</span></td>
        <td>${r.availability === null ? html`<span class="mut">no runs</span>` : html`<b>${r.availability.toFixed(3)}%</b>`}</td>
        <td>${r.met === null ? '' : r.met ? html`<span class="chip">Met</span>` : html`<span class="chip" style="background:#fde8e6;color:#a1271f">Missed</span>`}</td>
        <td>${r.outages}</td><td>${r.outage_minutes} min</td><td>${r.longest_outage_minutes} min</td><td>${r.p95_ms === null ? '' : fmtMs(r.p95_ms)}</td><td>${r.flaky_pct ? html`<span class="chip warn">${Number(r.flaky_pct.toFixed(1))}%</span>` : html`<span class="mut">–</span>`}</td><td>${r.total}${r.excluded ? html` <span class="mut">(+${r.excluded} in maintenance)</span>` : ''}</td></tr>`,
      )}
      </tbody></table>`
        : html`<div class="empty"><b>No checks</b>Create a check to start measuring.</div>`
    }
      <p class="mut" style="margin:12px 0 0">Availability is the share of runs that passed. An outage is two or more failed runs in a row, from the first failure until the next pass.</p></div>`,
  );
}

/** A data URL from the logo picker, accepted only if it really is a small PNG or JPEG. undefined = no new logo, 'bad' = refused. */
export function parseLogo(
  v: unknown,
): { bytes: Buffer; type: 'image/png' | 'image/jpeg' } | undefined | 'bad' {
  const s = String(v ?? '');
  if (!s) return undefined;
  const m = /^data:(image\/png|image\/jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (!m) return 'bad';
  const bytes = Buffer.from(m[2], 'base64');
  const png = bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    jpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (bytes.length > 150_000 || bytes.length < 16 || (m[1] === 'image/png' ? !png : !jpg))
    return 'bad';
  return { bytes, type: m[1] as 'image/png' | 'image/jpeg' };
}

/** A status page as the admin list shows it; the logo itself stays in the database. */
type AdminPage = Pick<
  StatusPageRow,
  | 'id'
  | 'slug'
  | 'title'
  | 'description'
  | 'banner'
  | 'published'
  | 'custom_domain'
  | 'accent'
  | 'footer'
  | 'home_url'
> & { has_logo: boolean };

/** A check on a status page, with the name it is shown under. */
type AdminComponent = Pick<
  StatusPageComponentRow,
  'page_id' | 'check_id' | 'label' | 'position'
> & {
  check_name: string;
};

/** An incident with its updates, newest first. */
type AdminIncident = Pick<
  StatusIncidentRow,
  'id' | 'page_id' | 'title' | 'impact' | 'status' | 'created_at' | 'resolved_at'
> & { updates: { status: string; body: string; at: string }[] };

type AdminSubscriber = Pick<
  StatusSubscriberRow,
  'id' | 'page_id' | 'kind' | 'target' | 'confirmed' | 'last_error'
>;

function statusAdminPage(
  u: User,
  d: {
    pages: AdminPage[];
    comps: AdminComponent[];
    checks: Pick<CheckRow, 'id' | 'name'>[];
    incidents: AdminIncident[];
    subs: AdminSubscriber[];
    channels: Pick<AlertChannelRow, 'id' | 'name' | 'kind'>[];
    picked: StatusPageChannelRow[];
    base: string;
    flash?: string;
  },
): string {
  const admin = can(u, 'statuspages.edit');
  return layout(
    'Status pages',
    u,
    '/status-pages',
    html`<div class="head"><div><h1>Status pages</h1><div class="sub">A public page for people outside the team. It shows labels, current state, 90 days of uptime, maintenance and outages, and nothing else.</div></div></div>
    ${sectionTabs(u, '/status-pages')}
    ${d.flash ? html`<div class="err" role="alert">${d.flash}</div>` : raw('')}
    ${d.pages.map(
      (
        p,
      ) => html`<div class="card"><h2 style="margin-top:0">${p.title} ${p.published ? html`<span class="chip">published</span>` : html`<span class="chip">draft</span>`}</h2>
      <p class="mono">${p.published ? html`<a href="/status/${p.slug}" target="_blank" rel="noopener">${d.base}/status/${p.slug}</a>` : html`${d.base}/status/${p.slug} <span class="mut">(not public until published)</span>`}${p.custom_domain ? html` · <span title="Served at the root of this host name when DNS and your proxy point it here">${p.custom_domain}</span>` : ''} · <a href="/status/${p.slug}/feed.atom">Atom feed</a></p>
      ${
        admin
          ? html`<form method="post" action="/status-pages/${p.id}"><div class="grid2">
        <div><label>Title</label><input type="text" name="title" value="${p.title}" required maxlength="80"></div>
        <div><label>Description</label><input type="text" name="description" value="${p.description}" maxlength="200"></div></div>
        <label>Announcement <small>(shown above the components, leave empty for none)</small></label><input type="text" name="banner" value="${p.banner}" maxlength="300">
        <details style="margin:8px 0" ${p.custom_domain || p.accent || p.footer || p.home_url || p.has_logo ? raw('open') : ''}><summary class="mut" style="cursor:pointer">Domain and look</summary>
          <div class="grid2"><div><label>Own domain <small>(optional)</small></label><input type="text" name="custom_domain" value="${p.custom_domain ?? ''}" placeholder="status.example.com" maxlength="253"></div>
            <div><label>Accent colour <small>(optional)</small></label><input type="color" name="accent" value="${p.accent ?? '#0b5cd5'}" style="width:80px;padding:2px"> <label style="display:inline;font-weight:400"><input type="checkbox" name="accent_off" style="width:auto" ${p.accent ? '' : raw('checked')}> Use the default</label></div></div>
          <p class="mut" style="margin:2px 0 8px">For your own domain, point its DNS and a reverse proxy with a certificate at this server. A request for that host name shows only this page: <span class="mono">${p.custom_domain ?? 'status.example.com'}/</span>. Nothing else on that name is served.</p>
          <div class="grid2"><div><label>Link the title to <small>(your website)</small></label><input type="text" name="home_url" value="${p.home_url ?? ''}" placeholder="https://www.example.com" maxlength="300"></div>
            <div><label>Footer line</label><input type="text" name="footer" value="${p.footer ?? ''}" maxlength="200" placeholder="Questions? Call the service desk on 555-0100."></div></div>
          <label>Logo <small>(PNG or JPEG up to 150 KB${p.has_logo ? '; one is set' : ''})</small></label><input type="file" accept="image/png,image/jpeg" data-logo="logo-${p.id}"><input type="hidden" name="logo_data" id="logo-${p.id}">
          ${p.has_logo ? html`<label style="display:inline;font-weight:400"><input type="checkbox" name="logo_remove" style="width:auto"> Remove the logo</label> <img src="/status/${p.slug}/logo" alt="Current logo" style="max-height:28px;vertical-align:middle;margin-left:8px">` : ''}
          <script>(function(){var i=document.querySelector('[data-logo="logo-${p.id}"]');if(!i)return;i.addEventListener('change',function(){var f=i.files[0],h=document.getElementById('logo-${p.id}');if(!f){h.value='';return}if(f.size>150000){alert('That image is over 150 KB.');i.value='';h.value='';return}var r=new FileReader();r.onload=function(){h.value=r.result};r.readAsDataURL(f)})})();</script></details>
        ${
          d.channels.length
            ? html`<details style="margin:8px 0" ${d.picked.some((x) => x.page_id === p.id) ? raw('open') : ''}><summary class="mut" style="cursor:pointer">Also tell these channels about incidents</summary>
          <p class="mut" style="margin:4px 0">Each incident posted, updated or resolved is sent through the channel, in its own format. Email subscribers are told either way. A PagerDuty or Opsgenie channel opens an incident there.</p>
          ${d.channels.map((c) => html`<label style="font-weight:400;display:block;margin:2px 0"><input type="checkbox" name="channels" value="${c.id}" style="width:auto" ${d.picked.some((x) => x.page_id === p.id && x.channel_id === c.id) ? raw('checked') : ''}> ${c.name} <span class="chip">${c.kind}</span></label>`)}</details>`
            : ''
        }
        <label style="display:flex;gap:8px;align-items:center;margin:10px 0"><input type="checkbox" name="published" ${p.published ? raw('checked') : ''} style="width:auto"> Published (anyone with the link can see it)</label>
        <button class="pri">Save</button></form>`
          : raw('')
      }
      <h3>Subscribers</h3>${(() => {
        const subs = d.subs.filter((x) => x.page_id === p.id);
        const ok = subs.filter((x) => x.confirmed);
        return html`<p class="mut">${ok.length} confirmed${subs.length > ok.length ? `, ${subs.length - ok.length} waiting for confirmation` : ''}. People subscribe by email at <a href="/status/${p.slug}/subscribe" target="_blank" rel="noopener">${d.base}/status/${p.slug}/subscribe</a> and are told when an incident is posted, updated or resolved.</p>
        ${subs
          .filter((x) => x.kind === 'webhook' || x.last_error)
          .map(
            (
              x,
            ) => html`<div class="rule"><div class="grow"><span class="chip">${x.kind}</span> <span class="mono">${x.kind === 'webhook' ? String(x.target).replace(/(https?:\/\/[^/]+\/).*/, '$1…') : x.target}</span>${x.last_error ? html` <span class="badge bad">Last notification failed: ${x.last_error}</span>` : ''}</div>
          ${admin ? html`<form class="inline" method="post" action="/status-pages/${p.id}/subscribers/${x.id}/delete"><button class="sm dng">Remove</button></form>` : ''}</div>`,
          )}
        ${admin ? html`<form method="post" action="/status-pages/${p.id}/subscribers/webhook" class="inl" style="margin-top:8px"><input type="text" name="url" placeholder="Webhook URL to notify" style="width:320px" aria-label="Webhook URL"> <button class="sm">Add webhook</button></form>` : ''}`;
      })()}
      <h3>Incidents</h3>${d.incidents
        .filter((i) => i.page_id === p.id)
        .map(
          (
            i,
          ) => html`<div class="rule" style="align-items:flex-start;flex-wrap:wrap"><div class="grow"><b>${i.title}</b> <span class="chip">${i.impact === 'none' ? 'no impact' : i.impact}</span> <span class="chip">${i.status}</span>
          <div class="cond">${when(i.created_at)}${i.resolved_at ? html` · resolved ${when(i.resolved_at)}` : ''}</div>
          ${i.updates.map((x) => html`<div class="cond"><b>${x.status}</b> ${when(x.at)}: ${x.body}</div>`)}</div>
        ${
          admin && !i.resolved_at
            ? html`<form method="post" action="/status-pages/${p.id}/incidents/${i.id}/update" class="inl" style="width:100%"><select name="status" aria-label="Status" style="width:auto"><option>investigating</option><option>identified</option><option>monitoring</option><option>resolved</option></select>
          <input type="text" name="body" placeholder="What is happening now" required maxlength="1000" style="width:340px" aria-label="Update"> <button class="sm">Post update</button></form>`
            : ''
        }</div>`,
        )}
      ${
        admin
          ? html`<details class="add"><summary>Post an incident</summary><form method="post" action="/status-pages/${p.id}/incidents"><div class="grid2">
        <div><label>Title</label><input type="text" name="title" required maxlength="120" placeholder="Checkout is slow"></div>
        <div><label>Impact</label><select name="impact"><option value="minor">Minor: degraded</option><option value="major">Major: outage</option><option value="none">None: for information</option></select></div></div>
        <label>First update</label><input type="text" name="body" required maxlength="1000" placeholder="We are investigating reports of slow page loads.">
        <p><button class="pri">Post incident</button></p></form></details>`
          : raw('')
      }
      <h3>Components</h3>${
        d.comps.filter((c) => c.page_id === p.id).length
          ? html`<table><thead><tr><th>Shown as</th><th>Check</th><th>Order</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
        ${d.comps
          .filter((c) => c.page_id === p.id)
          .map(
            (c) => html`<tr><td>${
              admin
                ? html`<form method="post" action="/status-pages/${p.id}/components/${c.check_id}" class="inl"><input type="text" name="label" value="${c.label}" maxlength="80" style="width:220px" required>
          <input type="number" name="position" value="${c.position}" style="width:70px" title="Lower numbers first"> <button class="sm">Save</button></form>`
                : c.label
            }</td><td>${c.check_name}</td><td>${c.position}</td>
          <td>${admin ? html`<form method="post" action="/status-pages/${p.id}/components/${c.check_id}/delete"><button class="sm dng">Remove</button></form>` : ''}</td></tr>`,
          )}</tbody></table>`
          : html`<p class="mut">No components yet.</p>`
      }
      ${
        admin
          ? html`<form method="post" action="/status-pages/${p.id}/components" class="inl" style="margin-top:10px"><select name="check_id" style="width:auto" required><option value="">Add a check…</option>${d.checks.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select>
        <input type="text" name="label" placeholder="Public name, e.g. Checkout" maxlength="80" style="width:220px"> <button class="sm">Add</button></form>
        <form method="post" action="/status-pages/${p.id}/delete" style="margin-top:12px"><button class="sm dng">Delete page</button></form>`
          : raw('')
      }</div>`,
    )}
    ${
      admin
        ? html`<div class="card"><h2 style="margin-top:0">New status page</h2><form method="post" action="/status-pages" class="inl">
      <input type="text" name="title" placeholder="Title, e.g. Acme services" required maxlength="80" style="width:260px"> <input type="text" name="slug" placeholder="url-name" required pattern="[a-z0-9][a-z0-9-]{1,48}" style="width:180px" title="Lowercase letters, digits and dashes"> <button class="pri">Create</button></form>
      <p class="mut" style="margin:8px 0 0">The URL name is unique across the whole server.</p></div>`
        : raw('')
    }`,
  );
}

export function registerReports(
  ui: FastifyInstance,
  db: Db,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
  notify?: Pick<Deps, 'cfg' | 'fetch' | 'mail'>,
): void {
  const U = (req: FastifyRequest): User => req.user!;

  ui.get('/sla', async (req, reply) => {
    const q = parseSlaQuery(req.query as Input);
    const [rows, groups] = await Promise.all([
      slaReport(db, U(req).orgId, q.from, q.to, { group: q.group, target: q.target }),
      db.query(
        `SELECT DISTINCT group_name FROM checks WHERE org_id = $1 AND group_name IS NOT NULL ORDER BY 1`,
        [U(req).orgId],
      ),
    ]);
    return page(reply, slaPage(U(req), { q, rows, groups: groups.rows.map((g) => g.group_name) }));
  });
  ui.get('/sla.csv', async (req, reply) => {
    const q = parseSlaQuery(req.query as Input);
    const rows = await slaReport(db, U(req).orgId, q.from, q.to, {
      group: q.group,
      target: q.target,
    });
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="sla-${q.month}.csv"`)
      .send(slaCsv(rows, q.month, q.target));
  });

  const data = async (req: FastifyRequest, flash?: string) => {
    const org = U(req).orgId;
    const [pages, comps, checks, incidents, subs] = await Promise.all([
      db.query<AdminPage>(
        'SELECT id, slug, title, description, banner, published, custom_domain, accent, footer, home_url, (logo_type IS NOT NULL) AS has_logo FROM status_pages WHERE org_id = $1 ORDER BY title',
        [org],
      ),
      db.query<AdminComponent>(
        `SELECT c.page_id, c.check_id, c.label, c.position, k.name AS check_name FROM status_page_components c JOIN status_pages p ON p.id = c.page_id JOIN checks k ON k.id = c.check_id
                WHERE p.org_id = $1 ORDER BY c.position, c.label`,
        [org],
      ),
      db.query<Pick<CheckRow, 'id' | 'name'>>(
        'SELECT id, name FROM checks WHERE org_id = $1 ORDER BY name',
        [org],
      ),
      db.query<AdminIncident>(
        `SELECT i.id, i.page_id, i.title, i.impact, i.status, i.created_at, i.resolved_at,
                       COALESCE((SELECT jsonb_agg(jsonb_build_object('status', u.status, 'body', u.body, 'at', u.created_at) ORDER BY u.created_at DESC, u.id DESC) FROM status_incident_updates u WHERE u.incident_id = i.id), '[]'::jsonb) AS updates
                FROM status_incidents i JOIN status_pages p ON p.id = i.page_id WHERE p.org_id = $1 AND (i.resolved_at IS NULL OR i.resolved_at > now() - interval '30 days') ORDER BY i.created_at DESC`,
        [org],
      ),
      db.query<AdminSubscriber>(
        `SELECT s.id, s.page_id, s.kind, s.target, s.confirmed, s.last_error FROM status_subscribers s JOIN status_pages p ON p.id = s.page_id WHERE p.org_id = $1 ORDER BY s.created_at`,
        [org],
      ),
    ]);
    const channels = (
      await db.query<Pick<AlertChannelRow, 'id' | 'name' | 'kind'>>(
        'SELECT id, name, kind FROM alert_channels WHERE org_id = $1 AND enabled ORDER BY name',
        [org],
      )
    ).rows;
    const picked = (
      await db.query<StatusPageChannelRow>(
        'SELECT pc.page_id, pc.channel_id FROM status_page_channels pc JOIN status_pages p ON p.id = pc.page_id WHERE p.org_id = $1',
        [org],
      )
    ).rows;
    return {
      pages: pages.rows,
      comps: comps.rows,
      checks: checks.rows,
      incidents: incidents.rows,
      subs: subs.rows,
      channels,
      picked,
      base: baseUrlFor(cfg, req),
      flash,
    };
  };
  const show = async (req: FastifyRequest, reply: FastifyReply, flash?: string, code = 200) =>
    page(reply.code(code), statusAdminPage(U(req), await data(req, flash)));
  const own = async (req: FastifyRequest) => {
    const id = param(req, 'id');
    return isUuid(id)
      ? (
          await db.query('SELECT id FROM status_pages WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
  };

  ui.get('/status-pages', async (req, reply) => show(req, reply));
  ui.post('/status-pages', async (req, reply) => {
    const b = req.body as Input;
    const title = String(b.title ?? '')
        .trim()
        .slice(0, 80),
      slug = String(b.slug ?? '')
        .trim()
        .toLowerCase();
    if (!title || !/^[a-z0-9][a-z0-9-]{1,48}$/.test(slug))
      return show(
        req,
        reply,
        'Give it a title and a URL name of 2 to 49 lowercase letters, digits or dashes.',
        400,
      );
    try {
      await db.query('INSERT INTO status_pages (org_id, slug, title) VALUES ($1,$2,$3)', [
        U(req).orgId,
        slug,
        title,
      ]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return show(req, reply, 'That URL name is taken. Pick another.', 400);
      throw e;
    }
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id', async (req, reply) => {
    const p = await own(req);
    if (!p) return reply.redirect('/status-pages');
    const b = req.body as Input;
    const title = String(b.title ?? '')
      .trim()
      .slice(0, 80);
    if (!title) return show(req, reply, 'A status page needs a title.', 400);
    let brand: ReturnType<typeof readBranding>;
    try {
      brand = readBranding({ ...b, accent: b.accent_off === 'on' ? '' : b.accent });
    } catch (e) {
      if (e instanceof ManageError) return show(req, reply, e.message, 400);
      throw e;
    }
    const logo = parseLogo(b.logo_data);
    if (logo === 'bad')
      return show(req, reply, 'The logo must be a PNG or JPEG image of at most 150 KB.', 400);
    try {
      await db.query(
        'UPDATE status_pages SET title = $2, description = $3, banner = $4, published = $5, custom_domain = $6, accent = $7, footer = $8, home_url = $9 WHERE id = $1',
        [
          p.id,
          title,
          String(b.description ?? '')
            .trim()
            .slice(0, 200),
          String(b.banner ?? '')
            .trim()
            .slice(0, 300),
          b.published === 'on',
          brand.customDomain,
          brand.accent,
          brand.footer,
          brand.homeUrl,
        ],
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return show(req, reply, 'That domain already belongs to another status page.', 400);
      throw e;
    }
    if (logo)
      await db.query('UPDATE status_pages SET logo = $2, logo_type = $3 WHERE id = $1', [
        p.id,
        logo.bytes,
        logo.type,
      ]);
    else if (b.logo_remove === 'on')
      await db.query('UPDATE status_pages SET logo = NULL, logo_type = NULL WHERE id = $1', [p.id]);
    const picked = (Array.isArray(b.channels) ? b.channels : b.channels ? [b.channels] : [])
      .map(String)
      .filter(isUuid);
    await db.query('DELETE FROM status_page_channels WHERE page_id = $1', [p.id]);
    for (const c of picked)
      await db.query(
        'INSERT INTO status_page_channels (page_id, channel_id) SELECT $1, id FROM alert_channels WHERE id = $2 AND org_id = $3 ON CONFLICT DO NOTHING',
        [p.id, c, U(req).orgId],
      );
    clearStatusCache();
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/incidents', async (req, reply) => {
    const p = await own(req);
    if (!p) return reply.redirect('/status-pages');
    const b = req.body as Input;
    const title = String(b.title ?? '')
        .trim()
        .slice(0, 120),
      body = String(b.body ?? '')
        .trim()
        .slice(0, 1000);
    const impact = ['none', 'minor', 'major'].includes(String(b.impact))
      ? String(b.impact)
      : 'minor';
    if (!title || !body)
      return show(req, reply, 'An incident needs a title and a first update.', 400);
    const id = (
      await db.query(
        `INSERT INTO status_incidents (page_id, title, impact, status, created_by) VALUES ($1,$2,$3,'investigating',$4) RETURNING id`,
        [p.id, title, impact, U(req).name],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO status_incident_updates (incident_id, status, body, created_by) VALUES ($1,'investigating',$2,$3)`,
      [id, body, U(req).name],
    );
    clearStatusCache();
    if (notify)
      void notifySubscribers(db, notify, p.id, {
        type: 'incident_created',
        title,
        status: 'investigating',
        impact,
        body,
      }).catch(() => undefined);
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/incidents/:iid/update', async (req, reply) => {
    const p = await own(req);
    const iid = param(req, 'iid');
    const b = req.body as Input;
    const status = String(b.status ?? ''),
      body = String(b.body ?? '')
        .trim()
        .slice(0, 1000);
    if (
      !p ||
      !isUuid(iid) ||
      !['investigating', 'identified', 'monitoring', 'resolved'].includes(status) ||
      !body
    )
      return show(req, reply, 'Choose a status and write the update.', 400);
    const inc = (
      await db.query(
        'SELECT id FROM status_incidents WHERE id = $1 AND page_id = $2 AND resolved_at IS NULL',
        [iid, p.id],
      )
    ).rows[0];
    if (!inc) return reply.redirect('/status-pages');
    await db.query(
      'INSERT INTO status_incident_updates (incident_id, status, body, created_by) VALUES ($1,$2,$3,$4)',
      [iid, status, body, U(req).name],
    );
    await db.query(
      "UPDATE status_incidents SET status = $2, resolved_at = CASE WHEN $2 = 'resolved' THEN now() ELSE NULL END WHERE id = $1",
      [iid, status],
    );
    clearStatusCache();
    if (notify) {
      const inc = (
        await db.query('SELECT title, impact FROM status_incidents WHERE id = $1', [iid])
      ).rows[0];
      if (inc)
        void notifySubscribers(db, notify, p.id, {
          type: status === 'resolved' ? 'incident_resolved' : 'incident_updated',
          title: inc.title,
          status,
          impact: inc.impact,
          body,
        }).catch(() => undefined);
    }
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/subscribers/webhook', async (req, reply) => {
    const p = await own(req);
    if (!p) return reply.redirect('/status-pages');
    const url = String((req.body as Input).url ?? '').trim();
    let ok = false;
    try {
      ok = ['http:', 'https:'].includes(new URL(url).protocol);
    } catch {
      ok = false;
    }
    if (!ok || url.length > 500)
      return show(req, reply, 'A webhook subscriber needs a full http(s) URL.', 400);
    await db.query(
      `INSERT INTO status_subscribers (page_id, kind, target, confirmed, confirm_token, unsub_token, confirmed_at) VALUES ($1,'webhook',$2,true,'-',$3, now()) ON CONFLICT DO NOTHING`,
      [p.id, url, newSubscriberToken()],
    );
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/subscribers/:sid/delete', async (req, reply) => {
    const p = await own(req);
    const sid = param(req, 'sid');
    if (p && isUuid(sid))
      await db.query('DELETE FROM status_subscribers WHERE id = $1 AND page_id = $2', [sid, p.id]);
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/components', async (req, reply) => {
    const p = await own(req);
    if (!p) return reply.redirect('/status-pages');
    const b = req.body as Input;
    const cid = String(b.check_id ?? '');
    const c = isUuid(cid)
      ? (
          await db.query('SELECT id, name FROM checks WHERE id = $1 AND org_id = $2', [
            cid,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined; // only this team's checks
    if (!c) return show(req, reply, 'Pick one of your checks.', 400);
    await db.query(
      `INSERT INTO status_page_components (page_id, check_id, label, position) VALUES ($1,$2,$3,(SELECT COALESCE(max(position), 0) + 1 FROM status_page_components WHERE page_id = $1))
                    ON CONFLICT (page_id, check_id) DO NOTHING`,
      [
        p.id,
        c.id,
        String(b.label ?? '')
          .trim()
          .slice(0, 80) || c.name,
      ],
    );
    clearStatusCache();
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/components/:cid', async (req, reply) => {
    const p = await own(req);
    const cid = param(req, 'cid');
    const b = req.body as Input;
    if (p && isUuid(cid) && String(b.label ?? '').trim())
      await db.query(
        'UPDATE status_page_components SET label = $3, position = $4 WHERE page_id = $1 AND check_id = $2',
        [
          p.id,
          cid,
          String(b.label).trim().slice(0, 80),
          Number.isInteger(Number(b.position)) ? Number(b.position) : 0,
        ],
      );
    clearStatusCache();
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/components/:cid/delete', async (req, reply) => {
    const p = await own(req);
    const cid = param(req, 'cid');
    if (p && isUuid(cid))
      await db.query('DELETE FROM status_page_components WHERE page_id = $1 AND check_id = $2', [
        p.id,
        cid,
      ]);
    clearStatusCache();
    return reply.redirect('/status-pages');
  });
  ui.post('/status-pages/:id/delete', async (req, reply) => {
    const p = await own(req);
    if (p) await db.query('DELETE FROM status_pages WHERE id = $1', [p.id]);
    clearStatusCache();
    return reply.redirect('/status-pages');
  });
}
