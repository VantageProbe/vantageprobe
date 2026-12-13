import type { User } from '../auth';
import { settingsTabs } from '../pages.kit';
import type { Db } from '../db';
import type { Change } from '../auditsnap';
import { html, layout, raw, when } from '../views';
import type { Input } from '../views';
import type { AuditLogRow } from '../dbtypes';

// ---- reading the log ----

const PAGE = 100;
const RANGES: Record<string, number> = {
  '1h': 3600e3,
  '24h': 86400e3,
  '7d': 7 * 86400e3,
  '30d': 30 * 86400e3,
  '90d': 90 * 86400e3,
};
const ACTION_GROUPS = [
  'check',
  'agent',
  'alert',
  'alert_channel',
  'alert_rule',
  'maintenance',
  'slo',
  'status_page',
  'tests',
  'member',
  'user',
  'role',
  'team',
  'api_token',
  'secret',
  'variable',
  'environment',
  'endpoint',
  'login',
  'scim',
  'two_factor',
  'password',
];
const RESOURCES = [
  'check',
  'agent',
  'alert_channel',
  'alert_rule',
  'maintenance',
  'slo',
  'status_page',
  'endpoint_test',
  'member',
  'user',
  'role',
  'team',
  'api_token',
  'secret',
  'variable',
  'environment',
];

/** The filters of the audit pages, exports and API as one WHERE clause. Everything typed goes in as a parameter. */
export function auditFilter(
  u: { orgId: string; superadmin?: boolean },
  q: Input,
): { where: string; args: unknown[] } {
  const where: string[] = [];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    where.push(sql.replace('?', `$${args.length}`));
  };
  if (!(u.superadmin && q.scope === 'all')) add('org_id = ?', u.orgId);
  if (q.actor) add('actor = ?', String(q.actor));
  if (q.actor_type) add('actor_type = ?', String(q.actor_type));
  if (q.action) add("action LIKE ? ESCAPE '\\'", `${String(q.action).replace(/[%_\\]/g, '\\$&')}%`);
  if (q.resource_type) add('resource_type = ?', String(q.resource_type));
  if (q.resource_id) add('resource_id = ?', String(q.resource_id));
  if (q.outcome) add('outcome = ?', String(q.outcome));
  const range = RANGES[String(q.range ?? '')];
  if (range) add('ts > ?', new Date(Date.now() - range));
  if (q.from && !Number.isNaN(Date.parse(String(q.from)))) add('ts >= ?', new Date(String(q.from)));
  if (q.to && !Number.isNaN(Date.parse(String(q.to)))) add('ts <= ?', new Date(String(q.to)));
  if (q.q) {
    const like = `%${String(q.q).replace(/[%_\\]/g, '\\$&')}%`;
    args.push(like);
    const n = args.length;
    where.push(
      `(target ILIKE $${n} ESCAPE '\\' OR detail ILIKE $${n} ESCAPE '\\' OR resource_name ILIKE $${n} ESCAPE '\\' OR actor ILIKE $${n} ESCAPE '\\' OR action ILIKE $${n} ESCAPE '\\' OR changes::text ILIKE $${n} ESCAPE '\\')`,
    );
  }
  if (/^\d+$/.test(String(q.before ?? ''))) add('id < ?', Number(q.before));
  if (/^\d+$/.test(String(q.after ?? ''))) add('id > ?', Number(q.after));
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export async function auditRows(
  db: Db,
  u: User,
  q: Input,
): Promise<{ rows: AuditLogRow[]; more: boolean }> {
  const f = auditFilter(u, { range: '7d', ...q });
  const r = await db.query<AuditLogRow>(
    `SELECT * FROM audit_log ${f.where} ORDER BY id DESC LIMIT ${PAGE + 1}`,
    f.args,
  );
  return { rows: r.rows.slice(0, PAGE), more: r.rows.length > PAGE };
}

