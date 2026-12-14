import type { Db } from './db';
import { failureReason } from './failurereason';
import type { Incident } from './insights';
import { hostOf } from './outside';
import { networkPath } from './routehistory';

/**
 * Why an incident happened, as a ranked list of causes, each with the evidence for it and against it.
 *
 * VantageProbe sees a failure from three angles that most tools keep apart: its own agents (in data centres and clouds), the people's devices
 * (endpoint agents) and the network path between them, plus the changes a team records. This puts them side by side for one incident and
 * says which cause they point at. Nothing is weighted by a made-up score: a cause is ranked by whether anything speaks against it, then by
 * how many independent observations speak for it, and the page shows every one of them, so a reader can check the reasoning.
 */

export interface Evidence {
  text: string;
  href?: string;
}

export type CauseId =
  | 'service'
  | 'change'
  | 'path'
  | 'provider'
  | 'site'
  | 'dns'
  | 'tls'
  | 'routing';

export interface Cause {
  id: CauseId;
  title: string;
  for: Evidence[];
  against: Evidence[];
}

export interface TimelineEvent {
  at: Date;
  text: string;
  tone: 'bad' | 'warn' | 'ok' | 'info';
  href?: string;
}

export interface Explanation {
  /** The verdict and its main reason, as one line. */
  headline: string;
  /** The verdict alone ("Most likely the network path from Dallas and Paris"). */
  verdict: string;
  /** The strongest observation behind it. */
  reason: string;
  confidence: 'strong' | 'likely' | 'possible' | 'unclear';
  causes: Cause[];
  ruledOut: Cause[];
  timeline: TimelineEvent[];
}

