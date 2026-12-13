import type { User } from './auth';
import type { Db } from './db';
import { sectionTabs, head } from './pages.kit';
import { ago, fmtMs, html, layout } from './views';
import type { AgentRow, CheckRow } from './dbtypes';
import { mapPosition, PROVIDER_NAMES } from './regions';

export type MapState = 'ok' | 'warn' | 'bad' | 'off';
export interface Marker {
  id: string;
  place: string;
  lat: number;
  lon: number;
  state: MapState;
  items: { agent: MapAgent; state: MapState; note: string }[];
}

/** An agent as the map reads it: where it is, whether it is online, and, when a check is chosen, what it last saw of it. */
export type MapAgent = Pick<AgentRow, 'name' | 'enabled' | 'lat' | 'lon' | 'location_label'> &
  Partial<Pick<AgentRow, 'id' | 'site' | 'provider' | 'region' | 'location_source'>> & {
    age: string | number | null;
    online: boolean;
    run_status?: string | null;
    run_ms?: number | null;
    run_error?: string | null;
    /** With no check chosen: how many checks this agent has a recent result for, and which of them last failed. */
    checks_total?: number | string | null;
    checks_failing?: string[] | null;
  };

/** Every agent of the team with its place and health; with a check, what each last saw of it. Filtered by site or agent name when given. */
export async function mapAgents(
  db: Db,
  orgId: string,
  checkId: string | null,
  only: { site?: string; agent?: string } = {},
): Promise<MapAgent[]> {
  return (
    await db.query<MapAgent>(
      `SELECT a.id, a.name, a.site, a.enabled, a.provider, a.region, a.lat, a.lon, a.location_label, a.location_source, extract(epoch from now() - a.last_seen) AS age,
              (a.enabled AND a.last_seen > now() - interval '90 seconds') AS online, l.status AS run_status, l.duration_ms AS run_ms, l.error AS run_error, s.total AS checks_total, s.failing AS checks_failing
       FROM agents a LEFT JOIN run_latest l ON l.agent_uuid = a.id AND l.check_id = $2
       LEFT JOIN LATERAL (SELECT count(*) AS total, array_remove(array_agg(c.name ORDER BY c.name) FILTER (WHERE r.status <> 'passed'), NULL) AS failing
         FROM run_latest r JOIN checks c ON c.id = r.check_id AND c.enabled AND c.org_id = a.org_id
         WHERE $2::uuid IS NULL AND r.agent_uuid = a.id AND r.ts > now() - interval '1 day') s ON true
       WHERE a.org_id = $1 AND NOT a.system AND ($3::text IS NULL OR COALESCE(NULLIF(a.site, ''), '(no site)') = $3) AND ($4::text IS NULL OR a.name = $4)
       ORDER BY a.name`,
      [orgId, checkId, only.site || null, only.agent || null],
    )
  ).rows;
}

const RANK: Record<MapState, number> = { off: 0, ok: 1, warn: 2, bad: 3 };

/**
 * One agent as the map shows it. With no check chosen it is whether the agent is online; with a
 * check, what that agent last saw of it.
 */
export function agentState(a: MapAgent, check: boolean): { state: MapState; note: string } {
  if (!a.enabled) return { state: 'off', note: 'disabled' };
  if (!a.online)
    return { state: 'bad', note: `offline, last seen ${a.age === null ? 'never' : ago(a.age)}` };
  if (!check) {
    const total = Number(a.checks_total ?? 0);
    const failing = a.checks_failing ?? [];
    if (failing.length)
      return {
        state: 'warn',
        note: `${failing.length} of ${total} check${total === 1 ? '' : 's'} failing: ${failing.slice(0, 3).join(', ')}${failing.length > 3 ? ` and ${failing.length - 3} more` : ''}`,
      };
    return {
      state: 'ok',
      note: total
        ? `online, ${total === 1 ? 'its check passes' : `all ${total} checks pass`}`
        : 'online',
    };
  }
  if (!a.run_status) return { state: 'off', note: 'no result yet' };
  return a.run_status === 'passed'
    ? {
        state: 'ok',
        note: `passed${a.run_ms !== null && a.run_ms !== undefined ? `, ${fmtMs(a.run_ms)}` : ''}`,
      }
    : { state: 'bad', note: `failed${a.run_error ? `: ${String(a.run_error).slice(0, 90)}` : ''}` };
}