const nice = (v: string) => {
  const t = v.replace(/_/g, ' ');
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const label = (action: string) => {
  const t = action.replace(/_/g, ' ').replace('.', ' · ');
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const show = (v: unknown): string =>
  v === null || v === undefined ? '–' : typeof v === 'string' ? v : JSON.stringify(v);
const short = (v: unknown, n = 40): string => {
  const s = show(v);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const summary = (r: AuditLogRow): string => {
  const ch = (r.changes ?? []) as Change[];
  if (r.outcome === 'denied') return 'Not allowed';
  if (r.action.endsWith('.create') && r.after)
    return `Created${ch.length ? ` (${ch.length} fields)` : ''}`;
  if (r.action.endsWith('.delete') && r.before && !r.after) return 'Deleted';
  if (!ch.length) return r.detail ?? '';
  return (
    ch
      .slice(0, 2)
      .map((c) => `${c.field}: ${short(c.from, 24)} → ${short(c.to, 24)}`)
      .join('; ') + (ch.length > 2 ? ` (+${ch.length - 2} more)` : '')
  );
};
export const compactChangesOf = (r: Pick<AuditLogRow, 'changes'>): string =>
  ((r.changes ?? []) as Change[])
    .map((c) => `${c.field}: ${short(c.from, 80)} -> ${short(c.to, 80)}`)
    .join('; ');

const OUTCOME_TONE: Record<string, string> = { success: 'ok', denied: 'bad', failed: 'warn' };
const resourceLink = (r: AuditLogRow): string | null => {
  if (!r.resource_id || !r.resource_type || r.action.endsWith('.delete')) return null;
  const base: Record<string, string> = {
    check: '/checks/',
    agent: '/agents',
    alert_rule: '/alerts',
    alert_channel: '/alerts',
    status_page: '/status-pages/',
    maintenance: '/maintenance',
    slo: '/slos',
    endpoint_test: '/endpoints/tests/',
  };
  const b = base[r.resource_type];
  return b ? (b.endsWith('/') ? `${b}${r.resource_id}` : b) : null;
};

export function auditPage(
  u: User,
  d: { rows: AuditLogRow[]; more: boolean; q: Input; actors: string[]; verify?: boolean },
): string {
  const { rows, more } = d;
  const q: Input = { range: '7d', ...d.q };
  const link = (extra: Input) =>
    '/audit?' +
    new URLSearchParams(
      Object.entries({ ...d.q, ...extra })
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => [k, String(v)]),
    ).toString();
  const qs = new URLSearchParams(
    Object.entries(d.q)
      .filter(([k, v]) => v && k !== 'before')
      .map(([k, v]) => [k, String(v)]),
  ).toString();
  const opt = (name: string, v: string, text = nice(v)) =>
    html`<option value="${v}" ${q[name] === v ? raw('selected') : ''}>${text}</option>`;
  return layout(
    'Audit log',
    u,
    '/audit',
    html`
    <div class="head"><div><h1>Audit log</h1><div class="sub">Who did what to which thing, what changed field by field, from where, and whether it was allowed. Passwords, tokens and secret values are never recorded. Every event is chained to the one before it, so tampering shows.</div></div>
      <div class="right"><a class="btn" href="/audit.csv${qs ? `?${qs}` : ''}">Download CSV</a><a class="btn" href="/audit.json${qs ? `?${qs}` : ''}">Download JSON</a><a class="btn" href="/audit.cef${qs ? `?${qs}` : ''}">Download CEF</a><button class="btn" id="verify" type="button">Verify integrity</button></div></div>
    ${settingsTabs(u, 'audit')}
    <div id="verified" class="livebar" role="status" hidden></div>
    <details class="anchor-check"><summary>Check an anchor kept outside VantageProbe</summary><form id="anchorform" class="afrow"><label>Event<input name="id" inputmode="numeric" placeholder="1234" required></label><label class="grow">Hash<input name="hash" placeholder="64 hex characters" pattern="[0-9a-fA-F]{64}" required></label><button class="btn">Check</button></form></details>
    <form method="get" action="/audit" class="card audit-filter">
      <div class="afrow">
        <label>Period<select name="range"><option value="">Custom</option>${Object.keys(RANGES).map((k) => opt('range', k, { '1h': 'Last hour', '24h': 'Last 24 hours', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days' }[k]!))}</select></label>
        <label>From<input type="datetime-local" name="from" value="${q.from ?? ''}"></label><label>To<input type="datetime-local" name="to" value="${q.to ?? ''}"></label>
        <label>Who<input type="text" name="actor" list="actors" value="${q.actor ?? ''}" placeholder="Anyone"><datalist id="actors">${d.actors.map((a) => html`<option value="${a}">`)}</datalist></label>
        <label>Kind of actor<select name="actor_type"><option value="">Any</option>${['user', 'token', 'scim', 'sso', 'system', 'anonymous'].map((x) => opt('actor_type', x))}</select></label></div>
      <div class="afrow">
        <label>Action<select name="action"><option value="">Any</option>${ACTION_GROUPS.map((x) => opt('action', x))}</select></label>
        <label>Thing<select name="resource_type"><option value="">Any</option>${RESOURCES.map((x) => opt('resource_type', x))}</select></label>
        <label>Outcome<select name="outcome"><option value="">Any</option>${['success', 'denied', 'failed'].map((x) => opt('outcome', x))}</select></label>
        <label class="grow">Search<input type="search" name="q" value="${q.q ?? ''}" placeholder="A name, a field, a value…"></label>
        ${u.superadmin ? html`<label class="chk"><input type="checkbox" name="scope" value="all" ${q.scope === 'all' ? raw('checked') : ''}> All teams</label>` : ''}
        <button class="pri">Apply</button><a class="btn" href="/audit">Reset</a></div></form>
    <div class="card flush">${
      rows.length
        ? html`<table class="tbl audit-tbl"><thead><tr><th style="padding-left:18px">When</th><th>Who</th><th>What</th><th>Thing</th><th>Change</th><th>Outcome</th>${q.scope === 'all' ? html`<th>Team</th>` : ''}</tr></thead><tbody>
      ${rows.map(
        (
          r,
        ) => html`<tr class="audit-row" data-href="/audit/${r.id}"><td style="padding-left:18px;white-space:nowrap"><a href="/audit/${r.id}" title="${new Date(r.ts).toISOString()}">${when(r.ts)}</a></td>
        <td>${r.actor}<div class="mut">${r.actor_type}${r.ip ? ` · ${r.ip}` : ''}</div></td><td><span class="chip" title="${r.action}">${label(r.action)}</span></td>
        <td>${r.resource_name ?? r.target ?? ''}<div class="mut">${r.resource_type ? label(r.resource_type) : ''}</div></td><td class="mut" style="max-width:360px">${summary(r)}</td>
        <td><span class="badge ${OUTCOME_TONE[r.outcome] ?? 'muted'}">${nice(r.outcome)}</span></td>${q.scope === 'all' ? html`<td>${r.org_name ?? ''}</td>` : ''}</tr>`,
      )}</tbody></table>`
        : html`<div class="empty"><b>No events match</b>Try a longer period or fewer filters. Changes to checks, agents, alerts, tests, roles and people appear here.</div>`
    }</div>
    ${more ? html`<p><a class="btn" href="${link({ before: rows[rows.length - 1].id })}">Older events</a></p>` : ''}
    <style>.audit-filter{display:grid;gap:10px}.afrow{display:flex;gap:10px 14px;flex-wrap:wrap;align-items:end}.afrow label{display:grid;gap:4px;font-size:12.5px;margin:0}.afrow label.grow{flex:1;min-width:200px}.afrow label.chk{display:flex;align-items:center;gap:6px}.afrow select,.afrow input{width:auto;min-width:130px}.afrow label.grow input{width:100%}.afrow label.chk input{min-width:0;width:auto}.afrow label.chk{padding-bottom:8px}.audit-row{cursor:pointer}.audit-row:hover{background:var(--sub)}.audit-tbl td{vertical-align:top}.livebar{margin:0 0 14px;padding:10px 14px;border:1px solid var(--line);border-radius:10px;background:var(--panel)}.livebar.bad{border-color:var(--bad);color:var(--bad)}.livebar[hidden]{display:none}.anchor-check{margin:0 0 14px;font-size:13px}.anchor-check summary{cursor:pointer;color:var(--mut)}.anchor-check form{margin-top:8px}</style>
    <script>(function(){document.querySelectorAll('.audit-row').forEach(function(r){r.addEventListener('click',function(e){if(e.target.closest('a'))return;location.href=r.dataset.href})});
    var b=document.getElementById('verify'),o=document.getElementById('verified'),af=document.getElementById('anchorform');
    function ago(t){var s=Math.round((Date.now()-Date.parse(t))/1000);return s<90?s+' s ago':s<5400?Math.round(s/60)+' min ago':Math.round(s/3600)+' h ago'}
    function show(j){o.hidden=false;o.className='livebar'+(j.ok?'':' bad');var t;
      if(j.error)t=j.error+'.';
      else if(!j.ok)t='The chain is broken at event #'+j.brokenAt.id+': '+j.brokenAt.reason+'.';
      else if(j.anchor)t='The anchor holds: event #'+j.anchor.id+' still has the hash kept for it, and the '+j.checked.toLocaleString()+' events after it follow from it unchanged.';
      else t='Verified: '+j.checked.toLocaleString()+' events, none changed or removed since '+(j.since?('#'+j.since):'the start')+'. Head of the chain: event #'+(j.headId||'–')+', '+(j.head||'none')+'. Keep this pair somewhere else (or stream it, AUDIT_STREAM_URL) to prove later that nothing up to it was changed or removed.';
      if(j.stream){var s=j.stream;t+=' Streaming to '+s.to+': '+(s.last_error?('failing since '+ago(s.failing_since)+' ('+s.last_error+'), '+s.behind.toLocaleString()+' events waiting'):(s.behind?s.behind.toLocaleString()+' events waiting':'up to date'))+(s.last_anchor?('; last anchor event #'+s.last_anchor.id+' '+ago(s.last_anchor.at)):'')+'.'}
      o.textContent=t}
    function run(q){b.disabled=true;o.hidden=false;o.className='livebar';o.textContent='Checking every event…';fetch('/audit/verify'+q,{credentials:'same-origin'}).then(function(r){return r.json()}).then(show).catch(function(){o.className='livebar bad';o.textContent='Could not verify.'}).then(function(){b.disabled=false})}
    b.addEventListener('click',function(){run('')});
    af.addEventListener('submit',function(e){e.preventDefault();run('?id='+encodeURIComponent(af.elements.id.value)+'&hash='+encodeURIComponent(af.elements.hash.value))})})();</script>`,
  );
}

export function auditDetailPage(u: User, r: AuditLogRow, related: number): string {
  const ch = (r.changes ?? []) as Change[];
  const cell = (v: unknown) => {
    const s = show(v);
    return s.length > 220 || s.includes('\n')
      ? html`<pre class="audit-pre">${s.slice(0, 4000)}</pre>`
      : html`<span class="mono">${s}</span>`;
  };
  const subm = r.submitted ? Object.entries(r.submitted as Input) : [];
  const link = resourceLink(r);
  return layout(
    `Event ${r.id}`,
    u,
    '/audit',
    html`
    <div class="head"><div><div class="sub"><a href="/audit">Audit log</a> / event ${r.id}</div><h1>${label(r.action)}</h1>
      <div class="sub"><span class="badge ${OUTCOME_TONE[r.outcome] ?? 'muted'}">${nice(r.outcome)}</span> ${when(r.ts)} · ${new Date(r.ts).toISOString()}</div></div>
      <div class="right"><a class="btn" href="/audit">Back</a>${related > 1 && r.resource_id ? html`<a class="btn" href="/audit?resource_type=${r.resource_type}&resource_id=${encodeURIComponent(r.resource_id)}&range=">History of this ${label(r.resource_type ?? 'thing')} (${related})</a>` : ''}</div></div>
    <div class="card"><div class="facts">
      <div><span>Who</span>${r.actor} <span class="mut">(${r.actor_type})</span></div><div><span>Team</span>${r.org_name ?? '–'}</div>
      <div><span>What</span><span class="chip" title="${r.action}">${label(r.action)}</span></div>
      <div><span>Thing</span>${r.resource_name ?? r.target ?? '–'}${r.resource_type ? html` <span class="mut">${label(r.resource_type)}</span>` : ''}${link ? html` <a href="${link}">Open</a>` : ''}</div>
      ${r.resource_id ? html`<div><span>Id</span><span class="mono">${r.resource_id}</span></div>` : ''}${r.detail ? html`<div><span>Note</span>${r.detail}</div>` : ''}
      <div><span>From</span>${r.ip ?? '–'}${r.user_agent ? html` <span class="mut">${String(r.user_agent).slice(0, 120)}</span>` : ''}</div>
      ${r.method ? html`<div><span>Request</span><span class="mono">${r.method} ${r.path}</span> → ${r.status ?? '–'}${r.request_id ? html` <span class="mut">id ${r.request_id}</span>` : ''}</div>` : ''}</div></div>
    ${
      ch.length
        ? html`<h2>What changed</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Field</th><th>Before</th><th>After</th></tr></thead><tbody>
      ${ch.map((c) => html`<tr><td style="padding-left:18px"><span class="mono">${c.field}</span></td><td class="audit-before">${c.from === null ? html`<span class="mut">not set</span>` : cell(c.from)}</td><td class="audit-after">${c.to === null ? html`<span class="mut">removed</span>` : cell(c.to)}</td></tr>`)}</tbody></table></div>`
        : subm.length
          ? html`<h2>What was submitted</h2><div class="card flush"><table class="tbl"><tbody>${subm.map(([k, v]) => html`<tr><td style="padding-left:18px"><span class="mono">${k}</span></td><td>${cell(v)}</td></tr>`)}</tbody></table></div><p class="mut">No before and after is kept for this kind of event. Secrets and values are never recorded.</p>`
          : r.outcome === 'denied'
            ? html`<div class="card"><b>Not allowed.</b> This account's role does not include this action, so nothing changed.</div>`
            : html`<div class="card"><span class="mut">This event carries no field-level detail.</span></div>`
    }
    <h2>Integrity</h2><div class="card"><div class="facts"><div><span>Hash</span><span class="mono" style="word-break:break-all">${r.hash ?? 'not chained (written before chaining existed)'}</span></div><div><span>Previous</span><span class="mono" style="word-break:break-all">${r.prev_hash ?? '–'}</span></div></div></div>
    <details style="margin-top:12px"><summary>Raw event</summary><pre class="audit-pre">${JSON.stringify({ id: r.id, ts: r.ts, org: r.org_name, actor: r.actor, actor_type: r.actor_type, action: r.action, outcome: r.outcome, resource: { type: r.resource_type, id: r.resource_id, name: r.resource_name }, changes: r.changes, before: r.before, after: r.after, submitted: r.submitted, ip: r.ip, user_agent: r.user_agent, method: r.method, path: r.path, status: r.status, request_id: r.request_id, hash: r.hash, prev_hash: r.prev_hash }, null, 2)}</pre></details>
    <style>.audit-pre{white-space:pre-wrap;word-break:break-word;background:var(--sub);border-radius:8px;padding:10px 12px;margin:0;font-size:12px;max-height:340px;overflow:auto}.audit-before{background:color-mix(in srgb,var(--bad) 7%,transparent)}.audit-after{background:color-mix(in srgb,var(--ok) 9%,transparent)}</style>`,
  );
}
