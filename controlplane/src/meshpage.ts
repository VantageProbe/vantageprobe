import type { User } from './auth';
import type { Db } from './db';
import { storedPaths, type PathResult } from './a2a';
import { sectionTabs, head } from './pages.kit';
import { mapPosition } from './regions';
import { fitBox } from './mappage';
import { html, layout, timeAgo } from './views';
import type { AgentRow } from './dbtypes';

export interface MeshAgent {
  id: string;
  name: string;
  site: string | null;
  enabled: boolean;
  lastSeen: Date | null;
  port: number | null;
  host: string | null;
  seenIp: string | null;
  addressDeclared: boolean;
  lat: number | null;
  lon: number | null;
  place: string | null;
}
export interface Mesh {
  check: { id: string; name: string } | null;
  checks: { id: string; name: string }[];
  rows: (MeshAgent & { measured: Date })[]; // agents that measured, and when
  cols: MeshAgent[]; // agents that were measured, or could be
  paths: Map<string, PathResult & { ts: Date }>; // "from|to"
  silent: MeshAgent[]; // agents that are up but do not run the responder
}

const key = (from: string, to: string) => `${from}|${to}`;

/** The latest result of every path of one agent-to-agent check, and who is in the mesh. */
/** An agent as the mesh query returns it: its place, whether it listens for agent tests, and the address others should use. */
type MeshAgentRow = Pick<
  AgentRow,
  | 'id'
  | 'name'
  | 'site'
  | 'enabled'
  | 'last_seen'
  | 'echo_port'
  | 'seen_ip'
  | 'lat'
  | 'lon'
  | 'location_label'
> & {
  host: string | null;
  declared: boolean;
};

export async function loadMesh(db: Db, orgId: string, checkId: string | null): Promise<Mesh> {
  const checks = (
    await db.query(`SELECT id, name FROM checks WHERE org_id = $1 AND type = 'a2a' ORDER BY name`, [
      orgId,
    ])
  ).rows as { id: string; name: string }[];
  const check = checks.find((c) => c.id === checkId) ?? checks[0] ?? null;
  const agents = (
    await db.query<MeshAgentRow>(
      `SELECT id, name, site, enabled, last_seen, echo_port, COALESCE(NULLIF(echo_address, ''), seen_ip) AS host, seen_ip, (echo_address IS NOT NULL AND echo_address <> '') AS declared, lat, lon, location_label
       FROM agents WHERE org_id = $1 AND NOT system ORDER BY name`,
      [orgId],
    )
  ).rows;
  const info = (a: MeshAgentRow): MeshAgent => ({
    id: a.id,
    name: a.name,
    site: a.site,
    enabled: a.enabled,
    lastSeen: a.last_seen,
    port: a.echo_port,
    host: a.host,
    seenIp: a.seen_ip,
    addressDeclared: !!a.declared,
    lat: a.lat === null ? null : Number(a.lat),
    lon: a.lon === null ? null : Number(a.lon),
    place: a.location_label ?? null,
  });
  const byId = new Map<string, MeshAgent>(agents.map((a) => [a.id as string, info(a)]));
  const paths = new Map<string, PathResult & { ts: Date }>();
  const rows: Mesh['rows'] = [];
  if (check) {
    const latest = (
      await db.query('SELECT agent_uuid, uid, ts FROM run_latest WHERE check_id = $1', [check.id])
    ).rows;
    const runs = latest.length
      ? (
          await db.query(
            `SELECT uid, extra->'data'->'peers' AS peers FROM runs WHERE uid = ANY($1)`,
            [latest.map((l) => l.uid)],
          )
        ).rows
      : [];
    const peersOf = new Map(runs.map((r) => [r.uid as string, storedPaths(r.peers)]));
    for (const l of latest) {
      const from = byId.get(l.agent_uuid);
      if (!from) continue;
      rows.push({ ...from, measured: l.ts });
      for (const p of peersOf.get(l.uid) ?? []) paths.set(key(from.id, p.id), { ...p, ts: l.ts });
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name));
  const colIds = new Set<string>();
  for (const a of byId.values()) if (a.enabled && a.port !== null) colIds.add(a.id);
  for (const k of paths.keys()) colIds.add(k.split('|')[1]);
  const cols = [...colIds]
    .map((id) => byId.get(id))
    .filter((a): a is MeshAgent => !!a)
    .sort((a, b) => a.name.localeCompare(b.name));
  const silent = [...byId.values()].filter(
    (a) =>
      a.enabled && a.port === null && a.lastSeen && Date.now() - a.lastSeen.getTime() < 600_000,
  );
  return { check, checks, rows, cols, paths, silent };
}

