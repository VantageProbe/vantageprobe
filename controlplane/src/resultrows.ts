import type { AgentRow } from './ingest';
import { parsePaths } from './a2a';
import { cut, type RowOf } from './bulk';
import { checkResultShape } from './contract';
import { cleanHeaders } from './headers';
import { HttpError } from './httperror';
import type { IpInfo } from './ipinfo';
import {
  analyzeBranches,
  analyzePath,
  parseHops,
  parseMtu,
  parseMultipath,
  pathSignature,
  type Hop,
  type MultiPath,
  type PathAnalysis,
  type PathMtu,
} from './netpath';
import {
  MAX_REQUEST_SPANS,
  type OtlpLabels,
  type OtlpNetwork,
  type OtlpPath,
  type OtlpRequest,
  type OtlpRun,
} from './otlp';
import type { HistRun } from './promhist';
import { providerFor } from './providers';
import { waitsForPictures } from './pendingeval';

/**
 * From one result of an agent to the rows that are stored for it. Nothing here touches the database: what the rows need from it (the job,
 * the names of the addresses on the path) comes in, so many results can be prepared first and written together (resultstore.ts).
 */

/** The job a result answers, and the check it ran, with the settings it had when the job was handed out. */
export interface ResultJob {
  /** A bigint, which arrives as text. */
  id: string;
  job_status: string;
  manual: boolean;
  scheduled_for: Date;
  leased_at: Date | null;
  check_id: string;
  org_id: string;
  environment_id: string | null;
  slug: string;
  name: string;
  type: string;
  target: string;
  config: Record<string, unknown> | null;
  group_name: string | null;
  tags: string[] | null;
  /** The team's slug. */
  team: string;
  /** The version of the check those settings are. */
  check_version: number | null;
}

/** A result whose shape was looked at: what should be a map is one, what should be a list holds maps, and the times make sense. */
export interface AgentResult {
  job_id: number;
  status: 'passed' | 'failed';
  raw_status: string | null;
  /** When the run began, on the agent's clock, in milliseconds. */
  started: number;
  clock_offset_ms: unknown;
  duration_ms: number | null;
  retries: number;
  error: string | null;
  steps: Record<string, unknown>;
  navigation: Record<string, Record<string, unknown>>;
  network: Record<string, unknown> | null;
  console: Record<string, unknown> | null;
  data: Record<string, unknown> | null;
  requests: Array<Record<string, unknown>>;
  has_artifacts: boolean;
  /** The agent is still measuring the network path of the run, and sends it when it is done (runadditions.ts). */
  path_pending: boolean;
}

export const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const map = (v: unknown): Record<string, unknown> | null => (isMap(v) ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};
const len = (v: unknown): number => (Array.isArray(v) ? v.length : 0);
/** How many of something happened: the total the agent counted when it sent one (its list only keeps the first few), else the length of the list. */
const count = (total: unknown, list: unknown): number => {
  const n = Number(total);
  return Number.isFinite(n) && n >= 0 && total !== null && total !== ''
    ? Math.min(Math.floor(n), 1_000_000)
    : len(list);
};

/** The job that what an agent sent belongs to. */
export function jobIdOf(raw: Record<string, unknown>): number {
  if (!Number.isSafeInteger(raw.job_id) || (raw.job_id as number) < 1)
    throw new HttpError(400, 'job_id required');
  return raw.job_id as number;
}

/**
 * Reads a result as an agent sent it. The agent is trusted with its own results, not with their shape: what cannot be a result is refused
 * here (the agent drops it), so it never reaches the database as an error the agent would answer by sending it again for ever.
 */
