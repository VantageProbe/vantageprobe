import type { FastifyRequest } from 'fastify';
import type { User } from './auth';
import { can } from './permissions';
import { dot, html, layout, raw, when } from './views';
import { formFoot, head } from './pages.kit';
import type { UiKit } from './uikit';
import { param } from './input';
import { MEASURES, SOURCES, type Source } from './explore';
import { fmtValue } from './explorepage';
import {
  conditionText,
  deleteMeasureAlert,
  describeQuery,
  getMeasureAlert,
  listMeasureAlerts,
  MeasureAlertError,
  readAlert,
  readingsOf,
  readingText,
  saveMeasureAlert,
  SEVERITIES,
  WINDOWS,
  type MeasureAlert,
  type MeasureAlertView,
} from './measurealerts';

/**
 * The pages for alerts on a measure or a network: a list on the Alerts page, and one form that Explore's "Alert on this" and a
 * network's "Alert when loss starts here" fill in.
 */

type Form = Omit<MeasureAlert, 'id' | 'org_id' | 'created_by' | 'last_eval' | 'last_error'> & {
  id?: string;
};

const unitOf = (query: string) => MEASURES[new URLSearchParams(query).get('measure') ?? '']?.unit;
const unitWord: Record<string, string> = { ms: 'ms', pct: '%', count: '', score: '' };

/** The section on the Alerts page. */
export function measureAlertsSection(u: User, list: MeasureAlertView[]) {
  const canEdit = can(u, 'alerts.edit');
  const row = (a: MeasureAlertView) => {
    const firing = a.firing ?? [];
    const state = !a.enabled ? 'off' : firing.length ? 'bad' : a.last_error ? 'warn' : 'ok';
    const told = firing.length
      ? html`<b>Firing</b> for ${firing
          .slice(0, 3)
          .map((f) => readingText(a, { key: f.key, label: f.label, value: f.value ?? 0 }))
          .join(
            '; ',
          )}${firing.length > 3 ? ` and ${firing.length - 3} more` : ''} <span class="mut">since ${when(firing[0].since)}</span>`
      : !a.enabled
        ? html`<span class="mut">Off</span>`
        : a.last_error
          ? html`<span class="mut">Could not read: ${a.last_error}</span>`
          : html`<span class="mut">Within the limit${a.last_eval ? html` · looked ${when(a.last_eval)}` : ''}</span>`;
    return html`<tr><td>${dot(state)}</td><td><b>${canEdit ? html`<a href="/alerts/measures/${a.id}">${a.name}</a>` : a.name}</b><div class="mut small">${conditionText(a)}</div></td>
      <td>${told}</td><td class="mut small">${a.channel_name ? `tell ${a.channel_name}` : 'record events only'}</td></tr>`;
  };
  return html`<h2 id="measure-alerts" style="display:flex;align-items:center;gap:10px">Alerts on a measure or a network <span class="mut">${list.length}</span>${
    canEdit && list.length
      ? html`<a class="btn sm" style="margin-left:auto" href="/alerts/measures/new">New</a>`
      : ''
  }</h2>
    ${
      list.length
        ? html`<div class="card flush"><div class="tscroll"><table class="rules"><thead><tr><th></th><th>Alert</th><th>Now</th><th>Tells</th></tr></thead><tbody>${list.map(row)}</tbody></table></div></div>`
        : html`<div class="card"><div class="empty"><b>None yet</b>Watch any number from Explore (a site’s p95, a page’s LCP, a device group’s app response) or loss starting at one network across your checks.${
            canEdit
              ? html` <a href="/alerts/measures/new">Add one</a>, or press <b>Alert on this</b> in <a href="/explore">Explore</a>.`
              : ''
          }</div></div>`
    }`;
}

export interface MeasureFormData {
  form: Form;
  channels: Array<{ id: string; name: string; kind: string }>;
  error?: string;
  /** What the question reads now, to set a limit by. */
  now?: Array<{ label: string; value: string }>;
  asnName?: string | null;
}