/** Agents standing in the same place (within about 10 km) are one marker. */
export function markers(
  agents: MapAgent[],
  check: boolean,
): { placed: Marker[]; unplaced: MapAgent[] } {
  const by = new Map<string, Marker>();
  const unplaced: MapAgent[] = [];
  for (const a of agents) {
    if (a.lat === null || a.lat === undefined || a.lon === null || a.lon === undefined) {
      unplaced.push(a);
      continue;
    }
    const key = `${Math.round(Number(a.lat) * 10) / 10},${Math.round(Number(a.lon) * 10) / 10}`;
    const s = agentState(a, check);
    const m = by.get(key) ?? {
      id: '',
      place: a.location_label || `${Number(a.lat).toFixed(1)}, ${Number(a.lon).toFixed(1)}`,
      lat: Number(a.lat),
      lon: Number(a.lon),
      state: 'off' as MapState,
      items: [] as Marker['items'],
    };
    m.items.push({ agent: a, state: s.state, note: s.note });
    if (RANK[s.state] > RANK[m.state]) m.state = s.state;
    by.set(key, m);
  }
  const placed = [...by.values()]
    .sort((a, b) => a.place.localeCompare(b.place))
    .map((m, i) => ({ ...m, id: `p${i + 1}` }));
  return { placed, unplaced };
}

/** The part of the map (percent of the picture: x0,y0,x1,y1) that holds every point with room around it, for the map to open on. */
export function fitBox(pts: { x: number; y: number }[]): string {
  if (!pts.length) return '';
  const bx0 = Math.min(...pts.map((p) => p.x)),
    bx1 = Math.max(...pts.map((p) => p.x)),
    by0 = Math.min(...pts.map((p) => p.y)),
    by1 = Math.max(...pts.map((p) => p.y));
  const padX = Math.max(8, (bx1 - bx0) * 0.12),
    padY = Math.max(10, (by1 - by0) * 0.2);
  return [bx0 - padX, by0 - padY, bx1 + padX, by1 + padY]
    .map((v) => Math.round(Math.max(0, Math.min(100, v)) * 10) / 10)
    .join(',');
}

/** The middle of the passing times a place saw of the chosen check. */
function placeMs(m: Marker): number | null {
  const v = m.items
    .filter((i) => i.state === 'ok' && i.agent.run_ms !== null && i.agent.run_ms !== undefined)
    .map((i) => Number(i.agent.run_ms))
    .sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
}

