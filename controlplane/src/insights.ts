import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sectionTabs } from './pages.kit';
import type { User } from './auth';
import type { Db } from './db';
import { hostOf, OutsideView, type Corroboration } from './outside';
import { loadPaths, pickUpstream, type Upstream } from './upstream';
import { explainIncident, incidentHref, type Explanation } from './rootcause';
import { ago as agoSecs, dot, html, layout, when, type Input } from './views';

/**
 * Network insights: when several of your own vantage points (agents and enrolled devices) fail at
 * once, say so as one incident,
 * how widespread it is, and who is probably responsible. This is built from your own measurements,
 * not from a view of the whole internet:
 * "five of six sites cannot reach checkout, and the path stops inside AS64500" is knowable here;
 * "the internet is having a bad day" is not.
 */
export interface Incident {
  kind: 'service' | 'isp';
  /** network: the way to the target is the question (ping, traceroute, tcp, dns, ...). service: an application answered badly or not at all. */
  group?: 'network' | 'service';
  check?: string;
  checkId?: string;
  test?: string;
  start: Date;
  end: Date | null;
  agents: string[];
  sites: string[];
  total: number;
  scope: 'everywhere' | 'some sites' | 'one site';
  suspect: { asn: number | null; org: string | null; hop: number | null; share: number } | null;
  failedRuns: number;
  /** The network that every failing path crosses and no working path does, when the paths are known. */
  upstream?: Upstream | null;
  /** What public routing data says, when OUTSIDE_DATA is on. */
  outside?: Corroboration | null;
  target?: string;
  summary: string;
  /** The ranked causes, when they were worked out for this page. */
  why?: Explanation;
}

const NETWORK_TYPES = new Set([
  'traceroute',
  'ping',
  'tcp',
  'dns',
  'bgp',
  'ntp',
  'udp',
  'snmp',
  'perf',
  'ssh',
]);
const MIN_CONSECUTIVE = 2; // one failed run is a blip, the same rule alerts and SLAs use

/** [start, end|null) intervals of two or more failed runs in a row, per agent. */
function intervals(
  runs: { ts: Date; failed: boolean; uid: string; hop: number | null }[],
  staleMs: number,
): { start: Date; end: Date | null; uids: string[] }[] {
  const out: { start: Date; end: Date | null; uids: string[] }[] = [];
  let cur: { start: Date; uids: string[] } | null = null;
  for (const r of runs) {
    if (r.failed) {
      cur ??= { start: r.ts, uids: [] };
      cur.uids.push(r.uid);
      continue;
    }
    if (cur && cur.uids.length >= MIN_CONSECUTIVE)
      out.push({ start: cur.start, end: r.ts, uids: cur.uids });
    cur = null;
  }
  // Still failing at the last run. If that run is old (the check was paused or the agent went away)
  // nothing is being observed, so it is not ongoing.
  const last = runs[runs.length - 1];
  if (cur && cur.uids.length >= MIN_CONSECUTIVE)
    out.push({
      start: cur.start,
      end: last && Date.now() - last.ts.getTime() > staleMs ? last.ts : null,
      uids: cur.uids,
    });
  return out;
}