export function readResult(raw: unknown): AgentResult {
  if (!isMap(raw)) throw new HttpError(400, 'a result is a JSON object');
  checkResultShape(raw);
  const job_id = jobIdOf(raw);
  if (raw.status !== 'passed' && raw.status !== 'failed')
    throw new HttpError(400, 'status must be passed or failed');
  const ms = raw.duration_ms ?? null;
  if (ms !== null && !(typeof ms === 'number' && ms >= 0 && ms <= DAY_MS))
    throw new HttpError(400, 'duration_ms must be a number of milliseconds');
  if (raw.error != null && typeof raw.error !== 'string')
    throw new HttpError(400, 'error must be text');
  if (raw.requests != null && !Array.isArray(raw.requests))
    throw new HttpError(400, 'requests must be a list');
  const started = typeof raw.started_at === 'string' ? Date.parse(raw.started_at) : NaN;
  if (Number.isNaN(started)) throw new HttpError(400, 'started_at must be an ISO timestamp');
  return {
    job_id,
    status: raw.status,
    raw_status: typeof raw.raw_status === 'string' ? cut(raw.raw_status, 40) : null,
    started,
    clock_offset_ms: raw.clock_offset_ms,
    duration_ms: ms,
    retries: Math.min(5, Math.max(0, Math.trunc(Number(raw.retries) || 0))),
    error: raw.error ?? null,
    steps: map(raw.steps) ?? {},
    navigation: Object.fromEntries(
      Object.entries(map(raw.navigation) ?? {}).map(([page, p]) => [page, map(p) ?? {}]),
    ),
    network: map(raw.network),
    console: map(raw.console),
    data: map(raw.data),
    requests: ((raw.requests as unknown[] | null | undefined) ?? []).filter(isMap),
    has_artifacts: raw.has_artifacts === true,
    path_pending: raw.path_pending === true,
  };
}

const DAY_MS = 86_400_000;

/**
 * When a run started, on the control plane's clock. The agent stamps its start with its own clock and says how far
 * that clock is from this one (clock_offset_ms, measured on its requests to the nearest round trip); that offset is
 * applied first. Then the start is kept inside what this clock knows for certain: the run cannot have begun before
 * its job was leased, nor so late that it would have ended after it was reported. An agent whose clock is a few
 * minutes out, or one too old to send its offset, still lands where its run happened.
 */
export function correctStart(
  reported: Date,
  o: { offsetMs?: unknown; leasedAt?: Date | string | null; durationMs?: unknown; now: Date },
): { at: Date; offsetMs: number | null; movedMs: number } {
  const off = Number(o.offsetMs);
  const offsetMs =
    o.offsetMs !== undefined &&
    o.offsetMs !== null &&
    Number.isFinite(off) &&
    Math.abs(off) <= 365 * DAY_MS
      ? Math.round(off)
      : null;
  let t = reported.getTime() + (offsetMs ?? 0);
  const dur = Number(o.durationMs);
  const latest = o.now.getTime() - (Number.isFinite(dur) && dur > 0 ? dur : 0);
  const leased = o.leasedAt ? new Date(o.leasedAt).getTime() : NaN;
  if (Number.isFinite(leased) && leased <= latest) t = Math.min(Math.max(t, leased), latest);
  else t = Math.min(t, o.now.getTime());
  return { at: new Date(t), offsetMs, movedMs: t - reported.getTime() };
}

/** Milliseconds a job waited between being due and being picked up by its agent; absent when it started at once. */
export function queuedMs(due: unknown, leased: unknown): number | undefined {
  const a = due instanceof Date ? due.getTime() : NaN;
  const b = leased instanceof Date ? leased.getTime() : NaN;
  const ms = b - a;
  return Number.isFinite(ms) && ms >= 2000 ? Math.round(ms) : undefined;
}

/** The worst value of each vital across the pages measured; undefined when none were. */
export function worstVitals(
  nav: Record<string, unknown> | undefined,
): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  const keys: Array<[string, string]> = [
    ['lcp_ms', 'lcpMs'],
    ['fcp_ms', 'fcpMs'],
    ['ttfb_ms', 'ttfbMs'],
    ['cls', 'clsValue'],
    ['inp_ms', 'inpMs'],
  ];
  for (const p of Object.values(nav ?? {}))
    for (const [k, src] of keys) {
      const v = num((p as Record<string, unknown>)[src]);
      if (v !== null && v >= 0 && (out[k] === undefined || v > out[k])) out[k] = v;
    }
  return Object.keys(out).length ? out : undefined;
}