export function measureAlertForm(u: User, d: MeasureFormData): string {
  const f = d.form;
  const editing = !!f.id;
  const sel = (a: unknown, b: unknown) => (String(a) === String(b) ? raw('selected') : '');
  const unit = unitOf(f.query);
  const measureOptions = (Object.keys(SOURCES) as Source[]).map(
    (s) =>
      html`<optgroup label="${SOURCES[s].label}">${Object.entries(MEASURES)
        .filter(([, m]) => m.source === s)
        .map(
          ([id, m]) =>
            html`<option value="${id}" ${sel(new URLSearchParams(f.query).get('measure'), id)}>${m.label}</option>`,
        )}</optgroup>`,
  );
  const exploreLink = `/explore?${f.query}&range=1h`;
  return layout(
    editing ? `Edit ${f.name}` : 'New alert on a measure',
    u,
    '/alerts',
    html`
    ${head(editing ? f.name : 'New alert on a measure or a network', 'Checked about once a minute over a recent period. You are told once when it goes over, and once when it comes back.')}
    ${d.error ? html`<div class="err">${d.error}</div>` : ''}
    <form method="post" action="${editing ? `/alerts/measures/${f.id}` : '/alerts/measures'}" class="card ruleform" id="mform">
      <h2 style="margin-top:0">What it is</h2>
      <div class="row"><div><label>Name</label><input type="text" name="name" required maxlength="120" value="${f.name}" placeholder="${f.kind === 'network' ? 'Provider loss' : 'Checkout slow in a region'}"></div>
      <div><label>Watches</label><div class="seg" role="radiogroup" aria-label="Watches">
        <label class="chk"><input type="radio" name="kind" value="measure" ${f.kind === 'measure' ? raw('checked') : ''}> A measure from Explore</label>
        <label class="chk"><input type="radio" name="kind" value="network" ${f.kind === 'network' ? raw('checked') : ''}> Loss starting at a network</label></div></div></div>

      <div data-kind="measure">
        <h2>The question</h2>
        ${
          f.query
            ? html`<p class="mqsays"><b>${describeQuery(f.query)}</b> · <a href="${exploreLink}">Change it in Explore</a></p><input type="hidden" name="query" value="${f.query}">`
            : html`<div class="row"><div><label>Measure <small>(for a split or filters, ask in <a href="/explore">Explore</a> and press Alert on this)</small></label><select name="measure">${measureOptions}</select></div></div>`
        }
        ${
          d.now?.length
            ? html`<p class="mut small">Over the last hour it read ${d.now
                .slice(0, 6)
                .map((n) => (n.label ? `${n.label} ${n.value}` : n.value))
                .join(', ')}${d.now.length > 6 ? `, and ${d.now.length - 6} more` : ''}.</p>`
            : ''
        }
        <div class="row"><div><label>It counts as a problem when it is</label><select name="op"><option value="above" ${sel(f.op, 'above')}>Above</option><option value="below" ${sel(f.op, 'below')}>Below</option></select></div>
        <div><label>Limit ${unit && unitWord[unit] ? html`<small>(${unitWord[unit]})</small>` : ''}</label><input type="number" name="threshold" step="any" value="${f.kind === 'measure' && Number.isFinite(f.threshold) ? f.threshold : ''}" data-kind-required="measure"></div>
        <div><label>Only judge a ${new URLSearchParams(f.query).get('by') && new URLSearchParams(f.query).get('by') !== 'none' ? 'group' : 'period'} with at least <small>(runs, visits, samples or minutes)</small></label><input type="number" name="min_samples" min="1" max="100000" value="${f.min_samples}"></div></div>
        ${
          new URLSearchParams(f.query).get('by') &&
          new URLSearchParams(f.query).get('by') !== 'none'
            ? html`<p class="mut small">The question is split, so each group is judged on its own and alerts on its own.</p>`
            : ''
        }
      </div>

      <div data-kind="network">
        <h2>The network</h2>
        <div class="row"><div><label>Network <small>(an AS number; empty for any one network)</small></label><input type="text" name="asn" inputmode="numeric" maxlength="12" value="${f.asn ?? ''}" placeholder="any network">${d.asnName ? html`<div class="hint">${d.asnName}</div>` : ''}</div>
        <div><label>When path loss starts there on at least this many checks</label><input type="number" name="threshold" min="1" max="1000" value="${f.kind === 'network' ? f.threshold : 3}" data-kind-required="network"></div></div>
        <p class="mut small">A check’s loss “starts” at the first router on its path that loses packets and keeps losing them to the end. Several checks starting at one network at once points at that provider rather than at your services.</p>
      </div>

      <div class="row"><div><label>Over the last</label><select name="window_minutes">${Object.entries(WINDOWS).map(([k, l]) => html`<option value="${k}" ${sel(f.window_minutes, k)}>${l}</option>`)}</select></div>
      <div><label>Severity</label><select name="severity">${SEVERITIES.map((s) => html`<option value="${s}" ${sel(f.severity, s)}>${s.charAt(0).toUpperCase() + s.slice(1)}</option>`)}</select></div>
      <div><label>Tell</label><select name="channel_id"><option value="">Nobody (record events only)</option>${d.channels.map((c) => html`<option value="${c.id}" ${sel(f.channel_id, c.id)}>${c.name} (${c.kind})</option>`)}</select></div></div>
      ${formFoot({
        toggle: {
          name: 'enabled',
          on: f.enabled,
          label: 'On',
          hint: 'checked about once a minute',
        },
        del: editing
          ? {
              action: `/alerts/measures/${f.id}/delete`,
              title: 'Delete this alert?',
              text: `Delete “${f.name}”? It stops watching, and nothing more is sent about it.`,
              ok: 'Delete alert',
            }
          : undefined,
        cancel: '/alerts#measure-alerts',
        save: editing ? 'Save changes' : 'Add alert',
      })}
    </form>
    <script>(function(){var f=document.getElementById('mform');function sync(){var k=f.querySelector('input[name=kind]:checked').value;
      f.querySelectorAll('[data-kind]').forEach(function(e){var on=e.getAttribute('data-kind')===k;e.hidden=!on;e.querySelectorAll('input,select').forEach(function(i){i.disabled=!on})});
      f.querySelectorAll('[data-kind-required]').forEach(function(i){i.required=i.getAttribute('data-kind-required')===k})}
      f.addEventListener('change',sync);sync()})();</script>`,
  );
}

