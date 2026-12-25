/* eslint-disable @typescript-eslint/no-explicit-any */
import { CITIES, PROVIDER_NAMES } from './regions';
import type { User } from './auth';
import { can } from './permissions';
import type { AgentRow } from './dbtypes';
import { parseHealth, type Warning } from './agenthealth';
import { dot, html, layout, raw, type Raw, timeAgo, timeSince } from './views';
import { fmtMemory, parseSysinfo, sysinfoRows } from './agentsysinfo';
import { parseUsage, usageText } from './agentusage';
import { agentDownloads } from './downloads';
import { sectionTabs, head, nameFromHostName } from './pages.kit';
import {
  AGENT_FILTERS,
  AGENT_PAGE,
  DEFAULT_VIEW,
  FIRST_DIRECTION,
  selectAgents,
  viewLink,
  type AgentListing,
  type AgentSort,
  type AgentView,
} from './agentlist';

/** What opens under an agent's row. It is fetched when the row is opened, so a page of hundreds of agents carries none of these forms. */
/** An agent as the Agents page lists it: the columns the list reads, what it works out, and the warnings found for it. */
export type AgentListRow = Pick<
  AgentRow,
  | 'id'
  | 'name'
  | 'site'
  | 'enabled'
  | 'version'
  | 'hostname'
  | 'browser'
  | 'provider'
  | 'region'
  | 'lat'
  | 'lon'
  | 'location_label'
  | 'location_source'
  | 'health'
  | 'echo_port'
  | 'sysinfo'
  | 'sysinfo_at'
  | 'last_seen'
  | 'health_at'
> & {
  online: boolean;
  echo_host: string | null;
  warnings: Warning[];
};

/** The machine the agent runs on, as the agent reported it: the facts, then the addresses it has, internal ones included. */
function systemBlock(a: AgentListRow) {
  const s = parseSysinfo(a.sysinfo);
  if (!s) return ''; // the card already says the machine is not reported yet
  return html`<h3 class="fd-h">The machine <span class="mut">reported ${a.sysinfo_at ? timeAgo(a.sysinfo_at) : ''}</span></h3>
    <dl class="fd-facts">${sysinfoRows(s).map(([k, v]) => html`<dt>${k}</dt><dd>${v}</dd>`)}</dl>
    ${s.interfaces.length ? html`<table class="fd-nics"><thead><tr><th>Interface</th><th>Addresses</th></tr></thead><tbody>${s.interfaces.map((i) => html`<tr><td class="mono">${i.name}</td><td class="mono">${i.addresses.join(', ')}</td></tr>`)}</tbody></table>` : ''}`;
}

/** How long an agent that is online has been running, or since when one that is not has been gone. */
function lastHeard(a: AgentListRow) {
  if (!a.online) return html`Last seen ${timeAgo(a.last_seen)}`;
  const up = parseHealth(a.health)?.uptime_s;
  return a.health_at && typeof up === 'number'
    ? html`Up ${timeSince(new Date(Math.round((a.health_at.getTime() - up * 1000) / 60_000) * 60_000))}`
    : '';
}

/** What running the agent costs the machine, as the agent measured it at its last heartbeat. */
function agentCost(a: AgentListRow) {
  const u = parseUsage((a.health as { usage?: unknown } | null)?.usage);
  return u
    ? html`<dt>Agent uses</dt><dd>${usageText(u)} <span class="mut">(its own measurement; browsers it starts are separate)</span></dd>`
    : '';
}