export async function networkIncidents(db: Db, orgId: string, hours = 24): Promise<Incident[]> {
  // Who ran each check in the window, from the narrow org/time index: every agent counts towards how widespread an
  // outage is, but only the pairs that failed at least once can have one, so only their runs are read in full.
  const inWindow = `r.org_id = $1 AND r.ts > now() - make_interval(hours => $2) AND NOT r.maintenance AND NOT r.manual AND r.agent_uuid IS NOT NULL`;
  const [pairs, failing] = await Promise.all([
    db.query<{
      check_id: string;
      name: string;
      type: string;
      target: string;
      interval_seconds: number;
      agent_uuid: string;
      agent_id: string;
      agent_site: string | null;
    }>(
      `SELECT p.check_id, c.name, c.type, c.target, c.interval_seconds, p.agent_uuid, a.name AS agent_id, p.agent_site
       FROM (SELECT r.check_id, r.agent_uuid, min(r.agent_site) AS agent_site FROM runs r WHERE ${inWindow} GROUP BY 1, 2) p
       JOIN checks c ON c.id = p.check_id AND c.enabled JOIN agents a ON a.id = p.agent_uuid`,
      [orgId, hours],
    ),
    db.query<{
      uid: string;
      ts: Date;
      status: string;
      check_id: string;
      agent_uuid: string;
      problem_hop: number | null;
    }>(
      `SELECT r.uid, r.ts, r.status, r.check_id, r.agent_uuid, r.problem_hop FROM runs r
       WHERE ${inWindow} AND (r.check_id, r.agent_uuid) IN (SELECT r.check_id, r.agent_uuid FROM runs r WHERE ${inWindow} AND r.status = 'failed')
       ORDER BY r.ts`,
      [orgId, hours],
    ),
  ]);
  const info = new Map<string, { type: string; staleMs: number }>();
  const byCheck = new Map<
    string,
    Map<
      string,
      {
        name: string;
        agent: string;
        site: string;
        runs: { ts: Date; failed: boolean; uid: string; hop: number | null }[];
      }
    >
  >();
  const names = new Map<string, string>();
  const targets = new Map<string, string>();
  for (const r of pairs.rows) {
    names.set(r.check_id, r.name);
    targets.set(r.check_id, r.target);
    info.set(r.check_id, {
      type: r.type,
      staleMs: Math.max(600, 3 * Number(r.interval_seconds)) * 1000,
    });
    const agents = byCheck.get(r.check_id) ?? new Map();
    byCheck.set(r.check_id, agents);
    agents.set(r.agent_uuid, {
      name: r.name,
      agent: r.agent_id,
      site: r.agent_site ?? r.agent_id,
      runs: [],
    });
  }
  for (const r of failing.rows)
    byCheck
      .get(r.check_id)
      ?.get(r.agent_uuid)
      ?.runs.push({ ts: r.ts, failed: r.status === 'failed', uid: r.uid, hop: r.problem_hop });
  const incidents: Incident[] = [];
  for (const [checkId, agents] of byCheck) {
    const total = agents.size;
    // every agent's outages, then merge the ones that overlap in time into one incident
    const all = [...agents.entries()].flatMap(([id, a]) =>
      intervals(a.runs, info.get(checkId)!.staleMs).map((iv) => ({
        id,
        agent: a.agent,
        site: a.site,
        ...iv,
      })),
    );
    all.sort((x, y) => x.start.getTime() - y.start.getTime());
    let group: typeof all = [];
    let groupEnd: number | null = 0;
    const flush = async () => {
      if (!group.length) return;
      const end = group.some((g) => g.end === null)
        ? null
        : new Date(Math.max(...group.map((g) => g.end!.getTime())));
      const uids = group.flatMap((g) => g.uids);
      const sites = [...new Set(group.map((g) => g.site))];
      const agentNames = [...new Set(group.map((g) => g.agent))];
      const totalSites = new Set([...agents.values()].map((a) => a.site)).size;
      const scope: Incident['scope'] =
        sites.length >= totalSites && totalSites > 1
          ? 'everywhere'
          : sites.length > 1
            ? 'some sites'
            : totalSites === 1
              ? 'everywhere'
              : 'one site';
      incidents.push({
        kind: 'service',
        group: NETWORK_TYPES.has(info.get(checkId)!.type) ? 'network' : 'service',
        check: names.get(checkId),
        checkId,
        start: group[0].start,
        end,
        agents: agentNames,
        sites,
        total,
        scope,
        suspect: await suspectOf(db, uids),
        failedRuns: uids.length,
        upstream: await upstreamFor(
          db,
          checkId,
          group.map((g) => g.id),
          [...agents.keys()],
          group[0].start,
          end,
        ),
        target: targets.get(checkId),
        summary: '',
      });
      group = [];
    };
    for (const iv of all) {
      if (group.length && groupEnd !== null && iv.start.getTime() > groupEnd) await flush();
      group.push(iv);
      groupEnd = group.some((g) => g.end === null)
        ? null
        : Math.max(...group.map((g) => g.end!.getTime()));
    }
    await flush();
  }
  for (const i of incidents) {
    const name = i.check ?? 'a check';
    i.summary =
      i.scope === 'everywhere'
        ? `${name} is unreachable from ${i.sites.length === 1 ? 'its site' : `every site (${i.sites.length})`}: the service itself, or its provider, is the likely cause`
        : i.scope === 'some sites'
          ? `${name} is unreachable from ${i.sites.length} of ${i.total} vantage points (${i.sites.join(', ')}) but reachable from the rest: the path from those sites is the likely cause`
          : `${name} fails only from ${i.sites[0]}: look at that site's network or agent first`;
    if (i.suspect?.org)
      i.summary += `. The path breaks inside ${i.suspect.org}${i.suspect.asn ? ` (AS${i.suspect.asn})` : ''}`;
    if (
      i.upstream &&
      i.upstream.confidence === 'likely' &&
      !(i.suspect?.asn && i.suspect.asn === i.upstream.asn)
    )
      i.summary += `. ${i.upstream.summary}`;
  }
  return incidents.sort((a, b) => b.start.getTime() - a.start.getTime());
}