/** Everything that was observed around one incident, gathered from the database (see gatherSignals) or built by a test. */
export interface Signals {
  check: string;
  checkId?: string;
  start: Date;
  end: Date | null;
  scope: Incident['scope'];
  sites: string[];
  /** Sites that run the check and kept passing while the others failed. */
  healthySites: string[];
  failedRuns: number;
  /** Each failure kind (failureReason) and how many of the failed runs had it. */
  kinds: { kind: string; n: number }[];
  /** What packet captures of failed runs said (the verdict sentence), with how many runs said it. */
  captures: { verdict: string; n: number; href?: string }[];
  /** Recorded changes (deploys, config) shortly before the start. */
  changes: { at: Date; kind: string; title: string; url?: string | null }[];
  /** Edits to the check itself shortly before the start. */
  edits: { at: Date; version: number; cause: string; fields: string[]; by: string }[];
  /** Agents whose route through the networks changed between their last passing run and their first failing one. */
  routeChanges: { site: string; at: Date; from: string; to: string }[];
  /** For each failing site, how many of its other checks were failing during the incident, of how many it ran. */
  siteWide: { site: string; failing: number; total: number }[];
  /** Enrolled devices that test the same host during the incident. */
  devices: {
    failing: number;
    total: number;
    isps: { isp: string; failing: number; total: number }[];
  } | null;
  upstream?: Incident['upstream'];
  suspect?: Incident['suspect'];
  outside?: Incident['outside'];
  /** First failure per site, for the timeline. */
  firstFailures: { site: string; at: Date }[];
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const minutesBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 60000);
const hhmm = (d: Date) => d.toISOString().slice(11, 16) + ' UTC';
const list = (xs: string[], max = 4) =>
  xs.length <= 1
    ? (xs[0] ?? '')
    : xs.length <= max
      ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`
      : `${xs.slice(0, max).join(', ')} and ${xs.length - max} more`;

/** The failure kinds that mean the application answered (so the network delivered the request). */
const ANSWERED = new Set([
  'Unexpected status',
  'A check did not pass',
  'Query failed',
  'Sign-in refused',
]);
const share = (s: Signals, pred: (k: string) => boolean) =>
  s.failedRuns
    ? s.kinds.filter((k) => pred(k.kind)).reduce((a, k) => a + k.n, 0) / s.failedRuns
    : 0;

/** Ranks the causes the signals point at. Pure, so every rule can be tested. */
export function explain(s: Signals): Explanation {
  const causes: Cause[] = [];
  const add = (id: CauseId, title: string) => {
    let c = causes.find((x) => x.id === id);
    if (!c) {
      c = { id, title, for: [], against: [] };
      causes.push(c);
    }
    return c;
  };
  const multiSite = s.sites.length + s.healthySites.length > 1;

  // The service itself
  const service = add('service', `${s.check} itself (the application or its host)`);
  if (s.scope === 'everywhere' && s.sites.length > 1)
    service.for.push({
      text: `It fails from every site that tests it (${list(s.sites)}), so the cause is common to all of them.`,
    });
  const answered = share(s, (k) => ANSWERED.has(k));
  if (answered >= 0.5)
    service.for.push({
      text: `In ${Math.round(answered * 100)}% of the failed runs the application answered, but wrongly (${list(s.kinds.filter((k) => ANSWERED.has(k.kind)).map((k) => k.kind.toLowerCase()))}): the network delivered the request.`,
    });
  const refused = share(s, (k) => k === 'Connection refused' || k === 'Port closed');
  if (refused >= 0.5)
    service.for.push({
      text: `The host refused the connection in ${Math.round(refused * 100)}% of the failed runs: it is up, but nothing is listening on the port.`,
    });
  for (const c of s.captures) {
    if (/refused the connection|above the network/.test(c.verdict))
      service.for.push({
        text: `Packet capture (${plural(c.n, 'run')}): ${c.verdict}`,
        href: c.href,
      });
  }
  if (s.devices && s.devices.total >= 2 && s.devices.failing * 2 >= s.devices.total)
    service.for.push({
      text: `${s.devices.failing} of ${s.devices.total} people's devices that test the same host fail too, from their own networks.`,
    });
  if (s.healthySites.length)
    service.against.push({
      text: `${list(s.healthySites)} kept passing at the same time, so the service was up for them.`,
    });
  if (s.devices && s.devices.total >= 2 && s.devices.failing === 0)
    service.against.push({
      text: `All ${s.devices.total} devices that test the same host kept passing.`,
    });

  // A recent change
  if (s.changes.length || s.edits.length) {
    const change = add('change', 'A recent change');
    for (const c of s.changes) {
      const m = minutesBetween(c.at, s.start);
      change.for.push({
        text: `${c.kind[0].toUpperCase() + c.kind.slice(1)} "${c.title}" was recorded ${m <= 0 ? 'as it started' : `${plural(m, 'minute')} before it started`}.`,
        href: c.url ?? undefined,
      });
    }
    for (const e of s.edits) {
      const m = minutesBetween(e.at, s.start);
      change.for.push({
        text: `The check was ${e.cause} by ${e.by} ${m <= 0 ? 'as it started' : `${plural(m, 'minute')} before`}${e.fields.length ? ` (${list(e.fields)})` : ''}: the check, not the service, may be what changed.`,
        href: s.checkId ? `/checks/${s.checkId}#history` : undefined,
      });
    }
  }

  // The network path from the failing sites
  if (multiSite && s.scope !== 'everywhere') {
    const path = add('path', `The network path from ${list(s.sites)}`);
    path.for.push({
      text: `${plural(s.sites.length, 'site')} of ${s.sites.length + s.healthySites.length} fail while ${list(s.healthySites)} reach it: what differs is the way there.`,
    });
    for (const r of s.routeChanges)
      path.for.push({
        text: `${r.site}'s route changed when it started: ${r.from.replace(/>/g, ' → ')} became ${r.to.replace(/>/g, ' → ')}.`,
      });
    for (const c of s.captures)
      if (/nothing answered|sent again|being lost/.test(c.verdict))
        path.for.push({
          text: `Packet capture (${plural(c.n, 'run')}): ${c.verdict}`,
          href: c.href,
        });
    const timeouts = share(s, (k) => k.startsWith('Timed out'));
    if (timeouts >= 0.5)
      path.for.push({
        text: `${Math.round(timeouts * 100)}% of the failed runs timed out without an answer.`,
      });
    if (answered >= 0.5)
      path.against.push({
        text: 'The application answered the failing runs, so their packets got through.',
      });
  } else if (s.routeChanges.length) {
    const path = add('path', 'The network path to the service');
    for (const r of s.routeChanges)
      path.for.push({
        text: `${r.site}'s route changed when it started: ${r.from.replace(/>/g, ' → ')} became ${r.to.replace(/>/g, ' → ')}.`,
      });
    if (answered >= 0.5)
      path.against.push({
        text: 'The application answered the failing runs, so their packets got through.',
      });
  }

  // A network every failing path crosses and no working one does belongs to the path cause, not beside it
  const pathCause = causes.find((c) => c.id === 'path');
  if (pathCause && s.upstream?.confidence === 'likely') {
    pathCause.title += `, through ${s.upstream.org ?? 'a network'} (AS${s.upstream.asn})`;
    pathCause.for.push({
      text: `${s.upstream.org ?? `AS${s.upstream.asn}`} is on ${s.upstream.failingOn} of ${s.upstream.failing} failing paths${s.upstream.healthy ? ` and ${s.upstream.healthyOn} of ${s.upstream.healthy} working ones` : ''}.`,
    });
  }
  const mergedUpstream = !!pathCause && s.upstream?.confidence === 'likely';

  // A provider
  const prov = s.upstream?.org ?? s.suspect?.org ?? null;
  const provAsn = s.upstream?.asn ?? s.suspect?.asn ?? null;
  if (
    (s.upstream && !mergedUpstream) ||
    s.suspect?.org ||
    (s.scope !== 'everywhere' &&
      s.devices &&
      s.devices.isps.some((i) => i.total >= 2 && i.failing * 2 >= i.total))
  ) {
    const name = prov ? `${prov}${provAsn ? ` (AS${provAsn})` : ''}` : 'An internet provider';
    const provider = add('provider', name);
    if (s.upstream && !mergedUpstream)
      provider.for.push({
        text: `${s.upstream.failingOn} of ${s.upstream.failing} failing paths cross it${s.upstream.healthy ? ` and ${s.upstream.healthyOn} of ${s.upstream.healthy} working ones do` : ''} (${s.upstream.confidence}).`,
      });
    if (s.suspect?.org)
      provider.for.push({
        text: `The traceroutes of the failing runs stop inside ${s.suspect.org} at hop ${s.suspect.hop} (${s.suspect.share}% of them).`,
      });
    if (s.outside?.verdict === 'outside')
      provider.for.push({
        text: `Public routing data shows it too: ${
          s.outside.findings
            .filter((f) => f.tone !== 'ok')
            .map((f) => f.text)
            .join(' ') || 'the wider internet sees a problem'
        }`,
      });
    if (s.outside?.verdict === 'inside')
      provider.against.push({ text: 'Public routing data looks normal for the destination.' });
    // devices on one provider failing say little when the service fails from everywhere
    if (s.devices && s.scope !== 'everywhere')
      for (const i of s.devices.isps)
        if (i.total >= 2 && i.failing * 2 >= i.total)
          provider.for.push({
            text: `${i.failing} of ${i.total} devices on ${i.isp} fail the same host.`,
          });
    if (answered >= 0.5)
      provider.against.push({
        text: 'The application answered the failing runs, so the provider delivered them.',
      });
  }

  // One site's own network or agent
  if (s.scope === 'one site' && s.sites.length === 1) {
    const site = add('site', `${s.sites[0]}'s own network or agent`);
    const w = s.siteWide.find((x) => x.site === s.sites[0]);
    if (w && w.total > 0 && w.failing * 2 >= w.total)
      site.for.push({
        text: `${w.failing} of ${w.total} other checks from ${s.sites[0]} failed at the same time.`,
      });
    if (w && w.total >= 2 && w.failing === 0)
      site.against.push({
        text: `Its ${w.total} other checks kept passing, so the site itself is up: the way from it to this service is the question.`,
      });
    if (s.healthySites.length) site.for.push({ text: `${list(s.healthySites)} kept passing.` });
  }

  // The name or the certificate
  const dns = share(s, (k) => k === 'Unknown host');
  if (dns >= 0.5)
    add('dns', 'DNS (the name did not resolve)').for.push({
      text: `${Math.round(dns * 100)}% of the failed runs could not resolve the name${s.healthySites.length ? `, while ${list(s.healthySites)} could` : ''}: the record, its servers, or the resolvers the failing sites use.`,
    });
  const tls = share(s, (k) => k === 'TLS or certificate problem');
  if (tls >= 0.5)
    add('tls', 'The certificate or TLS').for.push({
      text: `${Math.round(tls * 100)}% of the failed runs stopped in the TLS handshake: an expired or wrong certificate, or something intercepting TLS on the way.`,
    });

  // Who the internet says owns the prefix: the announcement changed, whatever the application does
  const origin = share(s, (k) => k === 'Route origin changed');
  if (origin >= 0.5) {
    const routing = add('routing', 'A change in who announces the prefix (BGP origin)');
    routing.for.push({
      text: `${Math.round(origin * 100)}% of the failed runs saw the prefix announced by a network that is not its expected origin: a misconfiguration, a leak or a hijack, and traffic may be going to the wrong place.`,
    });
    if (s.scope === 'everywhere' && s.sites.length > 1)
      routing.for.push({
        text: `Every vantage point (${list(s.sites)}) saw the same announcement, so it is in the global routing table, not one site's view.`,
      });
    if (s.outside?.verdict === 'outside')
      routing.for.push({ text: 'Public routing data shows a problem for the destination too.' });
    service.against.push({
      text: 'These failures are about the route announcement, not the application answering.',
    });
  }

  const live = causes.filter((c) => c.for.length);
  live.sort(
    (a, b) =>
      Number(a.against.length > 0) - Number(b.against.length > 0) || b.for.length - a.for.length,
  );
  const ruledOut = causes.filter((c) => !c.for.length && c.against.length);
  const top = live[0];
  const second = live[1];
  const confidence: Explanation['confidence'] = !top
    ? 'unclear'
    : top.against.length
      ? 'possible'
      : top.for.length >= 3 &&
          (!second || second.against.length > 0 || top.for.length - second.for.length >= 2)
        ? 'strong'
        : top.for.length >= 2
          ? 'likely'
          : 'possible';
  const lead = {
    strong: 'Almost certainly',
    likely: 'Most likely',
    possible: 'Possibly',
    unclear: '',
  }[confidence];
  const verdict = top
    ? `${lead} ${/^(The|A|An) /.test(top.title) ? top.title.charAt(0).toLowerCase() + top.title.slice(1) : top.title}`
    : 'Not enough evidence to say why yet';
  const reason = top ? top.for[0].text : 'The observations so far are below.';
  // a change recorded just before is worth saying even when it is not the top cause
  const recent = s.changes
    .filter((c) => {
      const m = minutesBetween(c.at, s.start);
      return m >= 0 && m <= 30;
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime())[0];
  const headline =
    `${verdict}. ${reason}` +
    (recent && top && top.id !== 'change'
      ? ` ${recent.kind[0].toUpperCase() + recent.kind.slice(1)} "${recent.title}" was recorded ${plural(minutesBetween(recent.at, s.start), 'minute')} before it started.`
      : '');

  const timeline: TimelineEvent[] = [
    ...s.changes.map((c) => ({
      at: c.at,
      text: `${c.kind}: ${c.title}`,
      tone: 'info' as const,
      href: c.url ?? undefined,
    })),
    ...s.edits.map((e) => ({
      at: e.at,
      text: `Check ${e.cause} (v${e.version}) by ${e.by}`,
      tone: 'info' as const,
    })),
    ...s.routeChanges.map((r) => ({
      at: r.at,
      text: `${r.site}: route changed to ${r.to.replace(/>/g, ' → ')}`,
      tone: 'warn' as const,
    })),
    ...s.firstFailures.map((f) => ({
      at: f.at,
      text: `${f.site} starts failing`,
      tone: 'bad' as const,
    })),
    ...(s.end ? [{ at: s.end, text: 'Passing again', tone: 'ok' as const }] : []),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());

  return { headline, verdict, reason, confidence, causes: live, ruledOut, timeline };
}