export interface FirewallRule {
  to: MeshAgent;
  port: number;
  host: string;
  from: MeshAgent[];
  blocked: { from: string; why: string }[];
}

/** For each agent that is measured: the port to open, where to, and from which agents, and who currently cannot get through. */
export function firewallRules(m: Mesh): FirewallRule[] {
  return m.cols
    .filter((c) => c.port !== null && c.host)
    .map((to) => {
      const from = m.rows.filter((r) => r.id !== to.id);
      const blocked = from.flatMap((r) => {
        const p = m.paths.get(key(r.id, to.id));
        return p && p.status === 'unreachable'
          ? [{ from: r.name, why: p.class || 'no answer' }]
          : [];
      });
      return { to, port: to.port!, host: to.host!, from, blocked };
    });
}

const CLASS: Record<string, [string, string]> = {
  filtered: [
    'blocked',
    'Neither UDP nor TCP gets an answer: a firewall is dropping it, or the address is not reachable from there.',
  ],
  refused: [
    'closed',
    'The machine answers but nothing listens on that port: the responder is not running.',
  ],
  'udp-blocked': [
    'UDP',
    'TCP connects but UDP gets no reply: UDP is blocked on the way, or the key differs.',
  ],
  '': ['no answer', 'No answer.'],
};
const ms = (v: number | null) =>
  v === null ? '–' : v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`;

function cell(
  p: (PathResult & { ts: Date }) | undefined,
  metric: 'rtt' | 'loss',
  max: number,
  self: boolean,
): { text: string; cls: string; title: string; shade: number } {
  if (self) return { text: '–', cls: 'self', title: '', shade: 0 };
  if (!p) return { text: '·', cls: 'none', title: 'Not measured yet', shade: 0 };
  const dir =
    p.fwd !== null && p.ret !== null && (p.fwd > 0 || p.ret > 0)
      ? ` · ${p.fwd}% there, ${p.ret}% back`
      : '';
  if (p.status === 'unreachable') {
    const [label] = CLASS[p.class] ?? CLASS[''];
    return { text: label, cls: 'down', title: `${p.name}: ${p.error || 'no answer'}`, shade: 1 };
  }
  const title = `${p.name}: ${ms(p.rtt)}, loss ${p.loss}%${dir}, jitter ${ms(p.jitter)}${p.mos ? `, MOS ${p.mos}` : ''}${p.up || p.down ? `, ${p.up ?? '–'} up / ${p.down ?? '–'} down Mbit/s` : ''}${p.error ? ` · ${p.error}` : ''}`;
  if (metric === 'loss')
    return {
      text: `${p.loss}%`,
      cls: p.status === 'bad' ? 'bad' : p.loss > 0 ? 'warn' : 'ok',
      title,
      shade: Math.min(1, p.loss / 10),
    };
  return {
    text: ms(p.rtt),
    cls: p.status === 'bad' ? 'bad' : 'ok',
    title,
    shade: max > 0 && p.rtt !== null ? Math.min(1, p.rtt / max) : 0,
  };
}

// ---- the map view: the agents on the world map and a curved line for each path ----

export type EdgeKind = 'ok' | 'warn' | 'bad' | 'down';
export interface Edge {
  from: MeshAgent;
  to: MeshAgent;
  kind: EdgeKind;
  value: number | null; // the figure the line carries: round trip in ms, or loss in %
  label: string;
  title: string;
  shade: number; // 0..1 within the picture: how much the line stands out
  both: boolean; // one line standing for both directions (the worse one), or a single direction
}

const KIND_RANK: Record<EdgeKind, number> = { ok: 0, warn: 1, bad: 2, down: 3 };
const kindOf = (p: PathResult): EdgeKind =>
  p.status === 'unreachable' ? 'down' : p.status === 'bad' ? 'bad' : p.loss > 0 ? 'warn' : 'ok';

/**
 * The lines to draw. With `dir` "worst" there is one line per pair of agents standing for the worse
 * of the two directions; with "each" there is a line per direction, so a
 * path that is fine one way and not the other can be seen. Only between agents that have a place on
 * the map and are in different places.
 */
export function meshEdges(m: Mesh, metric: 'rtt' | 'loss', dir: 'worst' | 'each'): Edge[] {
  const placed = (a: MeshAgent) => a.lat !== null && a.lon !== null;
  const where = (a: MeshAgent) =>
    `${Math.round((a.lat ?? 0) * 10)},${Math.round((a.lon ?? 0) * 10)}`;
  const byId = new Map([...m.rows, ...m.cols].map((a) => [a.id, a]));
  const raw: { from: MeshAgent; to: MeshAgent; p: PathResult }[] = [];
  for (const [k, p] of m.paths) {
    const [f, t] = k.split('|');
    const from = byId.get(f),
      to = byId.get(t);
    if (from && to && from.id !== to.id && placed(from) && placed(to) && where(from) !== where(to))
      raw.push({ from, to, p });
  }
  const value = (p: PathResult) =>
    p.status === 'unreachable' ? null : metric === 'rtt' ? p.rtt : p.loss;
  const describe = (from: MeshAgent, to: MeshAgent, p: PathResult) =>
    p.status === 'unreachable'
      ? `${from.name} → ${to.name}: ${p.error || (CLASS[p.class] ?? CLASS[''])[1]}`
      : `${from.name} → ${to.name}: ${ms(p.rtt)}, loss ${p.loss}%${p.fwd !== null && p.ret !== null && (p.fwd > 0 || p.ret > 0) ? ` (${p.fwd}% there, ${p.ret}% back)` : ''}, jitter ${ms(p.jitter)}${p.error ? ` · ${p.error}` : ''}`;
  const label = (p: PathResult | undefined, kind: EdgeKind) =>
    !p
      ? ''
      : kind === 'down'
        ? (CLASS[p.class] ?? CLASS[''])[0]
        : metric === 'rtt'
          ? ms(p.rtt)
          : `${p.loss}%`;
  let edges: Edge[];
  if (dir === 'each') {
    edges = raw.map(({ from, to, p }) => ({
      from,
      to,
      kind: kindOf(p),
      value: value(p),
      label: label(p, kindOf(p)),
      title: describe(from, to, p),
      shade: 0,
      both: false,
    }));
  } else {
    const pairs = new Map<
      string,
      { a: MeshAgent; b: MeshAgent; ab?: PathResult; ba?: PathResult }
    >();
    for (const { from, to, p } of raw) {
      const swap = from.id > to.id;
      const a = swap ? to : from,
        b = swap ? from : to;
      const key = `${a.id}|${b.id}`;
      const e = pairs.get(key) ?? { a, b };
      if (swap) e.ba = p;
      else e.ab = p;
      pairs.set(key, e);
    }
    edges = [...pairs.values()].map(({ a, b, ab, ba }) => {
      const worse = [ab, ba]
        .filter((x): x is PathResult => !!x)
        .sort(
          (x, y) =>
            KIND_RANK[kindOf(y)] - KIND_RANK[kindOf(x)] || (value(y) ?? 0) - (value(x) ?? 0),
        )[0];
      const kind = kindOf(worse);
      return {
        from: a,
        to: b,
        kind,
        value: value(worse),
        label: label(worse, kind),
        title: [ab && describe(a, b, ab), ba && describe(b, a, ba)].filter(Boolean).join('\n'),
        shade: 0,
        both: true,
      };
    });
  }
  const max = Math.max(0, ...edges.map((e) => e.value ?? 0));
  for (const e of edges)
    e.shade = e.kind === 'down' ? 1 : max > 0 && e.value !== null ? Math.min(1, e.value / max) : 0;
  return edges.sort((x, y) => KIND_RANK[x.kind] - KIND_RANK[y.kind] || x.shade - y.shade); // the worst are drawn last, on top
}

/** The curve between two agents, as an SVG path in percent of the picture, bending to the left of the direction of travel so that both directions of a pair can be seen. */
export function arc(
  from: MeshAgent,
  to: MeshAgent,
  bend = 0.16,
  t = 0.5,
): { d: string; mid: { x: number; y: number } } {
  const a = mapPosition(from.lat!, from.lon!),
    b = mapPosition(to.lat!, to.lon!);
  const ASPECT = 0.394; // the picture is 394 tall for every 1000 wide, so a step of 1% down is shorter than a step of 1% across
  const dx = b.x - a.x,
    dy = (b.y - a.y) * ASPECT,
    len = Math.hypot(dx, dy) || 1; // work in true proportions, then convert back
  const nx = -dy / len,
    ny = dx / len;
  const cx = (a.x + b.x) / 2 + nx * len * bend,
    cy = (a.y + b.y) / 2 + (ny * len * bend) / ASPECT;
  const r = (v: number) => Math.round(v * 100) / 100;
  return {
    d: `M ${r(a.x)} ${r(a.y)} Q ${r(cx)} ${r(cy)} ${r(b.x)} ${r(b.y)}`,
    mid: {
      x: r((1 - t) ** 2 * a.x + 2 * t * (1 - t) * cx + t ** 2 * b.x),
      y: r((1 - t) ** 2 * a.y + 2 * t * (1 - t) * cy + t ** 2 * b.y),
    },
  };
}

function mapView(m: Mesh, metric: 'rtt' | 'loss', dir: 'worst' | 'each') {
  const every = meshEdges(m, metric, dir);
  const LINES = 300,
    edges = every.slice(-LINES); // the worst are last; a map of every pair among hundreds of agents would be a solid block
  const all = new Map([...m.rows, ...m.cols].map((a) => [a.id, a]));
  const nodes = [...all.values()].filter((a) => a.lat !== null && a.lon !== null);
  const unplaced = [...all.values()].filter((a) => a.lat === null || a.lon === null);
  const state = (a: MeshAgent): EdgeKind =>
    edges
      .filter((e) => e.from.id === a.id || e.to.id === a.id)
      .reduce<EdgeKind>((w, e) => (KIND_RANK[e.kind] > KIND_RANK[w] ? e.kind : w), 'ok');
  const showLabels = edges.length <= 40;
  // open fitted to where the agents are: their bounding box with room around it
  const fit = fitBox(nodes.map((a) => mapPosition(a.lat!, a.lon!)));
  const curves = edges.map((e, i) => ({
    e,
    ...arc(e.from, e.to, e.both ? 0.12 : 0.17, 0.4 + 0.25 * ((i * 0.381) % 1)),
  }));
  return html`<div class="card"><div class="wmap" data-zoom data-fit="${fit}" role="img" aria-label="World map of the agents with a line for each path between them"><div class="wstage">
      <div class="wmap-land"></div>
      <svg class="wmap-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${curves.map(({ e, d }) => html`<path class="mline ${e.kind}" d="${d}" style="--i:${e.shade}" vector-effect="non-scaling-stroke"><title>${e.title}</title></path>`)}</svg>
      ${showLabels ? curves.filter(({ e }) => e.label && Math.hypot(e.from.lon! - e.to.lon!, (e.from.lat! - e.to.lat!) * 1.8) > 12).map(({ e, mid }) => html`<span class="mline-lab ${e.kind}" style="left:${mid.x}%;top:${mid.y}%" title="${e.title}">${dir === 'each' ? '→ ' : ''}${e.label}</span>`) : ''}
      ${nodes.map((a) => {
        const p = mapPosition(a.lat!, a.lon!);
        const k = state(a);
        return html`<span class="mk s-${k === 'ok' ? 'ok' : 'bad'} mk-name" style="left:${p.x}%;top:${p.y}%" title="${a.name}${a.place ? ` · ${a.place}` : ''}"><i>${a.name}</i></span>`;
      })}</div></div>
    <div class="wmap-key"><span><i class="s-ok"></i>agent</span><span><svg width="26" height="8" aria-hidden="true"><path d="M0 4 H26" class="mline ok" style="stroke-width:3;opacity:1"/></svg>path is fine</span><span><svg width="26" height="8" aria-hidden="true"><path d="M0 4 H26" class="mline bad" style="stroke-width:3;opacity:1"/></svg>over a limit</span><span><svg width="26" height="8" aria-hidden="true"><path d="M0 4 H26" class="mline down" style="stroke-width:3;opacity:1"/></svg>no answer</span>
      <span class="mut">${every.length > LINES ? `The ${LINES} worst of ${every.length} lines` : `${edges.length} line${edges.length === 1 ? '' : 's'}`}${dir === 'worst' ? ', each the worse of the two directions' : ', one per direction'}. Short lines show their figures when you hover them. Zoom and drag the map to see them apart.</span></div>
    ${unplaced.length ? html`<p class="mut" style="margin:8px 0 0">${unplaced.map((a) => a.name).join(', ')} ${unplaced.length === 1 ? 'has' : 'have'} no place on the map, so ${unplaced.length === 1 ? 'its' : 'their'} paths are only in the matrix. <a href="/agents">Place ${unplaced.length === 1 ? 'it' : 'them'} on the Agents page.</a></p>` : ''}</div>`;
}

export function meshPage(
  u: User,
  d: { mesh: Mesh; metric: 'rtt' | 'loss'; view?: 'matrix' | 'map'; dir?: 'worst' | 'each' },
) {
  const m = d.mesh;
  const maxRtt = Math.max(0, ...[...m.paths.values()].map((p) => p.rtt ?? 0));
  const attention = [...m.paths.entries()]
    .filter(([, p]) => p.status !== 'ok')
    .map(([k, p]) => ({ from: m.rows.find((r) => r.id === k.split('|')[0])?.name ?? '?', p }));
  const rules = firewallRules(m);
  const view = d.view === 'map' ? 'map' : 'matrix',
    dir = d.dir === 'each' ? 'each' : 'worst';
  const href = (o: { metric?: string; view?: string; dir?: string }) =>
    `/mesh?${m.check ? `check=${m.check.id}&` : ''}metric=${o.metric ?? d.metric}&view=${o.view ?? view}&dir=${o.dir ?? dir}`;
  const toggle = (id: 'rtt' | 'loss', label: string) =>
    html`<a href="${href({ metric: id })}" class="${d.metric === id ? 'on' : ''}">${label}</a>`;
  return layout(
    'Mesh',
    u,
    '/mesh',
    html`
    ${head('Mesh', 'How your agents reach each other: round trip and packet loss, in both directions, between every pair.')}
    ${sectionTabs(u, '/mesh')}
    ${
      !m.check
        ? html`<div class="card empty"><b>No agent-to-agent check yet</b>Create a check of type <b>Agent mesh</b> and every agent it runs on measures the path to the others. The agents being measured run the echo responder: set <span class="mono">AGENT_ECHO_LISTEN=:7070</span> on them. Keys and addresses are handled for you.<p><a class="btn pri" href="/checks/new?type=a2a">Create an Agent mesh check</a></p></div>`
        : html`
    <form method="get" class="toolbar"><select name="check" aria-label="Agent-to-agent check">${m.checks.map((c) => html`<option value="${c.id}" ${c.id === m.check!.id ? 'selected' : ''}>${c.name}</option>`)}</select><input type="hidden" name="metric" value="${d.metric}"><input type="hidden" name="view" value="${view}"><input type="hidden" name="dir" value="${dir}"><button class="btn">Show</button>
      <div class="seg" style="margin-left:auto"><a href="${href({ view: 'matrix' })}" class="${view === 'matrix' ? 'on' : ''}">Matrix</a><a href="${href({ view: 'map' })}" class="${view === 'map' ? 'on' : ''}">Map</a></div>
      ${view === 'map' ? html`<div class="seg"><a href="${href({ dir: 'worst' })}" class="${dir === 'worst' ? 'on' : ''}">Pairs</a><a href="${href({ dir: 'each' })}" class="${dir === 'each' ? 'on' : ''}">Each direction</a></div>` : ''}
      <div class="seg">${toggle('rtt', 'Round trip')}${toggle('loss', 'Packet loss')}</div></form>
    ${
      m.rows.length > 0 && m.cols.length > 1 && view === 'map'
        ? mapView(m, d.metric, dir)
        : m.rows.length === 0
          ? html`<div class="card empty"><b>No results yet</b>${m.check.name} has not reported. Once the agents it runs on have run it, the matrix appears here.</div>`
          : m.cols.length <= 1
            ? html`<div class="card empty"><b>Nothing to measure yet</b>An agent tests the <i>other</i> agents that run the echo responder. Set <span class="mono">AGENT_ECHO_LISTEN=:7070</span> on at least two agents.</div>`
            : html`
    <div class="card" style="overflow-x:auto"><table class="mesh"><thead><tr><th>from \\ to</th>${m.cols.map((c) => html`<th title="${c.host}:${c.port}"><span>${c.name}</span></th>`)}</tr></thead><tbody>
      ${m.rows.map(
        (r) =>
          html`<tr><th>${r.name}<div class="mut" style="font-weight:400;font-size:11px">${timeAgo(r.measured)}</div></th>${m.cols.map(
            (c) => {
              const x = cell(m.paths.get(`${r.id}|${c.id}`), d.metric, maxRtt, r.id === c.id);
              return html`<td class="${x.cls}" style="--i:${x.shade}" title="${x.title}">${x.text}</td>`;
            },
          )}</tr>`,
      )}</tbody></table>
      <p class="mut" style="margin:10px 0 0">Rows measure, columns are measured. ${d.metric === 'rtt' ? 'Shading follows the round-trip time.' : 'Shading follows the loss.'} <b>blocked</b>: neither UDP nor TCP gets an answer (a firewall, or an unreachable address). <b>closed</b>: the machine answers, nothing listens. <b>UDP</b>: TCP connects but UDP does not. Hover a cell for the details, including loss on the way there and on the way back.</p></div>`
    }
    ${attention.length ? html`<h2>Paths that need attention</h2><div class="card"><table><tr><th>Path</th><th>What</th></tr>${attention.map(({ from, p }) => html`<tr><td><b>${from}</b> → <b>${p.name}</b> <span class="mono mut">${p.host}:${p.port}</span></td><td>${p.status === 'unreachable' ? html`<span class="badge bad">${(CLASS[p.class] ?? CLASS[''])[0]}</span> ${p.error || (CLASS[p.class] ?? CLASS[''])[1]}` : html`<span class="badge warn">Over a limit</span> ${p.error}`}</td></tr>`)}</table></div>` : ''}
    ${
      rules.length
        ? html`<h2>What to allow in a firewall</h2><div class="card"><p class="mut" style="margin:0 0 8px">An agent being measured has to accept connections from the agents that measure it. Allow <b>UDP and TCP</b> on the port into each of these, from the addresses listed (as this server sees them: if an agent reaches the others from a different address, use that one).</p>
      <table><tr><th>Into</th><th>Port</th><th>From</th><th>Now</th></tr>${rules.map(
        (
          r,
        ) => html`<tr><td><b>${r.to.name}</b> <span class="mono mut">${r.host}</span>${r.to.addressDeclared ? '' : html` <span class="mut" title="This is the address the server sees this agent connect from. If other agents should use a different one (a private address, or a name), set AGENT_ECHO_ADDRESS on the agent.">(seen address)</span>`}</td><td class="mono">${r.port}</td>
        <td>${r.from.length ? r.from.map((f) => html`<span class="chip">${f.name}${f.seenIp ? html`<span class="mono" style="margin-left:6px">${f.seenIp}</span>` : ''}</span> `) : html`<span class="mut">no other agent measures it</span>`}</td>
        <td>${r.blocked.length ? html`<span class="badge bad">Blocked from ${r.blocked.map((b) => b.from).join(', ')}</span>` : r.from.length ? html`<span class="badge ok">Reachable</span>` : ''}</td></tr>`,
      )}</table></div>`
        : ''
    }
    ${m.silent.length ? html`<h2>Agents that are not listening</h2><div class="card"><p class="mut" style="margin:0 0 6px">These are online but do not run the echo responder, so nothing can measure the path to them. Set <span class="mono">AGENT_ECHO_LISTEN=:7070</span> on each (and <span class="mono">AGENT_ECHO_ADDRESS</span> if other agents reach it at a different address than the one this server sees).</p>${m.silent.map((a) => html`<span class="chip">${a.name}</span> `)}</div>` : ''}`
    }`,
  );
}