/** The network path in what an agent sent: a traceroute's own, or the one another check measured on its way. */
export interface RunPath {
  hops: Hop[];
  multipath?: MultiPath;
  mtu?: PathMtu;
}

/**
 * The path in a result, or null. A traceroute check is judged by its path. Web, API, browser and TCP checks can carry one
 * (network_path): it is stored and drawn, and never changes their status.
 */
export function readPath(
  type: string,
  result: Pick<AgentResult, 'status' | 'data'>,
): RunPath | null {
  const raw = result.data?.hops;
  const carries = Array.isArray(raw) && raw.length > 0;
  if (type === 'traceroute' ? result.status !== 'passed' : !carries) return null;
  return {
    hops: parseHops(raw),
    multipath: parseMultipath(result.data?.multipath),
    mtu: parseMtu(result.data?.mtu),
  };
}

/** Every address on a path, to look up who they belong to. */
export function addressesOn(path: RunPath): string[] {
  return path.hops.flatMap((h) => [...(h.ip ? [h.ip] : []), ...(h.alts ?? []).map((a) => a.ip)]);
}

/** Writes on a path what is known about its addresses. */
function nameHops(hops: Hop[], info: Map<string, IpInfo>): void {
  for (const h of hops)
    for (const at of [h, ...(h.alts ?? [])]) {
      const i = at.ip ? info.get(at.ip) : undefined;
      at.asn = i?.asn ?? null;
      at.org = i?.org ?? null;
      // Public addresses are named by the control plane; a private one only the agent inside that network can name.
      at.rdns = i?.rdns ?? (i?.org === 'private' ? at.rdns : null) ?? null;
      at.country = i?.country ?? null;
    }
}