export function mapPage(
  u: User,
  d: {
    agents: MapAgent[];
    checks: Pick<CheckRow, 'id' | 'name'>[];
    check: Pick<CheckRow, 'id' | 'name'> | null;
  },
) {
  const isCheck = !!d.check;
  const { placed, unplaced } = markers(d.agents, isCheck);
  const items = placed.flatMap((m) => m.items);
  const problem = (s: MapState) => s === 'bad' || s === 'warn';
  const bad = items.filter((i) => problem(i.state)).length;
  const online = d.agents.filter((a) => a.enabled && a.online).length;
  const enabled = d.agents.filter((a) => a.enabled).length;
  const summary = (m: Marker) => {
    const n = m.items.filter((i) => problem(i.state)).length;
    return `${m.place}: ${m.items.length} agent${m.items.length === 1 ? '' : 's'}${n ? `, ${n} with a problem` : ''}`;
  };
  const labels = placed.length <= 30;
  const pts = placed.map((m) => mapPosition(m.lat, m.lon));
  // the worst places first in the list, so what needs a look is at the top
  const listed = [...placed].sort(
    (a, b) => RANK[b.state] - RANK[a.state] || a.place.localeCompare(b.place),
  );
  const placeNote = (m: Marker) => {
    if (isCheck) {
      const f = m.items.filter((i) => i.state === 'bad').length;
      const ms = placeMs(m);
      return f
        ? `${f} failing`
        : ms !== null
          ? fmtMs(ms)
          : m.state === 'off'
            ? 'no result yet'
            : 'passing';
    }
    const off = m.items.filter((i) => i.state === 'bad').length;
    const warn = m.items.filter((i) => i.state === 'warn').length;
    return off
      ? `${off} offline`
      : warn
        ? `${warn === 1 && m.items.length === 1 ? 'checks failing' : `${warn} with failing checks`}`
        : m.state === 'off'
          ? 'disabled'
          : 'healthy';
  };
  const badgeOf = (s: MapState) =>
    s === 'ok' ? 'ok' : s === 'bad' ? 'bad' : s === 'warn' ? 'warn' : 'muted';
  return layout(
    'Map',
    u,
    '/map',
    html`
    ${head('Map', 'Where your agents measure from, and how each place is doing.')}
    ${sectionTabs(u, '/map')}
    <div class="mapbar">
      <form method="get" class="toolbar" data-autosubmit><select name="check" aria-label="Show what each place sees of"><option value="">Health of each place</option>
      ${d.checks.map((c) => html`<option value="${c.id}" ${d.check?.id === c.id ? 'selected' : ''}>What each place sees of ${c.name}</option>`)}</select><button class="btn">Show</button></form>
      <div class="mapstats">
        <span><b>${placed.length}</b> place${placed.length === 1 ? '' : 's'}</span>
        <span><b>${online}</b> of ${enabled} agent${enabled === 1 ? '' : 's'} online</span>
        ${bad ? html`<span class="bad"><b>${bad}</b> with a problem</span>` : placed.length ? html`<span class="ok">${isCheck ? 'No place is failing' : 'Every place is healthy'}</span>` : ''}
      </div>
    </div>
    ${
      placed.length
        ? html`<div class="mapgrid"><div class="card mapcard"><div class="wmap" data-zoom data-fit="${fitBox(pts)}" role="img" aria-label="World map with ${placed.length} place${placed.length === 1 ? '' : 's'} where agents run"><div class="wstage">
      <div class="wmap-land"></div>
      ${placed.map((m, i) => {
        const p = pts[i];
        const ms = isCheck ? placeMs(m) : null;
        return html`<a class="mk s-${m.state}${p.y < 40 ? ' tip-b' : ''}" href="#${m.id}" data-place="${m.id}" style="left:${p.x}%;top:${p.y}%" title="${summary(m)}" aria-label="${summary(m)}">${m.items.length > 1 ? html`<b>${m.items.length}</b>` : ''}${labels ? html`<i class="mk-lab">${m.place}${ms !== null ? html` <em>${fmtMs(ms)}</em>` : ''}</i>` : ''}<span class="mk-tip" aria-hidden="true"><b>${m.place}</b>${m.items.map((it) => html`<span class="mk-tipl"><i class="dotk s-${it.state}"></i>${it.agent.name}<span>${it.note}</span></span>`)}</span></a>`;
      })}</div></div>
      <div class="wmap-key"><span><i class="s-ok"></i>${isCheck ? 'passing' : 'healthy'}</span>${isCheck ? '' : html`<span><i class="s-warn"></i>checks failing</span>`}<span><i class="s-bad"></i>${isCheck ? 'failing or offline' : 'offline'}</span><span><i class="s-off"></i>${isCheck ? 'disabled or no result' : 'disabled'}</span><span class="mut wmap-hint">Drag to move, double-click to zoom</span></div></div>
      <aside class="card places" aria-label="Places">
        <div class="places-h"><b>Places</b><span class="mut">${items.length} agent${items.length === 1 ? '' : 's'} in ${placed.length} place${placed.length === 1 ? '' : 's'}${bad ? `, ${bad} with a problem` : ''}</span></div>
        <ul class="plist">${listed.map(
          (
            m,
          ) => html`<li id="${m.id}" class="s-${m.state}"><a class="prow" href="#${m.id}" data-goto="${m.id}"><i class="dotk s-${m.state}"></i><b>${m.place}</b><span class="badge ${badgeOf(m.state)}">${placeNote(m)}</span></a>
          <ul>${m.items.map(
            (it) =>
              html`<li><a href="/agents?q=${encodeURIComponent(it.agent.name)}">${it.agent.name}</a>${it.agent.site && it.agent.site !== m.place ? html` <span class="mut">${it.agent.site}</span>` : ''}${it.agent.provider ? html` <span class="mut">${PROVIDER_NAMES[it.agent.provider] ?? it.agent.provider} ${it.agent.region ?? ''}</span>` : ''}${it.agent.location_source === 'manual' ? html` <span class="mut">(placed by hand)</span>` : ''}<div class="pnote ${it.state === 'bad' ? 'bad' : it.state === 'warn' ? 'warn' : ''}">${it.note}</div></li>`,
          )}</ul></li>`,
        )}</ul>
      </aside></div>`
        : html`<div class="card empty"><b>No agents have a location yet</b>Agents running in AWS, Google Cloud, Azure, DigitalOcean or Hetzner report their region and appear here by themselves. Others can be placed from the Agents page, or told where they are with <span class="mono">AGENT_LOCATION</span>.</div>`
    }
    ${unplaced.length ? html`<p class="mut">${unplaced.length} agent${unplaced.length === 1 ? '' : 's'} without a location: ${unplaced.map((a) => a.name).join(', ')}. <a href="/agents">Place ${unplaced.length === 1 ? 'it' : 'them'} on the Agents page.</a></p>` : ''}`,
  );
}