const blank = (q: Record<string, unknown>): Form => {
  const kind = q.kind === 'network' ? 'network' : 'measure';
  const asn = Number(String(q.asn ?? '').replace(/^AS/i, '')) || null;
  let query = '';
  if (typeof q.query === 'string' && q.query) query = q.query;
  return {
    name: '',
    kind,
    query,
    op: 'above',
    threshold: Number.NaN,
    window_minutes: 15,
    min_samples: 3,
    asn: kind === 'network' ? asn : null,
    severity: 'warning',
    channel_id: null,
    enabled: true,
  };
};

export function registerMeasureAlerts(k: UiKit): void {
  const { ui, db, page, U } = k;
  const channels = async (org: string) =>
    (
      await db.query<{ id: string; name: string; kind: string }>(
        'SELECT id, name, kind FROM alert_channels WHERE org_id = $1 ORDER BY name',
        [org],
      )
    ).rows;
  const asnName = async (org: string, asn: number | null) =>
    asn
      ? ((
          await db.query<{ org: string }>(
            `SELECT h.org FROM hops h JOIN runs r ON r.uid = h.run_uid WHERE r.org_id = $1 AND h.asn = $2 AND h.org IS NOT NULL AND r.ts > now() - interval '7 days' LIMIT 1`,
            [org, asn],
          )
        ).rows[0]?.org ?? null)
      : null;
  const nowOf = async (org: string, f: Form) => {
    if (f.kind !== 'measure' || !f.query) return undefined;
    try {
      const rs = await readingsOf(db, {
        ...f,
        id: '',
        org_id: org,
        window_minutes: 60,
        min_samples: 1,
        created_by: null,
        last_eval: null,
        last_error: null,
      });
      const unit = unitOf(f.query) ?? 'count';
      return rs.map((r) => ({
        label: r.key ? r.label || r.key : '',
        value: fmtValue(r.value, unit),
      }));
    } catch {
      return undefined;
    }
  };
  const show = async (req: FastifyRequest, form: Form, error?: string) => {
    const org = U(req).orgId;
    const [chs, now, name] = await Promise.all([
      channels(org),
      nowOf(org, form),
      asnName(org, form.asn),
    ]);
    return measureAlertForm(U(req), { form, channels: chs, now, error, asnName: name });
  };
  ui.get('/alerts/measures/new', async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    const f = blank(q);
    if (f.query) {
      try {
        f.query = readAlert({ name: 'x', threshold: 0, query: f.query }).query;
      } catch (e) {
        if (!(e instanceof MeasureAlertError)) throw e;
        return page(reply, await show(req, { ...f, query: '' }, e.message));
      }
    }
    return page(reply, await show(req, f));
  });
  ui.get('/alerts/measures/:id', async (req, reply) => {
    const a = await getMeasureAlert(db, U(req).orgId, param(req, 'id'));
    if (!a) return reply.redirect('/alerts#measure-alerts');
    return page(reply, await show(req, a));
  });
  const save = async (req: FastifyRequest, id?: string) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const u = U(req);
    try {
      const v = readAlert(b);
      await saveMeasureAlert(db, u.orgId, u.name, v, id);
      return null;
    } catch (e) {
      if (!(e instanceof MeasureAlertError)) throw e;
      const f = { ...blank(b), ...pick(b), id };
      return show(req, f, e.message);
    }
  };
  ui.post('/alerts/measures', async (req, reply) => {
    const r = await save(req);
    return r ? page(reply.code(400), r) : reply.redirect('/alerts#measure-alerts');
  });
  ui.post('/alerts/measures/:id', async (req, reply) => {
    const id = param(req, 'id');
    if (!(await getMeasureAlert(db, U(req).orgId, id)))
      return reply.redirect('/alerts#measure-alerts');
    const r = await save(req, id);
    return r ? page(reply.code(400), r) : reply.redirect('/alerts#measure-alerts');
  });
  ui.post('/alerts/measures/:id/delete', async (req, reply) => {
    await deleteMeasureAlert(db, U(req).orgId, param(req, 'id'));
    return reply.redirect('/alerts#measure-alerts');
  });
}

/** What a rejected form keeps, so the person does not type it again. */
function pick(b: Record<string, unknown>): Partial<Form> {
  const s = (v: unknown) =>
    v === undefined || v === null ? '' : String(Array.isArray(v) ? v[0] : v);
  const out: Partial<Form> = {
    name: s(b.name).slice(0, 120),
    op: s(b.op) === 'below' ? 'below' : 'above',
    threshold: Number(s(b.threshold)),
    severity: (SEVERITIES as readonly string[]).includes(s(b.severity))
      ? (s(b.severity) as Form['severity'])
      : 'warning',
    channel_id: s(b.channel_id) || null,
    enabled: !!b.enabled,
  };
  if (WINDOWS[Number(s(b.window_minutes))]) out.window_minutes = Number(s(b.window_minutes));
  if (Number(s(b.min_samples)) >= 1) out.min_samples = Number(s(b.min_samples));
  if (s(b.query)) out.query = s(b.query);
  return out;
}

export { listMeasureAlerts };