/** Why a traceroute check fails, going by the path it found; null when it does not. */
function traceFailure(
  { hops, multipath }: RunPath,
  a: PathAnalysis,
  config: Record<string, unknown>,
  note: unknown,
): string | null {
  // an agent that knows its probes cannot see the path says so
  if (a.failed) return typeof note === 'string' && note ? `${a.summary} (${note})` : a.summary;
  const limit = (k: string) => {
    const v = Number(config[k]);
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  // limits the check sets on the path itself: how long it may be and how slow the destination may be
  const last = hops[hops.length - 1];
  const maxHops = limit('fail_hops_over');
  if (maxHops !== null && last.hop > maxHops)
    return `the path is ${last.hop} hops, more than the ${maxHops} allowed`;
  const maxMs = limit('fail_latency_over_ms');
  if (maxMs !== null && typeof last.avg_ms === 'number' && last.avg_ms > maxMs)
    return `the destination answers in ${Math.round(last.avg_ms)} ms on average, over the ${maxMs} ms allowed`;
  // A route that only some connections take can be broken while the one the trace followed is fine. Those connections fail, so the check
  // does too (turn off with fail_on_broken_path: false).
  return config.fail_on_broken_path === false ? null : analyzeBranches(multipath, hops).summary;
}

/** What a path says about its run, and how it is stored: with the run, or after it (runadditions.ts). */
export interface StoredPath {
  signature: string;
  destLoss: number;
  problemHop: number | null;
  /** Why the check fails because of it (a traceroute's only). */
  failure: string | null;
  /** For the run's data: what was found on the way, and whether and after how many hops it reached the destination. */
  data: {
    multipath: MultiPath | undefined;
    mtu: PathMtu | undefined;
    destination_reached: boolean;
    hop_count?: number;
  };
  hops: Omit<RowOf<typeof HOPS>, keyof typeof DETAIL>[];
}

export function storedPath(
  path: RunPath,
  of: {
    type: string;
    config: Record<string, unknown>;
    /** What the agent says about how the path was measured. */
    note: unknown;
    /** Who the addresses on it belong to. */
    addresses: Map<string, IpInfo>;
  },
): StoredPath {
  const { hops, multipath, mtu } = path;
  nameHops(hops, of.addresses);
  const threshold = Number(of.config.loss_threshold ?? 20);
  const a = analyzePath(hops, Number.isFinite(threshold) ? threshold : 20);
  const seen = new Set<number>();
  return {
    signature: pathSignature(hops),
    destLoss: a.destLossPct,
    problemHop: a.problemHop,
    failure: of.type === 'traceroute' ? traceFailure(path, a, of.config, of.note) : null,
    data: {
      multipath,
      mtu,
      destination_reached: a.reached,
      ...(a.reached ? { hop_count: hops[hops.length - 1].hop } : {}),
    },
    hops: hops.flatMap((h, i) => {
      if (seen.has(h.hop)) return []; // one row per hop number
      seen.add(h.hop);
      return [
        {
          hop: h.hop,
          ip: h.ip,
          loss_pct: h.loss_pct,
          sent: h.sent,
          last_ms: h.last_ms,
          avg_ms: h.avg_ms,
          best_ms: h.best_ms,
          worst_ms: h.worst_ms,
          stdev_ms: h.stdev_ms,
          asn: h.asn,
          org: h.org,
          rdns: h.rdns,
          country: h.country,
          verdict: a.verdicts[i],
          jitter_ms: h.jitter_ms,
          jitter_max_ms: h.jitter_max_ms,
          alts: h.alts,
        },
      ];
    }),
  };
}

/** The data of a run as it is stored: the path in it is what was read from it, not what was sent, and its hops have their own table. */
export const dataWith = (
  data: Record<string, unknown>,
  path: StoredPath | null,
): Record<string, unknown> => ({
  ...data,
  hops: undefined,
  multipath: undefined,
  mtu: undefined,
  ...path?.data,
});

export const RUNS = {
  uid: 'text',
  run_id: 'text',
  retry: 'int4',
  ts: 'timestamptz',
  check_id: 'uuid',
  agent_uuid: 'uuid',
  job_id: 'int8',
  agent_id: 'text',
  agent_site: 'text',
  test_id: 'text',
  test_name: 'text',
  suite: 'text',
  target: 'text',
  project: 'text',
  status: 'text',
  raw_status: 'text',
  error: 'text',
  duration_ms: 'int4',
  request_count: 'int4',
  failed_requests: 'int4',
  http_errors: 'int4',
  console_errors: 'int4',
  page_errors: 'int4',
  extra: 'jsonb',
  path_sig: 'text',
  dest_loss_pct: 'float4',
  problem_hop: 'int4',
  maintenance: 'bool',
  org_id: 'uuid',
  check_version: 'int4',
  manual: 'bool',
  path_pending: 'bool',
} as const;

// Every detail row carries its run's team and time: the tables are partitioned on the time, and the team is what their row-level security
// checks.
const DETAIL = { run_uid: 'text', org_id: 'uuid', ts: 'timestamptz' } as const;

export const STEPS = { ...DETAIL, step: 'text', ms: 'int4' } as const;

export const PAGES = {
  ...DETAIL,
  page: 'text',
  ttfb_ms: 'int4',
  dom_content_ms: 'int4',
  load_ms: 'int4',
  fcp_ms: 'int4',
  lcp_ms: 'int4',
  cls: 'numeric',
  inp_ms: 'int4',
} as const;

export const HOPS = {
  ...DETAIL,
  hop: 'int4',
  ip: 'text',
  loss_pct: 'float4',
  sent: 'int4',
  last_ms: 'float4',
  avg_ms: 'float4',
  best_ms: 'float4',
  worst_ms: 'float4',
  stdev_ms: 'float4',
  asn: 'int4',
  org: 'text',
  rdns: 'text',
  country: 'text',
  verdict: 'text',
  jitter_ms: 'float4',
  jitter_max_ms: 'float4',
  alts: 'jsonb',
} as const;

export const REQUESTS = {
  ...DETAIL,
  seq: 'int4',
  step: 'text',
  url: 'text',
  domain: 'text',
  provider: 'text',
  method: 'text',
  status: 'int4',
  resource_type: 'text',
  start_ms: 'int4',
  blocked_ms: 'int4',
  dns_ms: 'int4',
  connect_ms: 'int4',
  ssl_ms: 'int4',
  wait_ms: 'int4',
  receive_ms: 'int4',
  total_ms: 'int4',
  bytes: 'int4',
  req_headers: 'jsonb',
  res_headers: 'jsonb',
} as const;

/** A result ready to be stored. */
export interface PreparedRun {
  uid: string;
  job: ResultJob;
  agent: AgentRow;
  result: AgentResult;
  started: Date;
  ended: Date;
  /** The outcome that counts, which the path of a traceroute can make a failure of a run the agent passed. */
  status: 'passed' | 'failed';
  error: string | null;
  vitals: Record<string, number> | undefined;
  hopCount: number | null;
  /** Everything but whether it ran in maintenance, which is decided as it is stored. */
  run: Omit<RowOf<typeof RUNS>, 'maintenance'> & { extra: Record<string, unknown> };
  steps: RowOf<typeof STEPS>[];
  pages: RowOf<typeof PAGES>[];
  hops: RowOf<typeof HOPS>[];
  requests: RowOf<typeof REQUESTS>[];
  hist: HistRun;
  /** It passed, and is final only once its pictures were compared: until then nobody is told. */
  held: boolean;
}

/** How many rows a run is stored as. */
export const weightOf = (p: PreparedRun): number =>
  1 + p.steps.length + p.pages.length + p.hops.length + p.requests.length;

/** A name that is part of a table's key has to fit an index entry, which holds about 2,600 bytes. */
const NAME_MAX = 500;

/** The entries of a map whose names go into a key: long names are cut, and still told apart when two of them begin the same. */
function named<T>(m: Record<string, T>): Array<[string, T]> {
  const times = new Map<string, number>();
  return Object.entries(m).map(([k, v]) => {
    const name = cut(k, NAME_MAX);
    const n = (times.get(name) ?? 0) + 1;
    times.set(name, n);
    return [n === 1 ? name : `${name} (${n})`, v];
  });
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return ''; // data: addresses, a target that is no address
  }
};

