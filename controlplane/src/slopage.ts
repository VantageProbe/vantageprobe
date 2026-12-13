import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sectionTabs } from './pages.kit';
import type { User } from './auth';
import { can } from './permissions';
import type { Db } from './db';
import {
  createSlo,
  deleteSlo,
  listSlos,
  sloStatus,
  SloError,
  type Slo,
  type SloStatus,
} from './slo';
import { html, layout, raw, type Input } from './views';
import type { AlertChannelRow, CheckRow } from './dbtypes';
import { param } from './input';

type Item = Slo & { scope: string; channel_name: string | null; status: SloStatus };
const admin = (u: User) => can(u, 'slos.edit');
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const x = (n: number | null) => (n === null ? '–' : `${n}×`);
const TONE = { healthy: 'ok', 'at risk': 'warn', breached: 'bad', 'no data': 'muted' } as const;

export function slosPage(
  u: User,
  d: {
    items: Item[];
    checks: Pick<CheckRow, 'id' | 'name'>[];
    groups: string[];
    tags: string[];
    channels: Pick<AlertChannelRow, 'id' | 'name'>[];
    flash?: string;
    ok?: string;
  },
) {
  const bar = (s: SloStatus) => {
    const left = s.budget_left_pct ?? 100;
    return html`<div class="budget" role="img" aria-label="${s.budget_left_pct === null ? 'No runs yet' : `${left}% of the error budget left`}"><i class="${s.state === 'breached' ? 'bad' : s.state === 'at risk' ? 'warn' : 'ok'}" style="width:${left}%"></i></div>`;
  };
  return layout(
    'SLOs',
    u,
    '/slos',
    html`
    <div class="head"><div><h1>SLOs</h1><div class="sub">An objective is the share of runs that should pass. The error budget is what it lets fail; burn rate says how fast it is being spent. A fast burn (14.4× over an hour) or a slow one (6× over six hours) alerts.</div></div></div>
    ${sectionTabs(u, '/slos')}
    ${d.flash ? html`<div class="err">${d.flash}</div>` : ''}${d.ok ? html`<div class="note">${d.ok}</div>` : ''}
    ${
      d.items.length
        ? d.items.map(
            (s) => html`<div class="card slo">
      <div class="sp" style="gap:10px;flex-wrap:wrap"><h2 style="margin:0">${s.name}</h2><span class="badge ${TONE[s.status.state]}">${s.status.state}</span>${s.enabled ? '' : html`<span class="badge muted">Off</span>`}
        ${s.status.level !== 'ok' ? html`<span class="badge bad">${s.status.level === 'fast' ? 'Fast burn' : 'Slow burn'}</span>` : ''}
        <span class="mut">${s.scope} · ${s.objective}% over ${s.window_days} days${s.channel_name ? ` · alerts ${s.channel_name}` : ' · no channel'}</span>
        ${admin(u) ? html`<form class="inline" method="post" action="/slos/${s.id}/delete" style="margin-left:auto"><button class="sm dng">Delete</button></form>` : ''}</div>
      <div class="slo-grid">
        <div><div class="big mono">${s.status.sli === null ? '–' : `${s.status.sli}%`}</div><small>over ${s.window_days} days (${s.status.total.toLocaleString('en-US')} runs, ${s.status.bad.toLocaleString('en-US')} failed)</small></div>
        <div>${bar(s.status)}<small>${s.status.budget_left_pct === null ? 'No runs in the window yet' : s.status.budget_left_pct === 0 ? 'Error budget used up' : `${s.status.budget_left_pct}% of the error budget left (${s.status.budget_used_pct}% used)`}</small></div>
        <div class="mono burns"><span title="Last ${s.status.windows.fast} minutes: the short window of the fast alert">${s.status.windows.fast}m ${x(s.status.burn.fast_short)}</span><span title="Last hour">1h ${x(s.status.burn.h1)}</span><span title="Last 6 hours">6h ${x(s.status.burn.h6)}</span><span title="The whole window">${s.window_days}d ${x(s.status.burn.window)}</span><small style="display:block;font-family:inherit">burn rate (1× = on budget)</small></div>
      </div></div>`,
          )
        : html`<div class="card empty"><b>No objectives yet</b>Say what good looks like, such as “checkout passes 99.9% of runs over 30 days”, and get told when the budget is burning too fast.</div>`
    }
    ${
      admin(u)
        ? html`<div class="card"><h2>Add an objective</h2><form method="post" action="/slos"><div class="row">
      <div><label>Name</label><input type="text" name="name" required maxlength="80" placeholder="Checkout availability"></div>
      <div><label>Applies to</label><select name="scope"><option value="">All checks</option>
        <optgroup label="Check">${d.checks.map((c) => html`<option value="check:${c.id}">${c.name}</option>`)}</optgroup>
        ${d.groups.length ? html`<optgroup label="Group">${d.groups.map((g) => html`<option value="group:${g}">${g}</option>`)}</optgroup>` : ''}
        ${d.tags.length ? html`<optgroup label="Tag">${d.tags.map((g) => html`<option value="tag:${g}">${g}</option>`)}</optgroup>` : ''}</select></div></div>
      <div class="row"><div><label>Objective <small>(% of runs that pass)</small></label><input type="number" name="objective" value="99.9" min="1" max="99.999" step="any" required></div>
      <div><label>Window</label><select name="window_days"><option value="7">7 days</option><option value="28">28 days</option><option value="30" selected>30 days</option><option value="90">90 days</option></select></div></div>
      <div class="row"><div><label>Alert to</label><select name="channel_id"><option value="">nobody (show here only)</option>${d.channels.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select></div><div></div></div>
      <p><button class="pri">Add objective</button></p></form></div>`
        : raw('')
    }
    <style>.slo{margin-bottom:14px}.slo-grid{display:grid;grid-template-columns:minmax(160px,1fr) minmax(200px,2fr) minmax(200px,1fr);gap:24px;margin-top:14px;align-items:end}.slo .big{font-size:28px;font-weight:600}.slo small{color:var(--mut);display:block;margin-top:4px}
      .budget{height:10px;border-radius:6px;background:var(--line,#e5e5e5);overflow:hidden}.budget i{display:block;height:100%}.budget i.ok{background:var(--ok,#16a34a)}.budget i.warn{background:var(--warn,#d97706)}.budget i.bad{background:var(--bad,#dc2626)}
      .burns{display:flex;gap:14px;flex-wrap:wrap}.burns small{flex-basis:100%}@media(max-width:800px){.slo-grid{grid-template-columns:1fr}}</style>`,
  );
}

export function registerSlos(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const data = async (req: FastifyRequest, o: { flash?: string; ok?: string } = {}) => {
    const org = U(req).orgId;
    const items: Item[] = [];
    for (const s of await listSlos(db, org)) items.push({ ...s, status: await sloStatus(db, s) });
    const [checks, groups, tags, channels] = await Promise.all([
      db.query('SELECT id, name FROM checks WHERE org_id = $1 ORDER BY name', [org]),
      db.query(
        `SELECT DISTINCT group_name FROM checks WHERE org_id = $1 AND group_name IS NOT NULL ORDER BY 1`,
        [org],
      ),
      db.query(`SELECT DISTINCT unnest(tags) AS t FROM checks WHERE org_id = $1 ORDER BY 1`, [org]),
      db.query('SELECT id, name FROM alert_channels WHERE org_id = $1 ORDER BY name', [org]),
    ]);
    return {
      items,
      checks: checks.rows,
      groups: groups.rows.map((r) => r.group_name as string),
      tags: tags.rows.map((r) => r.t as string),
      channels: channels.rows,
      ...o,
    };
  };
  ui.get('/slos', async (req, reply) =>
    page(reply, slosPage(U(req), await data(req, { ok: String((req.query as Input).ok ?? '') }))),
  );
  ui.post('/slos', async (req, reply) => {
    const b = req.body as Input;
    const [kind, ...rest] = String(b.scope ?? '').split(':');
    const val = rest.join(':');
    try {
      await createSlo(
        db,
        U(req).orgId,
        {
          ...b,
          check_id: kind === 'check' ? val : null,
          group_name: kind === 'group' ? val : null,
          tag: kind === 'tag' ? val : null,
        },
        U(req).name,
      );
      return reply.redirect(`/slos?ok=${encodeURIComponent('Objective added.')}`);
    } catch (e) {
      if (e instanceof SloError)
        return page(reply.code(400), slosPage(U(req), await data(req, { flash: e.message })));
      throw e;
    }
  });
  ui.post('/slos/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id)) await deleteSlo(db, U(req).orgId, id);
    return reply.redirect('/slos');
  });
}