export function agentPanel(u: User, a: AgentListRow) {
  const edit = can(u, 'agents.edit');
  return html`<div class="fd-body">
    <div class="fd-info">
  ${a.warnings.length ? html`<ul class="warns" aria-label="Needs attention">${a.warnings.map((w) => html`<li class="${w.level}"><b>${w.title}</b> ${w.text}</li>`)}</ul>` : ''}
      <dl class="fd-facts"><dt>Server</dt><dd class="mono">${a.hostname ?? '–'}</dd>${agentCost(a)}${a.location_label ? html`<dt>Location</dt><dd>${a.location_label}${a.location_source === 'manual' ? html` <span class="mut">set by you</span>` : ''}</dd>` : ''}${a.echo_port ? html`<dt>Agent tests</dt><dd><a href="/mesh">See it in the mesh</a></dd>` : ''}</dl>
      ${systemBlock(a)}
    </div>
      ${
        edit
          ? html`<div class="fd-manage"><div class="fd-forms">
        <form method="post" action="/agents/${a.id}/edit" class="stack"><h3>Edit name and group</h3><label>Name <small>(blank = the server's name${a.hostname ? `: ${nameFromHostName(a.hostname)}` : ''})</small></label><input type="text" name="name" value="${a.name}" pattern="[a-zA-Z0-9][a-zA-Z0-9._-]*">
          <label>Location or cluster <small>(shown on charts. Agents with the same name form a group: a check can use one agent of it per run, or all)</small></label><input type="text" name="site" value="${a.site ?? ''}" list="sites" placeholder="Dallas DC">
          <p class="mut">Renaming also relabels this agent's past results, so each agent stays one line on every chart.</p><button class="pri sm">Save</button></form>
        <form method="post" action="/agents/${a.id}/location" class="stack"><h3>Set location</h3>${locationField(a.location_label)}
          <p class="mut">Agents in a cloud region place themselves. A place set here is kept until you reset it.</p>
          <button class="pri sm">Set location</button> ${a.location_source === 'manual' ? html`<button class="sm" name="reset" value="1">Use what the agent reports</button>` : ''}</form></div>
      <div class="acts">
        <form class="inline" method="post" action="/agents/${a.id}/toggle"><button class="sm">${a.enabled ? 'Disable' : 'Enable'}</button></form>
        <form class="inline" method="post" action="/agents/${a.id}/rotate" data-confirm-title="Issue a new token?" data-confirm="The agent stops working until you update it." data-confirm-ok="Issue token"><button class="sm">New token</button></form>
        <form class="inline" method="post" action="/agents/${a.id}/delete" data-confirm-title="Delete this agent?" data-confirm="Its past results stay." data-confirm-ok="Delete agent"><button class="sm dng">Delete</button></form></div></div>`
          : ''
      }
    </div>`;
}

/** The site and the place on one line, without saying the same thing twice ("Dallas" and "Dallas, US" are one fact). */
const placeLine = (site: string | null, place: string | null) =>
  site &&
  place &&
  (place.toLowerCase().includes(site.toLowerCase()) ||
    site.toLowerCase().includes(place.toLowerCase()))
    ? site.length > place.length
      ? site
      : place
    : [site, place].filter(Boolean).join(' · ');

/** A short operating-system name for a card: the distribution and its version, without the build or the edition. */
const shortOs = (name: string | null | undefined) =>
  name
    ? name
        .replace(/\s+(LTS|GNU\/Linux)\b/g, '')
        .replace(/(\d+\.\d+)\.\d+/, '$1')
        .slice(0, 28)
    : null;

/** What an agent's card says about its machine, in a few words, from what it reported. */
function specsOf(a: AgentListRow) {
  const s = parseSysinfo(a.sysinfo);
  const out: (Raw | string)[] = [];
  if (s) {
    const os = shortOs(s.os_name);
    if (os) out.push(os);
    const parts = [
      s.cpu_cores ? `${s.cpu_cores} ${s.cpu_cores === 1 ? 'core' : 'cores'}` : null,
      s.mem_total_mb ? fmtMemory(s.mem_limit_mb ?? s.mem_total_mb) : null,
    ].filter(Boolean);
    if (parts.length) out.push(parts.join(' · '));
    if (s.container) out.push('Container');
  }
  if (a.browser) out.push('Browser checks');
  if (a.echo_port) out.push('Agent tests');
  return out;
}

/** Every agent as a card in a grid that stays readable from three agents to thousands: narrow by state, search by name, site or host, order by one of four things, and open a card for the details and the controls. A page holds at most 100 agents; the narrowing and the order apply to all of them first. */
function fleet(l: AgentListing, view: AgentView) {
  const sorter = (sort: AgentSort, label: string) => {
    const on = view.sort === sort;
    const next = on ? (view.dir === 'asc' ? 'desc' : 'asc') : FIRST_DIRECTION[sort];
    return html`<a href="${viewLink(view, { sort, dir: next })}" ${on ? raw(`aria-current="true" aria-label="${label}, ${view.dir === 'asc' ? 'ascending' : 'descending'}"`) : ''}>${label}${on ? html` <span aria-hidden="true">${view.dir === 'asc' ? '↑' : '↓'}</span>` : ''}</a>`;
  };
  const hidden = (name: string, value: string) =>
    value ? html`<input type="hidden" name="${name}" value="${value}">` : '';
  return html`<div class="fleet" data-fleet>
    <div class="fleet-bar"><div class="chips" role="group" aria-label="Show">${AGENT_FILTERS.filter(([f]) => f === 'all' || l.counts[f] || f === view.filter).map(([f, label]) => html`<a href="${viewLink(view, { filter: f })}" ${f === view.filter ? raw('aria-current="true"') : ''}>${label} <span class="n">${l.counts[f]}</span></a>`)}</div>
      <form method="get" action="/agents" class="inline fleet-search" role="search">${hidden('f', view.filter === DEFAULT_VIEW.filter ? '' : view.filter)}${hidden('sort', view.sort === DEFAULT_VIEW.sort ? '' : view.sort)}${hidden('dir', view.sort === DEFAULT_VIEW.sort || view.dir === FIRST_DIRECTION[view.sort] ? '' : view.dir)}<input type="search" name="q" class="fleet-q" value="${view.q}" placeholder="Search name, site or host" aria-label="Search agents" autocomplete="off" maxlength="100"><button class="sm">Search</button>${view.q ? html`<a class="btn sm" href="${viewLink(view, { q: '' })}">Clear</a>` : ''}</form></div>
    <div class="fleet-sort" role="group" aria-label="Order by"><span class="mut">Order by</span>${sorter('name', 'Name')}${sorter('site', 'Site')}${sorter('seen', 'Last seen')}${sorter('version', 'Version')}</div>
    ${
      l.rows.length
        ? html`<div class="agrid">
    ${l.rows.map((a) => {
      const place =
        a.location_label ??
        (a.provider
          ? `${PROVIDER_NAMES[a.provider] ?? a.provider} ${a.region ?? ''}`.trim()
          : null);
      const specs = specsOf(a);
      return html`<article class="fr acard ${a.enabled ? '' : 'off'}" data-id="${a.id}">
        <header>${dot(!a.enabled ? 'off' : a.online ? 'ok' : 'bad')}<b class="nm">${a.name}</b><span class="state ${!a.enabled ? 'off' : a.online ? 'ok' : 'bad'}">${!a.enabled ? 'Disabled' : a.online ? 'Online' : 'Offline'}</span></header>
        <p class="where">${placeLine(a.site, place) || html`<span class="mut">No site or location</span>`}</p>
        ${specs.length ? html`<ul class="specs">${specs.map((x) => html`<li>${x}</li>`)}</ul>` : html`<p class="mut small">The machine is not reported yet</p>`}
        ${a.warnings.length ? html`<p class="warnline ${a.warnings.some((w) => w.level === 'bad') ? 'bad' : 'warn'}" title="${a.warnings.map((w) => w.text).join('\n')}"><span class="wi" aria-hidden="true">!</span>${a.warnings[0].title}${a.warnings.length > 1 ? html` <span class="mut">and ${a.warnings.length - 1} more</span>` : ''}</p>` : ''}
        <footer><span class="mut">${lastHeard(a)}</span>${a.version ? html`<span class="mono mut">${a.version}</span>` : ''}<button type="button" class="sm fr-open" aria-expanded="false">Details</button></footer></article>`;
    })}
    </div>`
        : html`<div class="card"><div class="empty"><b>No agent matches</b><a href="/agents">Show all ${l.total} agents</a></div></div>`
    }${l.pages > 1 ? html`<nav class="pager" aria-label="Pages"><span class="mut">${(l.page - 1) * AGENT_PAGE + 1}–${Math.min(l.page * AGENT_PAGE, l.matching)} of ${l.matching}</span>${l.page > 1 ? html`<a class="btn sm" href="${viewLink(view, { page: l.page - 1 })}" rel="prev">Previous</a>` : ''}${l.page < l.pages ? html`<a class="btn sm" href="${viewLink(view, { page: l.page + 1 })}" rel="next">Next</a>` : ''}</nav>` : ''}</div>`;
}

/**
 * The one field that says where an agent is: a city from the list or coordinates. The coordinates are filled in as soon as a city is chosen
 * (public/location.js shows them under the field), so there is nothing else to type and no separate latitude, longitude or label.
 */
const locationField = (
  current?: string | null,
) => html`<label>Location <small>(a city, or coordinates like 50.11, 8.68)</small></label>
  <input type="text" name="location" list="cities" placeholder="${current ? `Now: ${current}` : 'Frankfurt'}" autocomplete="off" data-place>
  <p class="place-hint mut" data-place-hint aria-live="polite"></p>`;

export function agentsPage(
  u: User,
  agents: AgentListRow[],
  flash?: string,
  view: AgentView = DEFAULT_VIEW,
) {
  const online = agents.filter((a) => a.online).length;
  const attention = agents.filter((a) => a.warnings.length).length;
  return layout(
    'Agents',
    u,
    '/agents',
    html`
    ${head('Agents', `${online} of ${agents.length} online${attention ? `, ${attention} need${attention === 1 ? 's' : ''} attention` : ''}. Agents poll this server over HTTPS and run the checks assigned to them.`)}
    ${sectionTabs(u, '/agents')}
    ${flash ? html`<div class="note">${flash}</div>` : ''}
    ${agents.length ? fleet(selectAgents(agents, view), view) : html`<div class="card"><div class="empty"><b>No agents yet</b>${can(u, 'agents.edit') ? 'Add one below, then run the command it shows on the server you want to measure from.' : 'An admin can add agents.'}</div></div>`}
    ${
      can(u, 'agents.edit')
        ? html`<h2 ${agents.length ? raw('data-fold="closed"') : ''}>Add an agent</h2><form class="card" method="post" action="/agents">
      <div class="row"><div><label>Name <small>(leave blank to use the server's name)</small></label><input type="text" name="name" pattern="[a-zA-Z0-9][a-zA-Z0-9._-]*" placeholder="the server's name"></div>
      <div><label>Location or cluster <small>(agents with the same name form a group; shown on charts)</small></label><input type="text" name="site" placeholder="Dallas DC" list="sites"></div></div>
      <details class="agent-edit" style="margin:12px 0 12px"><summary class="btn sm">Where is it? (optional, for the map)</summary>
        <div class="stack"><p class="mut" style="margin:6px 0">Agents in a cloud region place themselves. For an office or data centre, give a city or coordinates. You can change it later.</p>${locationField()}</div></details>
      <datalist id="cities">${CITIES.map((c) => html`<option value="${c.city}" data-lat="${c.lat}" data-lon="${c.lon}">`)}</datalist>
      <datalist id="sites">${[...new Set(agents.map((a) => a.site).filter(Boolean))].map((x) => html`<option value="${x}">`)}</datalist>
      <p><button class="pri">Create agent and show token</button></p></form>`
        : ''
    }`,
  );
}

export function agentTokenPage(
  u: User,
  d: {
    name: string;
    token: string;
    baseUrl: string;
    rotated: boolean;
    auto?: boolean;
    releaseBase: string;
  },
) {
  return layout(
    'Agent token',
    u,
    '/agents',
    html`
    <h1>${d.rotated ? 'New token for' : 'Agent created:'} ${d.auto ? 'an agent named after its server' : d.name}</h1>
    ${d.auto ? html`<div class="note">It will take the name of the server it runs on the first time it connects. You can rename it, and set its site, on the Agents page.</div>` : ''}
    <div class="note">Copy this token now. It is shown only once and is stored hashed.</div>
    <div class="card"><pre data-copy="the token">${d.token}</pre>
      <h2>Run the agent</h2>
      <pre data-copy="the command">curl -fsSo /etc/vantageprobe-agent-seccomp.json ${d.baseUrl}/install/agent-seccomp.json
docker run -d --name vantageprobe-agent --restart unless-stopped --init --shm-size 1g --network host \\
  --cap-drop ALL --cap-add NET_RAW --security-opt seccomp=/etc/vantageprobe-agent-seccomp.json \\
  -e CONTROL_URL=${d.baseUrl} \\
  -e AGENT_TOKEN=${d.token} \\
  ${d.auto ? '' : html`-e AGENT_NAME=${d.name} \\\n  `}-v vantageprobe-spool:/spool \\
  ${process.env.AGENT_IMAGE || 'ghcr.io/vantageprobe/vantageprobe-agent:latest'}</pre>
      <p class="mut">The agent runs as an ordinary user with only the raw-socket capability. The profile lets Chrome keep its own sandbox, so a page that escapes the browser does not reach the agent; without it the agent still runs, with the sandbox off, and says so on the Agents page.</p>
      <h2>Or download the program</h2><p class="mut">For a machine without Docker. Run it with <span class="mono">CONTROL_URL</span> and <span class="mono">AGENT_TOKEN</span> set to the values above.</p>${agentDownloads(d.releaseBase)}</div>
    <a class="btn" href="/agents">Back to agents</a>`,
  );
}