/** Everything that is stored for one result. `target` and `config` are the check's, with its variables filled in. */
export function prepareRun(p: {
  job: ResultJob;
  agent: AgentRow;
  result: AgentResult;
  target: string;
  config: Record<string, unknown>;
  path: RunPath | null;
  /** Who the addresses on the path belong to. */
  addresses: Map<string, IpInfo>;
  now: Date;
  maxRequests: number;
}): PreparedRun {
  const { job, agent, result, path } = p;
  const clock = correctStart(new Date(result.started), {
    offsetMs: result.clock_offset_ms,
    leasedAt: job.leased_at,
    durationMs: result.duration_ms,
    now: p.now,
  });
  const started = clock.at;
  const way = path
    ? storedPath(path, {
        type: job.type,
        config: p.config,
        note: result.data?.path_note,
        addresses: p.addresses,
      })
    : null;
  const status = way?.failure ? 'failed' : result.status;
  const error = way?.failure ?? result.error;
  let destLoss = way?.destLoss ?? null;
  if (job.type === 'ping' || job.type === 'perf' || job.type === 'a2a') {
    const loss = num(result.data?.dest_loss_pct);
    if (loss !== null) destLoss = Math.min(100, Math.max(0, loss));
  }
  // The worst of each Core Web Vital across the pages of the run, so one number per run can be charted and alerted on.
  const vitals = worstVitals(result.navigation);
  const uid = `job-${result.job_id}`;
  const detail = { run_uid: uid, org_id: job.org_id, ts: started };
  const originHost = hostOf(p.target) || null;
  const duration = int(result.duration_ms);
  return {
    uid,
    job,
    agent,
    result,
    started,
    ended: new Date(started.getTime() + (duration ?? 0)),
    status,
    error,
    vitals,
    hopCount: way?.data.hop_count ?? null,
    held: status === 'passed' && job.manual !== true && waitsForPictures(job),
    run: {
      uid,
      run_id: uid,
      retry: result.retries,
      ts: started,
      check_id: job.check_id,
      agent_uuid: agent.id,
      job_id: job.id,
      agent_id: agent.name,
      agent_site: agent.site,
      test_id: job.slug,
      test_name: job.name,
      suite: job.type,
      target: job.target,
      project: job.type === 'browser' ? 'chromium' : job.type,
      status,
      raw_status: status === result.status ? (result.raw_status ?? status) : status,
      error: error === null ? null : cut(error, 1000),
      duration_ms: duration,
      request_count: int(result.network?.requests),
      failed_requests: count(result.network?.failedTotal, result.network?.failed),
      http_errors: count(result.network?.httpErrorsTotal, result.network?.httpErrors),
      console_errors: len(result.console?.errors),
      page_errors: len(result.console?.pageErrors),
      extra: {
        has_artifacts: result.has_artifacts || undefined, // the video, trace and screenshots follow the result
        // how long the run waited for the agent before it began (it runs one browser test at a time), kept apart from how long it took
        queued_ms: queuedMs(job.scheduled_for, job.leased_at),
        // how far the agent's clock was off, and how much its start time was moved to put it on this one
        clock:
          clock.offsetMs !== null || clock.movedMs
            ? { offset_ms: clock.offsetMs ?? undefined, moved_ms: clock.movedMs || undefined }
            : undefined,
        network: result.network,
        console: result.console,
        data:
          result.data || vitals
            ? {
                ...dataWith(result.data ?? {}, way),
                ...(job.type === 'a2a' ? { peers: parsePaths(result.data?.peers) } : {}),
                ...(vitals ? { vitals } : {}),
              }
            : null,
      },
      path_sig: way?.signature ?? null,
      dest_loss_pct: destLoss,
      problem_hop: way?.problemHop ?? null,
      org_id: job.org_id,
      check_version: job.check_version,
      manual: job.manual === true,
      // (a traceroute is nothing without its path, so it never comes later)
      path_pending: result.path_pending && job.type !== 'traceroute' ? true : null,
    },
    steps: named(result.steps).flatMap(([step, v]) => {
      const ms = int(v);
      return ms === null ? [] : [{ ...detail, step, ms }];
    }),
    pages: named(result.navigation).map(([page, v]) => {
      const cls = num(v.clsValue);
      return {
        ...detail,
        page,
        ttfb_ms: int(v.ttfbMs),
        dom_content_ms: int(v.domContentLoadedMs),
        load_ms: int(v.loadMs),
        fcp_ms: int(v.fcpMs),
        lcp_ms: int(v.lcpMs),
        cls: cls === null ? null : Math.max(0, Math.round(cls * 10000) / 10000),
        inp_ms: int(v.inpMs),
      };
    }),
    hops: (way?.hops ?? []).map((h) => ({ ...detail, ...h })),
    requests: result.requests.slice(0, p.maxRequests).map((r, seq) => {
      const url = typeof r.url === 'string' ? cut(r.url, 500) : '';
      const domain = hostOf(url);
      return {
        ...detail,
        seq,
        step: typeof r.step === 'string' ? r.step : null,
        url,
        domain,
        provider: domain ? providerFor(domain, originHost) : null,
        method: typeof r.method === 'string' ? r.method : null,
        status: int(r.status),
        resource_type: typeof r.resourceType === 'string' ? r.resourceType : null,
        start_ms: int(r.startMs),
        blocked_ms: int(r.blockedMs),
        dns_ms: int(r.dnsMs),
        connect_ms: int(r.connectMs),
        ssl_ms: int(r.sslMs),
        wait_ms: int(r.waitMs),
        receive_ms: int(r.receiveMs),
        total_ms: int(r.totalMs),
        bytes: int(r.bytes),
        req_headers: cleanHeaders(r.reqHeaders),
        res_headers: cleanHeaders(r.resHeaders),
      };
    }),
    hist: {
      checkId: job.check_id,
      agentId: agent.id,
      orgId: job.org_id,
      type: job.type,
      status,
      durationMs: duration,
      steps: result.steps,
    },
  };
}