/** Collects the signals for one incident. Every query is limited to the team and to a window around the incident. */
export async function gatherSignals(db: Db, orgId: string, inc: Incident): Promise<Signals> {
  const checkId = inc.checkId!;
  const end = inc.end ?? new Date();
  const before = new Date(inc.start.getTime() - 60 * 60_000);
  const soon = new Date(inc.start.getTime() + 5 * 60_000);
  const [failed, who, changes, edits, target] = await Promise.all([
    db.query<{
      uid: string;
      ts: Date;
      error: string | null;
      phase: string | null;
      verdict: string | null;
      site: string;
      agent_uuid: string;
    }>(
      `SELECT r.uid, r.ts, r.error, r.extra->'data'->>'failed_phase' AS phase, r.extra->'data'->'capture'->'summary'->>'verdict' AS verdict,
              COALESCE(r.agent_site, a.name) AS site, r.agent_uuid
       FROM runs r JOIN agents a ON a.id = r.agent_uuid
       WHERE r.org_id = $1 AND r.check_id = $2 AND r.ts >= $3 AND r.ts <= $4 AND r.status = 'failed' AND NOT r.maintenance AND NOT r.manual
       ORDER BY r.ts LIMIT 2000`,
      [orgId, checkId, inc.start, end],
    ),
    db.query<{ site: string; agent_uuid: string; failed: number; total: number }>(
      `SELECT COALESCE(r.agent_site, a.name) AS site, r.agent_uuid, count(*) FILTER (WHERE r.status = 'failed')::int AS failed, count(*)::int AS total
       FROM runs r JOIN agents a ON a.id = r.agent_uuid
       WHERE r.org_id = $1 AND r.check_id = $2 AND r.ts >= $3 AND r.ts <= $4 AND NOT r.maintenance AND NOT r.manual GROUP BY 1, 2`,
      [orgId, checkId, inc.start, end],
    ),
    db.query<{ ts: Date; kind: string; title: string; url: string | null }>(
      `SELECT e.ts, e.kind, e.title, e.url FROM change_events e JOIN checks c ON c.id = $2
       WHERE e.org_id = $1 AND e.ts >= $3 AND e.ts <= $4
         AND (e.check_id IS NULL AND e.group_name IS NULL AND e.tag IS NULL OR e.check_id = c.id OR e.group_name = c.group_name OR e.tag = ANY(c.tags))
       ORDER BY e.ts DESC LIMIT 5`,
      [orgId, checkId, before, soon],
    ),
    db.query<{
      created_at: Date;
      version: number;
      cause: string;
      changes: { field: string }[];
      created_by: string;
    }>(
      `SELECT created_at, version, cause, changes, created_by FROM check_versions
       WHERE org_id = $1 AND check_id = $2 AND created_at >= $3 AND created_at <= $4 AND cause NOT IN ('created') ORDER BY created_at DESC LIMIT 3`,
      [orgId, checkId, before, soon],
    ),
    db.query<{ target: string }>('SELECT target FROM checks WHERE id = $1 AND org_id = $2', [
      checkId,
      orgId,
    ]),
  ]);

  const kinds = new Map<string, number>();
  const captures = new Map<string, { n: number; uid: string }>();
  const firsts = new Map<string, Date>();
  const failingAgents = new Map<string, { site: string; first: Date; uid: string }>();
  for (const r of failed.rows) {
    const k = failureReason(r.error, r.phase) ?? 'Other';
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
    if (r.verdict) {
      const c = captures.get(r.verdict) ?? { n: 0, uid: r.uid };
      c.n++;
      captures.set(r.verdict, c);
    }
    if (!firsts.has(r.site)) firsts.set(r.site, r.ts);
    if (!failingAgents.has(r.agent_uuid))
      failingAgents.set(r.agent_uuid, { site: r.site, first: r.ts, uid: r.uid });
  }
  const failingSites = new Set(failed.rows.map((r) => r.site));
  const healthySites = [
    ...new Set(
      who.rows
        .filter((w) => !failingSites.has(w.site) && w.failed === 0 && w.total > 0)
        .map((w) => w.site),
    ),
  ];

  // Route before against route during, for up to six failing agents
  const routeChanges: Signals['routeChanges'] = [];
  for (const [agent, f] of [...failingAgents.entries()].slice(0, 6)) {
    const prev = await db.query<{ uid: string }>(
      `SELECT r.uid FROM runs r WHERE r.org_id = $1 AND r.check_id = $2 AND r.agent_uuid = $3 AND r.status = 'passed' AND r.ts < $4 AND r.ts > $4::timestamptz - interval '1 day'
         AND EXISTS (SELECT 1 FROM hops h WHERE h.run_uid = r.uid) ORDER BY r.ts DESC LIMIT 1`,
      [orgId, checkId, agent, f.first],
    );
    const during = await db.query<{ uid: string; ts: Date }>(
      `SELECT r.uid, r.ts FROM runs r WHERE r.org_id = $1 AND r.check_id = $2 AND r.agent_uuid = $3 AND r.status = 'failed' AND r.ts >= $4 AND r.ts <= $5
         AND EXISTS (SELECT 1 FROM hops h WHERE h.run_uid = r.uid) ORDER BY r.ts LIMIT 1`,
      [orgId, checkId, agent, f.first, end],
    );
    if (!prev.rows[0] || !during.rows[0]) continue;
    const hops = await db.query<{
      run_uid: string;
      hop: number;
      ip: string | null;
      org: string | null;
      asn: number | null;
    }>(
      'SELECT run_uid, hop, ip, org, asn FROM hops WHERE run_uid = ANY($1) ORDER BY run_uid, hop',
      [[prev.rows[0].uid, during.rows[0].uid]],
    );
    const pathOf = (uid: string) => networkPath(hops.rows.filter((h) => h.run_uid === uid));
    const a = pathOf(prev.rows[0].uid);
    const b = pathOf(during.rows[0].uid);
    // a path that just stops early is the failure itself, not a different route: only a different sequence of networks counts
    if (a && b && a !== b && !a.startsWith(b))
      routeChanges.push({ site: f.site, at: during.rows[0].ts, from: a, to: b });
  }

  // The failing sites' other checks
  const siteWide: Signals['siteWide'] = [];
  if (failingAgents.size && failingAgents.size <= 6) {
    const { rows } = await db.query<{ agent_uuid: string; failing: number; total: number }>(
      `SELECT r.agent_uuid, count(DISTINCT r.check_id) FILTER (WHERE r.status = 'failed')::int AS failing, count(DISTINCT r.check_id)::int AS total
       FROM runs r WHERE r.org_id = $1 AND r.agent_uuid = ANY($2) AND r.check_id <> $3 AND r.ts >= $4 AND r.ts <= $5 AND NOT r.maintenance AND NOT r.manual
       GROUP BY r.agent_uuid`,
      [orgId, [...failingAgents.keys()], checkId, inc.start, end],
    );
    for (const r of rows)
      siteWide.push({
        site: failingAgents.get(r.agent_uuid)!.site,
        failing: r.failing,
        total: r.total,
      });
  }

  // People's devices that test the same host
  let devices: Signals['devices'] = null;
  const host = target.rows[0] ? hostOf(target.rows[0].target) : null;
  if (host) {
    const tests = await db.query<{ id: string; target: string }>(
      'SELECT id, target FROM endpoint_tests WHERE org_id = $1 AND enabled',
      [orgId],
    );
    const ids = tests.rows.filter((t) => hostOf(t.target) === host).map((t) => t.id);
    if (ids.length) {
      const { rows } = await db.query<{ isp: string | null; failing: number; total: number }>(
        `WITH latest AS (SELECT DISTINCT ON (endpoint_id) endpoint_id, status, isp FROM endpoint_results
           WHERE org_id = $1 AND test_id = ANY($2) AND ts >= $3 AND ts <= $4 ORDER BY endpoint_id, (status <> 'passed') DESC, ts DESC)
         SELECT isp, count(*) FILTER (WHERE status <> 'passed')::int AS failing, count(*)::int AS total FROM latest GROUP BY isp`,
        [orgId, ids, inc.start, end],
      );
      if (rows.length)
        devices = {
          failing: rows.reduce((a, r) => a + r.failing, 0),
          total: rows.reduce((a, r) => a + r.total, 0),
          isps: rows
            .filter((r) => r.isp)
            .map((r) => ({ isp: r.isp!, failing: r.failing, total: r.total })),
        };
    }
  }

  return {
    check: inc.check ?? 'The check',
    checkId,
    start: inc.start,
    end: inc.end,
    scope: inc.scope,
    sites: inc.sites,
    healthySites,
    failedRuns: failed.rows.length,
    kinds: [...kinds.entries()].map(([kind, n]) => ({ kind, n })).sort((a, b) => b.n - a.n),
    captures: [...captures.entries()].map(([verdict, c]) => ({
      verdict,
      n: c.n,
      href: `/runs/${c.uid}#network`,
    })),
    changes: changes.rows.map((c) => ({
      at: new Date(c.ts),
      kind: c.kind,
      title: c.title,
      url: c.url,
    })),
    edits: edits.rows.map((e) => ({
      at: new Date(e.created_at),
      version: e.version,
      cause: e.cause,
      fields: (Array.isArray(e.changes) ? e.changes : []).map((x) => x.field).filter(Boolean),
      by: e.created_by,
    })),
    routeChanges,
    siteWide,
    devices,
    upstream: inc.upstream,
    suspect: inc.suspect,
    outside: inc.outside,
    firstFailures: [...firsts.entries()].map(([site, at]) => ({ site, at })),
  };
}

export const explainIncident = async (db: Db, orgId: string, inc: Incident) =>
  explain(await gatherSignals(db, orgId, inc));

/** A stable reference to an incident in a link: its check and when it started. */
export const incidentHref = (i: Pick<Incident, 'checkId' | 'start'>) =>
  `/insights/incident?check=${encodeURIComponent(i.checkId ?? '')}&start=${encodeURIComponent(i.start.toISOString())}`;
export { hhmm as timeOfDay };