/** The verdict from the paths of the failing agents against the working ones (see upstream.ts). */
async function upstreamFor(
  db: Db,
  checkId: string,
  failingIds: string[],
  allIds: string[],
  from: Date,
  to: Date | null,
): Promise<Upstream | null> {
  const failing = [...new Set(failingIds)];
  const paths = await loadPaths(db, checkId, allIds, from, to);
  return pickUpstream(
    failing.map((id) => paths.get(id)).filter((p): p is NonNullable<typeof p> => !!p),
    allIds
      .filter((id) => !failing.includes(id))
      .map((id) => paths.get(id))
      .filter((p): p is NonNullable<typeof p> => !!p),
  );
}

/** Where the traceroute stops being healthy for the failing runs: the most common (ASN, organisation) at the problem hop. */
async function suspectOf(db: Db, uids: string[]): Promise<Incident['suspect']> {
  if (!uids.length) return null;
  const { rows } = await db.query(
    `SELECT h.asn, h.org, h.hop, count(*)::int AS n FROM runs r JOIN hops h ON h.run_uid = r.uid AND h.hop = r.problem_hop
     WHERE r.uid = ANY($1) AND r.problem_hop IS NOT NULL AND h.org IS NOT NULL AND h.org <> 'private' GROUP BY h.asn, h.org, h.hop ORDER BY n DESC LIMIT 1`,
    [uids.slice(0, 500)],
  );
  if (!rows[0]) return null;
  return {
    asn: rows[0].asn,
    org: rows[0].org,
    hop: rows[0].hop,
    share: Math.round((100 * rows[0].n) / Math.min(uids.length, 500)),
  };
}