/** The run with its outcome and nothing else: what is kept when its details turn out to be something the database refuses. */
export function withoutDetails(p: PreparedRun): PreparedRun {
  const { has_artifacts, queued_ms, clock } = p.run.extra;
  return {
    ...p,
    run: {
      ...p.run,
      extra: { has_artifacts, queued_ms, clock, network: null, console: null, data: null },
    },
    steps: [],
    pages: [],
    hops: [],
    requests: [],
  };
}

const exportLabels = (job: ResultJob, agent: AgentRow): OtlpLabels => ({
  check: job.slug,
  checkName: job.name,
  type: job.type,
  team: job.team,
  agent: agent.name,
  site: agent.site,
  group: job.group_name ?? '',
  tags: job.tags ?? [],
  provider: agent.provider ?? '',
  region: agent.region ?? '',
});

/** What the data of a run says about the network. A check that measures no jitter itself has that of the path to its destination. */
const exportNetwork = (
  data: Record<string, unknown> | null,
  loss: number | null,
  hops: number | null,
): Pick<OtlpNetwork, 'net' | 'proxy'> => {
  const proxy = map(data?.proxy);
  return {
    net: {
      loss_pct: loss,
      jitter_ms: num(data?.jitter_ms) ?? num(data?.path_jitter_ms),
      hops,
    },
    proxy: proxy?.used && num(proxy.sent) ? (proxy as OtlpRun['proxy']) : null,
  };
};

