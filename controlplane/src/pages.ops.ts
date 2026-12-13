/* eslint-disable @typescript-eslint/no-explicit-any */
import type { User } from './auth';
import { can } from './permissions';
import type { VarRow } from './variables';
import type { ProxyProfile } from './proxyprofiles';
import type { Inbox } from './inbox';
import { dot, esc, html, layout, raw, when } from './views';
import type { AgentRow, CheckRow, MaintenanceWindowRow } from './dbtypes';
import { head, libraryHead, sectionTabs } from './pages.kit';

/** A maintenance window, with the names of what it covers and whether it is in force now. */
export type MaintenanceWindow = MaintenanceWindowRow & {
  check_name: string | null;
  agent_name: string | null;
  active: boolean;
};

export function maintenancePage(
  u: User,
  d: {
    windows: MaintenanceWindow[];
    checks: Pick<CheckRow, 'id' | 'name'>[];
    agents: Pick<AgentRow, 'id' | 'name'>[];
    flash?: string;
  },
) {
  const active = d.windows.filter((w) => w.active);
  const upcoming = d.windows.filter(
    (w) => !w.active && (w.weekly || new Date(w.starts_at) > new Date()),
  );
  const past = d.windows.filter((w) => !w.active && !w.weekly && new Date(w.ends_at) <= new Date());
  const scope = (w: MaintenanceWindow) =>
    `${w.check_name ?? 'All checks'} · ${w.agent_name ?? 'all agents'}`;
  const mins = (w: MaintenanceWindow) =>
    Math.round((new Date(w.ends_at).getTime() - new Date(w.starts_at).getTime()) / 60000);
  const len = (m: number) =>
    m >= 1440 && m % 1440 === 0
      ? `${m / 1440} d`
      : m >= 60 && m % 60 === 0
        ? `${m / 60} h`
        : m > 60
          ? `${Math.floor(m / 60)} h ${m % 60} min`
          : `${m} min`;
  const rowOf = (
    w: MaintenanceWindow,
    ended = false,
  ) => html`<div class="rule">${dot(w.active ? 'warn' : 'off')}
    <div class="grow"><b>${w.name}</b>${w.weekly ? html` <span class="chip">weekly</span>` : ''}<div class="cond">${scope(w)} · ${w.weekly ? 'repeats weekly from ' : ''}${when(w.starts_at)} for ${len(mins(w))}${w.created_by ? ` · by ${w.created_by}` : ''}</div></div>
    ${
      can(u, 'maintenance.edit')
        ? html`${w.active && !w.weekly ? html`<form class="inline" method="post" action="/maintenance/${w.id}/end"><button class="sm">End now</button></form>` : ''}
      <form class="inline" method="post" action="/maintenance/${w.id}/delete"><button class="sm dng">${ended ? 'Remove' : 'Delete'}</button></form>`
        : ''
    }</div>`;
  return layout(
    'Maintenance',
    u,
    '/maintenance',
    html`
    ${head('Maintenance', 'Planned work. While a window is open, new alerts for what it covers are held back and runs are marked.')}
    ${sectionTabs(u, '/maintenance')}
    ${d.flash ? html`<div class="err">${d.flash}</div>` : ''}
    ${
      active.length
        ? html`<div class="banner" style="border-color:var(--warn);background:var(--warnbg);color:var(--warn)">${dot('warn')}<b>${active.length} window${active.length === 1 ? '' : 's'} open now</b><span>Alerts for ${active.map(scope).join('; ')} are on hold.</span></div>`
        : html`<div class="banner ok">${dot('ok')}<b>No maintenance in progress</b></div>`
    }
    <div class="two"><div>
      <h2 style="margin-top:0">Open now</h2><div class="card">${active.length ? active.map((w) => rowOf(w)) : html`<div class="empty"><b>Nothing open</b>Plan a window when you are about to change something.</div>`}</div>
      <h2>Upcoming and repeating</h2><div class="card">${upcoming.length ? upcoming.map((w) => rowOf(w)) : html`<div class="empty"><b>Nothing planned</b>Add a window for the next patch night.</div>`}</div>
      <h2>Finished in the last 14 days</h2><div class="card">${past.length ? past.map((w) => rowOf(w, true)) : html`<div class="empty"><b>No recent windows</b></div>`}</div></div>
    ${
      can(u, 'maintenance.edit')
        ? html`<div><h2 style="margin-top:0">Plan a window</h2><form class="card" method="post" action="/maintenance" id="mw">
      <label>Name</label><input type="text" name="name" required placeholder="Firewall upgrade, Dallas DC">
      <label>Check</label><select name="check_id"><option value="">All checks</option>${d.checks.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select>
      <label>Agent</label><select name="agent_id"><option value="">All agents</option>${d.agents.map((a) => html`<option value="${a.id}">${a.name}</option>`)}</select>
      <label class="chk"><input type="checkbox" name="start_now" checked> Start now</label>
      <label>Start <small>(your local time)</small></label><input type="datetime-local" name="start" style="width:100%;max-width:560px;font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--panel);color:var(--ink)">
      <label>Length</label><select name="duration_minutes">${[
        [30, '30 minutes'],
        [60, '1 hour'],
        [120, '2 hours'],
        [240, '4 hours'],
        [480, '8 hours'],
        [1440, '1 day'],
      ].map(
        ([m, l]) => html`<option value="${m}" ${m === 120 ? raw('selected') : ''}>${l}</option>`,
      )}</select>
      <label class="chk"><input type="checkbox" name="weekly"> Repeat every week at this time</label>
      <input type="hidden" name="tz_offset" value="0">
      <p><button class="pri">Plan window</button></p></form>
      <script>document.querySelector('#mw [name=tz_offset]').value=new Date().getTimezoneOffset()</script></div>`
        : ''
    }</div>`,
  );
}

export function variablesPage(
  u: User,
  d: {
    environments: { id: string; name: string; checks: number }[];
    variables: VarRow[];
    flash?: string;
    ok?: string;
  },
) {
  const canEdit = can(u, 'variables.edit');
  const cell = (name: string, envId: string | null, value: string | undefined, def: string) =>
    canEdit
      ? html`<form class="vcell" method="post" action="/variables/set" data-name="${name}">
      <input type="hidden" name="name" value="${name}">${envId ? html`<input type="hidden" name="env_id" value="${envId}">` : ''}
      <input type="text" name="value" value="${value ?? ''}" ${envId && value === undefined ? raw(`placeholder="${esc(def)}" class="inherit"`) : ''} aria-label="${name}${envId ? ' override' : ' default'}" maxlength="4000" autocomplete="off" spellcheck="false">
      <button class="sm vsave">Save</button>${envId && value !== undefined ? html`<button class="sm vreset" formaction="/variables/${name}/delete?env=${envId}" title="Use the default again" aria-label="Reset to default">×</button>` : ''}</form>`
      : html`<span class="mono ${value === undefined ? 'mut' : ''}">${value ?? def}</span>`;
  return layout(
    'Library',
    u,
    '/variables',
    html`
    ${libraryHead(u, '/variables')}
    ${d.flash ? html`<div class="err">${d.flash}</div>` : ''}${d.ok ? html`<div class="note">${d.ok}</div>` : ''}
    <div class="card"><h2>Variables</h2>
      <p class="mut">Plain values that checks share. Write <span class="mono">{{var.NAME}}</span> in a target, header or step, or read <span class="mono">process.env.VANTAGEPROBE_VAR_NAME</span> in a test. Give a check an <a href="#environments">environment</a> and it uses that column's values. Anything private belongs in <a href="/secrets">Secrets</a> instead.</p>
    ${
      d.variables.length
        ? html`<div class="tablewrap"><table class="vmatrix"><thead><tr><th>Variable</th><th>Default</th>
      ${d.environments.map((e) => html`<th>${e.name}<div class="mut" style="font-weight:400;font-size:11px">${e.checks} check${e.checks === 1 ? '' : 's'}</div></th>`)}<th><span class="sr">Actions</span></th></tr></thead><tbody>
      ${d.variables.map(
        (
          v,
        ) => html`<tr><td><b class="mono">${v.name}</b><div class="cond" ${v.used_by.length ? raw(`title="${esc(v.used_by.join(', '))}"`) : ''}>${v.used_by.length ? `used by ${v.used_by.length} check${v.used_by.length === 1 ? '' : 's'}` : 'not used yet'}</div></td>
        <td>${cell(v.name, null, v.default, v.default)}</td>
        ${d.environments.map((e) => html`<td>${cell(v.name, e.id, v.overrides[e.id], v.default)}</td>`)}
        <td>${canEdit ? html`<form method="post" action="/variables/${v.name}/delete"><button class="sm dng" aria-label="Delete ${v.name}" data-confirm-title="Delete this variable?" data-confirm-ok="Delete variable" data-confirm="${v.used_by.length ? `Delete ${v.name}? ${v.used_by.length} check${v.used_by.length === 1 ? '' : 's'} that use${v.used_by.length === 1 ? 's' : ''} it will fail until it exists again.` : `Delete ${v.name}? No check uses it.`}">Delete</button></form>` : ''}</td></tr>`,
      )}</tbody></table></div>`
        : html`<div class="empty"><b>No variables yet</b>Use one value in many checks, and switch a check between staging and production without editing it. Add <span class="mono">baseUrl</span> and point checks at <span class="mono">{{var.baseUrl}}/login</span>.</div>`
    }
    ${canEdit ? html`<form method="post" action="/variables/set" class="inl addrow"><input type="text" name="name" placeholder="NAME, e.g. baseUrl" required pattern="[A-Za-z][A-Za-z0-9_]*" maxlength="64" style="width:220px" autocomplete="off" aria-label="Variable name"> <input type="text" name="value" placeholder="Default value, e.g. https://example.com" required maxlength="4000" style="width:300px" autocomplete="off" aria-label="Default value"> <button class="pri">Add variable</button></form>` : ''}</div>
    <div class="card" id="environments"><h2>Environments</h2>
      <p class="mut">An environment is a set of overrides, such as staging or production. A check with no environment uses the defaults.</p>
      ${
        d.environments.length
          ? d.environments.map(
              (
                e,
              ) => html`<div class="rule"><div class="grow"><b>${e.name}</b><div class="cond">${e.checks} check${e.checks === 1 ? '' : 's'}</div></div>
        ${
          canEdit
            ? html`<form class="inline" method="post" action="/variables/env/${e.id}/rename"><input type="text" name="name" value="${e.name}" aria-label="Rename ${e.name}" style="width:160px" maxlength="40"> <button class="sm">Rename</button></form>
          <form class="inline" method="post" action="/variables/env/${e.id}/delete"><button class="sm dng" ${e.checks ? raw('title="Blocked while checks use it"') : ''} data-confirm-title="Delete this environment?" data-confirm-ok="Delete environment" data-confirm="Delete ${e.name} and its values?">Delete</button></form>`
            : ''
        }</div>`,
            )
          : html`<p class="mut">No environments yet.</p>`
      }
      ${canEdit ? html`<form method="post" action="/variables/env" class="inl" style="margin-top:12px"><input type="text" name="name" placeholder="name, e.g. staging" required maxlength="40" style="width:200px" autocomplete="off" aria-label="New environment name"> <button class="pri">Add environment</button></form>` : ''}</div>
    <style>.vmatrix td,.vmatrix th{vertical-align:top;white-space:nowrap}.vcell{display:flex;gap:4px;align-items:center;margin:0}.vcell input{min-width:170px;font-family:var(--mono,monospace)}.vcell input.inherit{color:var(--mut)}.js .vsave{display:none}.vcell.dirty input{border-color:var(--accent,#2563eb)}.vcell.saved input{border-color:var(--ok,#16a34a)}</style>
    <script>document.documentElement.classList.add('js');document.querySelectorAll('.vcell').forEach(function(f){var i=f.querySelector('input[name=value]'),last=i.value;
      i.addEventListener('input',function(){f.classList.toggle('dirty',i.value!==last)});
      function save(){if(i.value===last||!i.value.length)return;fetch(f.action,{method:'POST',headers:{'accept':'application/json','content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(new FormData(f))}).then(function(r){return r.json().then(function(j){return[r.ok,j]})}).then(function(a){if(a[0]){last=i.value;f.classList.remove('dirty');f.classList.add('saved');i.classList.remove('inherit');setTimeout(function(){f.classList.remove('saved')},1200);window.toast&&window.toast('Saved '+f.dataset.name)}else{window.toast?window.toast(a[1].error||'Could not save','err'):alert(a[1].error)}}).catch(function(){window.toast&&window.toast('Could not save','err')})}
      i.addEventListener('blur',save);i.addEventListener('keydown',function(e){if(e.key==='Enter'){e.preventDefault();save()}else if(e.key==='Escape'){i.value=last;f.classList.remove('dirty')}})});</script>`,
  );
}

/** Library: what checks connect through, kept once and used by name: proxies, and inboxes for codes sent by text message or email. */
export function connectionsPage(
  u: User,
  d: { proxies: ProxyProfile[]; inboxes: Inbox[]; publicUrl?: string; flash?: string; ok?: string },
) {
  const canEdit = can(u, 'variables.edit');
  return layout(
    'Library',
    u,
    '/variables',
    html`
    ${libraryHead(u, '/variables/connections')}
    <p class="mut libintro">What checks and tests connect through, saved once and used by name: a proxy as <span class="mono">@name</span>, an inbox for sign-in codes that arrive by text message or email.</p>
    ${d.flash ? html`<div class="err">${d.flash}</div>` : ''}${d.ok ? html`<div class="note">${d.ok}</div>` : ''}
    <div class="card" id="proxies"><h2>Proxies</h2><p class="mut">A proxy saved once and used by name. Type <span class="mono">@name</span> in a check's proxy field. When the proxy changes, change it here. The URL may use <span class="mono">{{secret.NAME}}</span> for the password.</p>
      ${d.proxies.length ? html`<div class="tablewrap"><table><thead><tr><th>Name</th><th>Proxy</th><th>Used by</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${d.proxies.map((p) => html`<tr><td><b class="mono">@${p.name}</b></td><td class="mono">${p.url}</td><td>${p.used_by} check${p.used_by === 1 ? '' : 's'}</td><td>${canEdit ? html`<form method="post" action="/variables/proxies/${p.name}/delete"><button class="sm dng" aria-label="Delete proxy ${p.name}" data-confirm-title="Delete this proxy?" data-confirm-ok="Delete proxy" data-confirm="Delete @${p.name}?${p.used_by ? ` ${p.used_by} check${p.used_by === 1 ? '' : 's'} that name${p.used_by === 1 ? 's' : ''} it will fail until it exists again.` : ''}">Delete</button></form>` : ''}</td></tr>`)}</tbody></table></div>` : html`<div class="empty"><b>No proxies yet</b>Save the proxy your checks go through once, then pick it in any check as <span class="mono">@name</span>.</div>`}
      ${canEdit ? html`<form method="post" action="/variables/proxies" class="inl addrow"><input type="text" name="name" placeholder="name, e.g. corp" required pattern="[A-Za-z0-9][A-Za-z0-9._-]*" maxlength="64" style="width:140px" autocomplete="off" aria-label="Proxy name"> <input type="text" name="url" placeholder="http://user:{{secret.PROXY_PASSWORD}}@proxy.corp:3128" required maxlength="500" style="width:380px" autocomplete="off" aria-label="Proxy URL"> <button class="pri">Save proxy</button></form>` : ''}</div>
    <div class="card" id="inboxes"><h2>Message inboxes</h2><p class="mut">For a sign-in that sends a code by text message or email. Point the SMS number (a Twilio number's <i>A message comes in</i> webhook) or a forwarding address (Mailgun, Postmark or SendGrid inbound, or anything that posts JSON or text) at the inbox's address, then add the step <i>Type a code from a message</i> with the inbox's name. A message is kept for an hour.</p>
      ${
        d.inboxes.length
          ? html`<div class="tablewrap"><table><thead><tr><th>Name</th><th>Address to post messages to</th><th>Last hour</th><th><span class="sr">Actions</span></th></tr></thead><tbody>${d.inboxes.map(
              (b) =>
                html`<tr><td><b class="mono">${b.name}</b></td><td>${canEdit ? html`<input type="text" readonly class="mono" value="${(d.publicUrl || '').replace(/\/$/, '')}/inbound/${b.token}" onclick="this.select()" aria-label="Address of ${b.name}" style="width:100%">` : html`<span class="mut">shown to those who can edit the Library</span>`}</td><td>${b.messages} message${b.messages === 1 ? '' : 's'}${b.last_message ? html`<div class="mut" style="font-size:11px">last ${new Date(b.last_message).toISOString().slice(11, 16)} UTC</div>` : ''}</td><td>${canEdit ? html`<form method="post" action="/variables/inboxes/${b.name}/delete"><button class="sm dng" aria-label="Delete inbox ${b.name}" data-confirm-title="Delete this inbox?" data-confirm-ok="Delete inbox" data-confirm="Delete the inbox ${b.name}? Messages sent to its address are refused, and a test step that reads it fails.">Delete</button></form>` : ''}</td></tr>`,
            )}</tbody></table></div>`
          : html`<div class="empty"><b>No inboxes yet</b>Add one when a site you test sends a sign-in code by text message or email.</div>`
      }
      ${canEdit ? html`<form method="post" action="/variables/inboxes" class="inl addrow"><input type="text" name="name" placeholder="name, e.g. sms-login" required pattern="[a-z0-9][a-z0-9-]*" maxlength="40" style="width:200px" autocomplete="off" aria-label="Inbox name"> <button class="pri">Add inbox</button></form>` : ''}</div>
`,
  );
}