/** Internet providers where most enrolled devices fail a test right now: the problem is the provider, not the service. */
export async function providerIncidents(db: Db, orgId: string): Promise<Incident[]> {
  const { rows } = await db.query(
    `WITH latest AS (SELECT DISTINCT ON (r.endpoint_id, r.test_id) r.endpoint_id, r.test_id, r.status, r.asn, r.isp, r.ts FROM endpoint_results r WHERE r.org_id = $1 AND r.ts > now() - interval '30 minutes' ORDER BY r.endpoint_id, r.test_id, r.ts DESC),
          totals AS (SELECT test_id, count(*)::int AS devices, count(*) FILTER (WHERE status <> 'passed')::int AS failing FROM latest GROUP BY test_id)
     SELECT t.name, l.test_id, l.asn, l.isp, count(*)::int AS devices, count(*) FILTER (WHERE l.status <> 'passed')::int AS failing, min(l.ts) FILTER (WHERE l.status <> 'passed') AS since, tt.devices AS all_devices, tt.failing AS all_failing
     FROM latest l JOIN endpoint_tests t ON t.id = l.test_id JOIN totals tt ON tt.test_id = l.test_id WHERE l.isp IS NOT NULL GROUP BY t.name, l.test_id, l.asn, l.isp, tt.devices, tt.failing
     HAVING count(*) >= 2 AND count(*) FILTER (WHERE l.status <> 'passed') * 2 >= count(*) ORDER BY failing DESC`,
    [orgId],
  );
  return rows.map((r) => ({
    kind: 'isp' as const,
    test: r.name,
    start: new Date(r.since),
    end: null,
    agents: [],
    sites: [r.isp],
    total: r.devices,
    scope: (r.all_failing === r.failing ? 'some sites' : 'some sites') as Incident['scope'],
    suspect: {
      asn: r.asn,
      org: r.isp,
      hop: null,
      share: Math.round((100 * r.failing) / r.devices),
    },
    failedRuns: r.failing,
    summary: `${r.failing} of ${r.devices} devices on ${r.isp}${r.asn ? ` (AS${r.asn})` : ''} fail "${r.name}"${r.all_devices > r.devices ? `, while ${r.all_devices - r.devices} device${r.all_devices - r.devices === 1 ? '' : 's'} on other providers ${r.all_failing - r.failing === 0 ? 'are fine' : 'are mostly fine'}` : ''}: the provider is the likely cause`,
  }));
}

const ago = (d: Date) => agoSecs((Date.now() - d.getTime()) / 1000);
const dur = (a: Date, b: Date | null) => {
  const m = Math.max(1, Math.round(((b ?? new Date()).getTime() - a.getTime()) / 60000));
  return m >= 120 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
};

/**
 * Adds the outside view to the incidents that are ongoing or recent: the destination's visibility
 * to the world's route collectors, and whether the network the
 * failing paths cross has withdrawn address ranges. A bounded number, within a time budget, so the
 * page never waits long for a service it does not control.
 */
export async function annotateOutside(
  incidents: Incident[],
  outside: OutsideView,
  budgetMs = 7000,
): Promise<void> {
  if (!outside.enabled) return;
  const day = Date.now() - 86_400_000;
  const todo = incidents
    .filter(
      (i) =>
        i.kind === 'service' &&
        i.target &&
        hostOf(i.target) &&
        (i.end === null || i.start.getTime() > day),
    )
    .slice(0, 6);
  const work = Promise.all(
    todo.map(async (i) => {
      const asn = i.upstream?.asn
        ? { asn: i.upstream.asn, org: i.upstream.org }
        : i.suspect?.asn
          ? { asn: i.suspect.asn, org: i.suspect.org }
          : null;
      try {
        i.outside = await outside.assess(i.target!, asn, i.start);
      } catch {
        i.outside = null;
      }
    }),
  );
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    work,
    new Promise((r) => {
      timer = setTimeout(r, budgetMs);
    }),
  ]);
  clearTimeout(timer);
}

const CONF: Record<Explanation['confidence'], string> = {
  strong: 'Strong evidence',
  likely: 'Likely',
  possible: 'Possible',
  unclear: 'Unclear',
};

const WHY_CSS = html`<style>.why{margin:10px 0;padding:12px 14px;border-radius:10px;border:1px solid var(--line,rgba(127,127,127,.25));background:var(--bg2,rgba(127,127,127,.06))}
  .why .v{font-weight:600;display:block;margin:6px 0 2px}.why .r{opacity:.85}.why .go{margin-top:8px}</style>`;
const whyBox = (i: Incident, w: Explanation) =>
  html`<div class="why"><span class="badge ${w.confidence === 'strong' || w.confidence === 'likely' ? 'warn' : 'muted'}">${CONF[w.confidence]}</span><span class="v">${w.verdict}.</span><span class="r">${w.headline.slice(w.verdict.length + 2)}</span><br><a class="btn sm go" href="${incidentHref(i)}">Why we think so</a></div>`;