/**
 * The path that followed a run, as it is exported. `run` is what the run says now: a ping has measured its own loss and jitter, and keeps them.
 */
export const exportedPath = (
  job: ResultJob,
  agent: AgentRow,
  data: Record<string, unknown>,
  path: StoredPath | null,
  run: { ts: Date; loss: number | null; jitter: unknown },
): OtlpPath => ({
  ...exportLabels(job, agent),
  ...exportNetwork({ ...data, jitter_ms: run.jitter }, run.loss, path?.data.hop_count ?? null),
  ts: run.ts,
  pathOnly: true,
});

/** A stored run as it is exported over OpenTelemetry. */
export function exportedRun(p: PreparedRun): OtlpRun {
  const { job, agent, result, vitals: v } = p;
  return {
    ...exportLabels(job, agent),
    ...exportNetwork(result.data, p.run.dest_loss_pct as number | null, p.hopCount),
    ts: p.started,
    durationMs: result.duration_ms ?? 0,
    status: p.status,
    error: p.error,
    steps: result.steps as Record<string, number>,
    traceId: typeof result.data?.trace_id === 'string' ? result.data.trace_id : null,
    uid: p.uid,
    stepSpans: Array.isArray(result.data?.step_spans)
      ? (result.data.step_spans.filter(isMap) as unknown as OtlpRun['stepSpans'])
      : undefined,
    requests: result.requests.slice(0, MAX_REQUEST_SPANS) as OtlpRequest[],
    vitals: v ? { lcp: v.lcp_ms, fcp: v.fcp_ms, ttfb: v.ttfb_ms, inp: v.inp_ms, cls: v.cls } : null,
  };
}