/** One incident, with the causes ranked and the evidence for and against each one. */
export function incidentPage(u: User, i: Incident, w: Explanation): string {
  const ev = (e: { text: string; href?: string }) =>
    html`<li>${e.text}${e.href ? html` <a href="${e.href}">see</a>` : ''}</li>`;
  const cause = (c: Explanation['causes'][number], n: number) =>
    html`<div class="card cause"><div class="sp" style="gap:10px"><span class="rank">${n + 1}</span><b>${c.title}</b>${c.against.length ? html`<span class="badge muted">evidence against it</span>` : n === 0 ? html`<span class="badge warn">${CONF[w.confidence]}</span>` : ''}</div>
      <div class="cols"><div><h4>For</h4><ul class="evid for">${c.for.map(ev)}</ul></div>${c.against.length ? html`<div><h4>Against</h4><ul class="evid against">${c.against.map(ev)}</ul></div>` : ''}</div></div>`;
  return layout(
    `Why: ${i.check ?? 'incident'}`,
    u,
    '/insights',
    html`<style>.why{margin:8px 0;padding:10px 12px;border-radius:8px;background:var(--bg2,rgba(127,127,127,.08))}.why a:not(.btn){margin-left:6px}
      .cause .rank{display:inline-grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--bg2,rgba(127,127,127,.15));font-weight:600}
      .cause .cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:16px;margin-top:8px}.cause h4{margin:0 0 4px;font-size:.85em;text-transform:uppercase;letter-spacing:.04em;opacity:.7}
      .evid{margin:0;padding-left:18px}.evid li{margin:4px 0}.evid.against li{opacity:.85}
      .tl{list-style:none;margin:0;padding:0;border-left:2px solid var(--line,rgba(127,127,127,.3))}.tl li{position:relative;padding:4px 0 8px 16px}.tl li::before{content:'';position:absolute;left:-6px;top:9px;width:10px;height:10px;border-radius:50%;background:var(--mut,#888)}
      .tl li.bad::before{background:var(--bad,#d33)}.tl li.warn::before{background:var(--warn,#d90)}.tl li.ok::before{background:var(--ok,#2a2)}.tl li.info::before{background:var(--acc,#36c)}.tl time{font-variant-numeric:tabular-nums;opacity:.75;margin-right:8px}</style>
    <div class="head"><div><a class="mut" href="/insights">Incidents</a><h1>${i.check ?? 'Incident'}</h1><div class="sub">${i.end === null ? 'Ongoing' : 'Resolved'} · started ${when(i.start)} (${ago(i.start)}) · ${i.end === null ? 'lasting' : 'lasted'} ${dur(i.start, i.end)} · ${i.sites.length} of ${i.total} vantage point${i.total === 1 ? '' : 's'}</div></div>${i.checkId ? html`<a class="btn right" href="/checks/${i.checkId}">Open check</a>` : ''}</div>
    <div class="banner ${i.end === null ? 'bad' : 'ok'}" role="status"><div><b>${w.verdict}.</b> ${w.reason}</div></div>
    <h2>What could explain it</h2>
    <p class="mut">Ranked by whether anything speaks against a cause, then by how many independent observations speak for it. No score is invented: every observation is listed, so you can check the reasoning.</p>
    ${w.causes.length ? w.causes.map(cause) : html`<div class="card empty"><b>No cause stands out yet</b>An incident that has just started has few runs to compare; this page fills in as more arrive.</div>`}
    ${w.ruledOut.length ? html`<h2>Ruled out</h2>${w.ruledOut.map((c) => html`<div class="card"><b>${c.title}</b><ul class="evid against">${c.against.map(ev)}</ul></div>`)}` : ''}
    <h2>Timeline</h2>
    <div class="card"><ul class="tl">${w.timeline.map((t) => html`<li class="${t.tone}"><time>${when(t.at)}</time>${t.href ? html`<a href="${t.href}">${t.text}</a>` : t.text}</li>`)}</ul></div>
    <p class="mut">Built from your own agents, the devices enrolled with the endpoint agent, the routes their traceroutes took, packet captures of failed runs, the changes recorded under Changes and the check's own history${i.outside ? ', and public routing data' : ''}.</p>`,
  );
}

export function insightsPage(
  u: User,
  d: {
    incidents: Incident[];
    providers: Incident[];
    hours: number;
    group?: string;
    outsideOn?: boolean;
  },
) {
  const g = d.group === 'network' || d.group === 'service' ? d.group : '';
  const all = [
    ...(g === 'service' ? [] : d.providers),
    ...d.incidents.filter((i) => !g || i.group === g),
  ];
  const ongoing = all.filter((i) => i.end === null);
  const card = (
    i: Incident,
  ) => html`<div class="card"><div class="sp" style="gap:10px;flex-wrap:wrap">${dot(i.end === null ? 'bad' : 'ok')}<b>${i.kind === 'isp' ? `Provider problem: ${i.suspect?.org}` : i.check}</b>
      <span class="badge ${i.end === null ? 'bad' : 'muted'}">${i.end === null ? 'ongoing' : 'resolved'}</span><span class="chip">${i.kind === 'isp' ? 'network' : i.group}</span><span class="chip">${i.kind === 'isp' ? `${i.failedRuns} of ${i.total} devices` : i.scope}</span>
      ${i.checkId ? html`<a class="btn sm right" href="/checks/${i.checkId}">Open check</a>` : html`<a class="btn sm right" href="/endpoints/tests">App experience</a>`}</div>
    ${i.why ? whyBox(i, i.why) : ''}
    ${i.why ? '' : html`<p style="margin:8px 0">${i.summary}.</p>`}
    <div class="facts"><div><span>Started</span>${when(i.start)} (${ago(i.start)})</div><div><span>${i.end === null ? 'Lasting' : 'Lasted'}</span>${dur(i.start, i.end)}</div>
      ${i.kind === 'service' ? html`<div><span>Affected sites</span>${i.sites.join(', ')}</div><div><span>Failed runs</span>${i.failedRuns}</div>` : ''}
      ${i.upstream && i.kind === 'service' ? html`<div><span>${i.upstream.confidence === 'likely' ? 'Likely upstream' : 'Possible upstream'}</span>${i.upstream.org ?? ''} (AS${i.upstream.asn}): ${i.upstream.failingOn} of ${i.upstream.failing} failing paths${i.upstream.healthy ? `, ${i.upstream.healthyOn} of ${i.upstream.healthy} working` : ''}</div>` : ''}
      ${i.suspect && i.kind === 'service' ? html`<div><span>Path stops in</span>${i.suspect.org}${i.suspect.asn ? ` (AS${i.suspect.asn})` : ''}, hop ${i.suspect.hop}</div>` : ''}</div>
    ${
      i.outside
        ? html`<div class="outside"><div class="sp" style="gap:8px"><b>Seen from outside</b><span class="badge ${i.outside.verdict === 'outside' ? 'bad' : i.outside.verdict === 'inside' ? 'ok' : 'muted'}">${i.outside.verdict === 'outside' ? 'the wider internet shows it too' : i.outside.verdict === 'inside' ? 'routing looks normal' : 'inconclusive'}</span></div>
      <ul>${i.outside.findings.map((f) => html`<li class="${f.tone}">${f.text}</li>`)}</ul>
      <p class="mut">${i.outside.source}, checked ${when(i.outside.checkedAt)}. Routing only: an application that is down on a healthy network does not show here.</p></div>`
        : ''
    }</div>`;
  return layout(
    'Incidents',
    u,
    '/insights',
    html`${WHY_CSS}
    <div class="head"><div><h1>Incidents</h1><div class="sub">Failing checks grouped into incidents: how widespread each one is, and whether the way to the target or the service itself is the likelier cause. Paused checks and on-demand tests are left out. Built from your own agents and enrolled devices.</div></div></div>
    ${sectionTabs(u, '/insights')}
    <div class="toolbar"><div class="seg">${[
      ['', 'All'],
      ['network', 'Network path'],
      ['service', 'Services'],
    ].map(
      ([k, l]) =>
        html`<a href="/insights?hours=${d.hours}${k ? `&group=${k}` : ''}" class="${g === k ? 'on' : ''}" title="${k === 'network' ? 'Ping, traceroute, TCP, DNS, BGP, NTP, SNMP and similar: the way to the target' : k === 'service' ? 'HTTP, browser, API and other checks of an application' : ''}">${l}</a>`,
    )}</div>
      <div class="seg">${[
        [6, '6 hours'],
        [24, '24 hours'],
        [72, '3 days'],
        [168, '7 days'],
      ].map(
        ([h, l]) =>
          html`<a href="/insights?hours=${h}${g ? `&group=${g}` : ''}" class="${d.hours === h ? 'on' : ''}">${l}</a>`,
      )}</div></div>
    ${ongoing.length ? html`<div class="banner bad">${dot('bad')}<b>${ongoing.length} incident${ongoing.length === 1 ? '' : 's'} ongoing</b></div>` : html`<div class="banner ok">${dot('ok')}<b>Nothing is failing across your vantage points right now</b></div>`}
    ${all.length ? all.map(card) : html`<div class="card empty"><b>No incidents in the last ${d.hours} hours</b>An incident needs two or more failed runs in a row from at least one agent. Several agents failing at once shows up here as one.</div>`}
    ${d.outsideOn ? '' : html`<p class="mut">To compare incidents with public routing data (how many of the world's route collectors see the destination, and whether the network on the failing paths withdrew address ranges), set <span class="mono">OUTSIDE_DATA=ripestat</span>. It sends the destination's address and an AS number to RIPEstat, so it is off by default.</p>`}<p class="mut">Scope compares the agents that run each check. A path that stops inside a provider comes from traceroute checks; other checks show scope only. This is a view from your own locations, not from the whole internet.</p>`,
  );
}

export function registerInsights(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
  outside: OutsideView = new OutsideView(false),
): void {
  const U = (req: FastifyRequest): User => req.user!;
  ui.get('/insights', async (req, reply) => {
    const h = Number((req.query as Input).hours);
    const hours = [6, 24, 72, 168].includes(h) ? h : 24;
    const [incidents, providers] = await Promise.all([
      networkIncidents(db, U(req).orgId, hours),
      providerIncidents(db, U(req).orgId),
    ]);
    await annotateOutside(incidents, outside);
    // the causes of the most recent incidents, so each card can say what it points at
    for (const i of incidents.filter((x) => x.kind === 'service' && x.checkId).slice(0, 8))
      i.why = await explainIncident(db, U(req).orgId, i).catch(() => undefined);
    return page(
      reply,
      insightsPage(U(req), {
        incidents,
        providers,
        hours,
        group: String((req.query as Input).group ?? ''),
        outsideOn: outside.enabled,
      }),
    );
  });
  ui.get('/insights/incident', async (req, reply) => {
    const q = req.query as Input;
    const check = String(q.check ?? '');
    const start = new Date(String(q.start ?? ''));
    if (!/^[0-9a-f-]{36}$/i.test(check) || isNaN(start.getTime()))
      return reply.code(400).send('An incident is named by its check and when it started.');
    const hours = Math.min(
      24 * 30,
      Math.max(6, Math.ceil((Date.now() - start.getTime()) / 3_600_000) + 1),
    );
    const all = await networkIncidents(db, U(req).orgId, hours);
    const inc = all.find(
      (i) => i.checkId === check && Math.abs(i.start.getTime() - start.getTime()) < 1000,
    );
    if (!inc)
      return reply.code(404).send('That incident is not in the history any more (or never was).');
    await annotateOutside([inc], outside);
    return page(reply, incidentPage(U(req), inc, await explainIncident(db, U(req).orgId, inc)));
  });
}
