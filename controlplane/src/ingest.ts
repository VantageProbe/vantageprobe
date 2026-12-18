import { checkResultShape } from './contract';
import { dropFrames } from './framestore';
import { recordHist } from './promhist';
import { MAX_REQUEST_SPANS, type OtlpRequest } from './otlp';
import type { Db } from './db';
import { Q } from './db';
import type { Config } from './config';
import { parsePaths } from './a2a';
import {
  analyzeBranches,
  analyzePath,
  parseAlts,
  cleanName,
  parseMtu,
  parseMultipath,
  pathSignature,
  type Hop,
  type MultiPath,
  type PathMtu,
} from './netpath';
import { enrichIps, systemDns, type DnsLike } from './ipinfo';
import { providerFor } from './providers';
import type { FetchLike } from './alerts';
import { evaluateRun, hold as holdEvaluation, waitsForPictures } from './pendingeval';
import { activeWindow } from './maintenance';
import { loadSecretValues, scrubValues } from './secrets';
import { redactResultData } from './redact';
import { effectiveSecretRefs } from './variables';
import { cleanHeaders } from './headers';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface AgentRow {
  id: string;
  name: string;
  site: string;
  enabled: boolean;
}

export interface Deps {
  db: Db;
  cfg: Config;
  dns: DnsLike;
  fetch?: FetchLike;
  mail?: import('./mailer').Mailer;
  otlp?: import('./otlp').OtlpExporter; // OpenTelemetry export of every result
  oidcFetch?: import('./oidc').OidcFetch; // tests only: stands in for the identity provider
  outside?: import('./outside').OutsideView; // public routing data for incidents (OUTSIDE_DATA); tests pass one with a stand-in fetcher
  changes?: import('./changehub').ChangeHub; // tells open pages the moment what they show changed (see changehub.ts); without it they ask every few seconds
  wake?: import('./wake').JobWake; // wakes a waiting agent the moment a job is queued for it (see wake.ts); without it agents are checked every second
}

interface ResultBody {
  job_id: number;
  status: 'passed' | 'failed';
  raw_status?: string;
  started_at: string;
  /** The control plane's clock minus the agent's when the result was made, as the agent measured it. */
  clock_offset_ms?: number;
  duration_ms?: number;
  retries?: number;
  error?: string;
  steps?: Record<string, number>;
  navigation?: Record<
    string,
    {
      ttfbMs?: number;
      domContentLoadedMs?: number;
      loadMs?: number;
      fcpMs?: number;
      lcpMs?: number;
      clsValue?: number;
      inpMs?: number;
    }
  >;
  network?: {
    requests?: number;
    failed?: unknown[];
    httpErrors?: unknown[];
    failedTotal?: number;
    httpErrorsTotal?: number;
  };
  console?: { errors?: unknown[]; pageErrors?: unknown[] };
  data?: { hops?: Array<Record<string, unknown>> } & Record<string, unknown>;
  requests?: Array<Record<string, unknown>>;
  has_artifacts?: boolean;
}

const asJson = (v: unknown): string | null =>
  v === null || v === undefined ? null : JSON.stringify(v); // SQL NULL, not the JSON value null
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

/** The worst value of each vital across the pages measured; undefined when none were. */
export function worstVitals(nav: ResultBody['navigation']): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  const keys: Array<[string, keyof NonNullable<ResultBody['navigation']>[string]]> = [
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

export function parseHops(raw: Array<Record<string, unknown>> | undefined): Hop[] {
  return (raw ?? []).map((h, i) => ({
    hop: int(h.hop) ?? i + 1,
    ip: typeof h.ip === 'string' && h.ip !== '' && h.ip !== '???' ? h.ip : null,
    loss_pct: num(h.loss_pct) ?? 0,
    sent: int(h.sent) ?? undefined,
    last_ms: num(h.last_ms) ?? undefined,
    avg_ms: num(h.avg_ms) ?? undefined,
    best_ms: num(h.best_ms) ?? undefined,
    worst_ms: num(h.worst_ms) ?? undefined,
    stdev_ms: num(h.stdev_ms) ?? undefined,
    jitter_ms: num(h.jitter_ms) ?? undefined,
    jitter_max_ms: num(h.jitter_max_ms) ?? undefined,
    rdns: cleanName(h.rdns) ?? null, // only kept for private addresses, see ingestResult
    alts: parseAlts(h.alts),
  }));
}

/**
 * Inserts many rows with one statement: each column goes as one array parameter and unnest() turns
 * them back into rows, so the cost is
 * one round trip however many rows there are (and the parameter count never reaches Postgres'
 * limit).
 */
export async function bulkInsert(
  client: { query(sql: string, params: unknown[]): Promise<unknown> },
  table: string,
  columns: string[],
  types: string[],
  rows: unknown[][],
): Promise<void> {
  if (!rows.length) return;
  const params = columns.map((_, c) => rows.map((r) => r[c]));
  await client.query(
    `INSERT INTO ${table} (${columns.join(', ')}) SELECT * FROM unnest(${types.map((t, i) => `$${i + 1}::${t}[]`).join(', ')})`,
    params,
  );
}

export async function ingestResult(
  deps: Deps,
  agent: AgentRow,
  body: ResultBody,
): Promise<{ uid: string }> {
  const { db } = deps;
  if (!body || typeof body !== 'object') throw new HttpError(400, 'a result is a JSON object');
  checkResultShape(body);
  if (!Number.isInteger(body.job_id)) throw new HttpError(400, 'job_id required');
  if (body.status !== 'passed' && body.status !== 'failed')
    throw new HttpError(400, 'status must be passed or failed');
  // The agent is trusted with its own results, not with their shape: a wrong type is refused here (400, the agent drops it) rather than
  // reaching the database as a 500 that the agent would retry for ever.
  if (
    body.duration_ms != null &&
    !(
      typeof body.duration_ms === 'number' &&
      body.duration_ms >= 0 &&
      body.duration_ms <= 86_400_000
    )
  )
    throw new HttpError(400, 'duration_ms must be a number of milliseconds');
  if (body.error != null && typeof body.error !== 'string')
    throw new HttpError(400, 'error must be text');
  if (body.requests != null && !Array.isArray(body.requests))
    throw new HttpError(400, 'requests must be a list');
  const reported = new Date(typeof body.started_at === 'string' ? body.started_at : NaN);
  if (Number.isNaN(reported.getTime()))
    throw new HttpError(400, 'started_at must be an ISO timestamp');

  const jobQ = await db.query(
    `SELECT j.id, j.status AS job_status, j.manual, j.scheduled_for, j.leased_at, c.id AS check_id, c.org_id, c.environment_id, c.slug, c.name, c.type, c.target, c.config, c.group_name, c.tags
     FROM jobs j JOIN checks c ON c.id = j.check_id WHERE j.id = $1 AND j.agent_id = $2`,
    [body.job_id, agent.id],
  );
  const job = jobQ.rows[0];
  if (!job) throw new HttpError(404, 'unknown job');
  const clock = correctStart(reported, {
    offsetMs: body.clock_offset_ms,
    leasedAt: job.leased_at,
    durationMs: body.duration_ms,
    now: new Date(),
  });
  const started = clock.at;
  if (job.job_status === 'done') throw new HttpError(409, 'job already completed');
  {
    // The job ran with real secret values; keep them out of everything we store.
    const names = await effectiveSecretRefs(db, job.org_id, job);
    if (names.size)
      body = scrubValues(
        body,
        (await loadSecretValues(db, deps.cfg, job.org_id, names)).values.values(),
      );
  }

  // Credentials in an API or HTTP result are removed before anything is stored, whatever agent sent it.
  if ((job.type === 'api' || job.type === 'http') && body.data)
    body = { ...body, data: redactResultData(body.data) ?? undefined };

  let status = body.status;
  let error = body.error ?? null;
  let hops: Hop[] = [];
  let pathSig: string | null = null;
  let destLoss: number | null = null;
  let problemHop: number | null = null;
  let verdicts: string[] = [];
  let multipath: MultiPath | undefined;
  let mtu: PathMtu | undefined;
  let pathFacts: Record<string, unknown> = {};

  // A traceroute check is judged by its path. Web, API, browser and TCP checks can carry one
  // (network_path): it is stored and drawn, and never changes their status.
  const carriesPath =
    job.type !== 'traceroute' && Array.isArray(body.data?.hops) && body.data.hops.length > 0;
  if ((job.type === 'traceroute' && body.status === 'passed') || carriesPath) {
    hops = parseHops(body.data?.hops);
    multipath = parseMultipath(body.data?.multipath);
    mtu = parseMtu(body.data?.mtu);
    const addrs = new Set<string>();
    for (const h of hops) {
      if (h.ip) addrs.add(h.ip);
      for (const a of h.alts ?? []) addrs.add(a.ip);
    }
    const cfgIn = job.config as Record<string, unknown>;
    const info = await enrichIps(db, [...addrs], deps.dns, undefined, cfgIn.rdns !== false);
    for (const h of hops) {
      const i = h.ip ? info.get(h.ip) : undefined;
      h.asn = i?.asn ?? null;
      h.org = i?.org ?? null;
      // Public addresses are named by the control plane; a private one only the agent inside that network can name.
      h.rdns = i?.rdns ?? (i?.org === 'private' ? h.rdns : null) ?? null;
      h.country = i?.country ?? null;
      for (const a of h.alts ?? []) {
        const j = info.get(a.ip);
        a.asn = j?.asn ?? null;
        a.org = j?.org ?? null;
        a.rdns = j?.rdns ?? (j?.org === 'private' ? a.rdns : null) ?? null;
        a.country = j?.country ?? null;
      }
    }
    const thr = Number((job.config as Record<string, unknown>).loss_threshold ?? 20);
    const a = analyzePath(hops, Number.isFinite(thr) ? thr : 20);
    verdicts = a.verdicts;
    pathSig = pathSignature(hops);
    destLoss = a.destLossPct;
    problemHop = a.problemHop;
    if (a.failed && job.type === 'traceroute') {
      status = 'failed';
      const note = typeof body.data?.path_note === 'string' ? body.data.path_note : '';
      error = note ? `${a.summary} (${note})` : a.summary; // an agent that knows its probes cannot see the path says so
    }
    // what the run says about reaching the destination, for the result, the alert rules and the checks below
    const last = hops[hops.length - 1];
    pathFacts = {
      destination_reached: a.reached,
      ...(a.reached && last ? { hop_count: last.hop } : {}),
    };
    // limits the check sets on the path itself (traceroute checks only): how long it may be and how slow the destination may be
    if (job.type === 'traceroute' && status === 'passed' && a.reached && last) {
      const over = (k: string) => {
        const v = Number(cfgIn[k]);
        return Number.isFinite(v) && v > 0 ? v : null;
      };
      const maxHops = over('fail_hops_over');
      const maxMs = over('fail_latency_over_ms');
      if (maxHops !== null && last.hop > maxHops) {
        status = 'failed';
        error = `the path is ${last.hop} hops, more than the ${maxHops} allowed`;
      } else if (maxMs !== null && typeof last.avg_ms === 'number' && last.avg_ms > maxMs) {
        status = 'failed';
        error = `the destination answers in ${Math.round(last.avg_ms)} ms on average, over the ${maxMs} ms allowed`;
      }
    }
    // A route that only some connections take can be broken while the one the trace followed is
    // fine. Those connections fail, so the check does too (turn off with fail_on_broken_path:
    // false).
    const br = analyzeBranches(multipath, hops);
    if (
      br.summary &&
      job.type === 'traceroute' &&
      (job.config as Record<string, unknown>).fail_on_broken_path !== false &&
      status === 'passed'
    ) {
      status = 'failed';
      error = br.summary;
    }
  }
  if (
    (job.type === 'ping' || job.type === 'perf' || job.type === 'a2a') &&
    typeof body.data?.dest_loss_pct === 'number'
  )
    destLoss = Math.min(100, Math.max(0, body.data.dest_loss_pct));

  let originHost: string | null = null;
  try {
    originHost = new URL(job.target).hostname;
  } catch {
    /* not a URL */
  }

  // The worst of each Core Web Vital across the pages of the run, so one number per run can be
  // charted and alerted on.
  const vitals = worstVitals(body.navigation);
  const uid = `job-${body.job_id}`;
  // An on-demand test is kept out of every availability and alert calculation the same way
  // maintenance runs are.
  const manual = job.manual === true;
  const inMaintenance = manual || !!(await activeWindow(db, job.check_id, agent.id));
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const done = await client.query(Q.complete, [body.job_id, agent.id]);
    if (done.rowCount === 0) throw new HttpError(409, 'job is not open (already completed?)');
    await client.query('DELETE FROM job_live WHERE job_id = $1', [body.job_id]); // the live view ends with the run
    await dropFrames(client, [`job:${body.job_id}`]);

    await client.query(
      `INSERT INTO runs (uid, run_id, retry, ts, check_id, agent_uuid, job_id, agent_id, agent_site, test_id, test_name,
                         suite, target, project, status, raw_status, error, duration_ms, request_count, failed_requests,
                         http_errors, console_errors, page_errors, extra, path_sig, dest_loss_pct, problem_hop, maintenance, check_version, manual)
       VALUES ($1,$2,$28,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,(SELECT max(version) FROM check_versions WHERE check_id = $4),$29)`,
      [
        uid,
        uid,
        started.toISOString(),
        job.check_id,
        agent.id,
        body.job_id,
        agent.name,
        agent.site,
        job.slug,
        job.name,
        job.type,
        job.target,
        job.type === 'browser' ? 'chromium' : job.type,
        status,
        status === body.status ? (body.raw_status ?? status) : status,
        error?.slice(0, 1000) ?? null,
        int(body.duration_ms),
        int(body.network?.requests),
        count(body.network?.failedTotal, body.network?.failed),
        count(body.network?.httpErrorsTotal, body.network?.httpErrors),
        len(body.console?.errors),
        len(body.console?.pageErrors),
        JSON.stringify({
          has_artifacts: body.has_artifacts === true ? true : undefined, // the video, trace and screenshots follow the result
          // how long the run waited for the agent before it began (it runs one browser test at a time), kept apart from how long it took
          queued_ms: queuedMs(job.scheduled_for, job.leased_at),
          // how far the agent's clock was off, and how much its start time was moved to put it on this one
          clock:
            clock.offsetMs !== null || clock.movedMs
              ? { offset_ms: clock.offsetMs ?? undefined, moved_ms: clock.movedMs || undefined }
              : undefined,
          network: body.network ?? null,
          console: body.console ?? null,
          data:
            body.data || vitals
              ? {
                  ...(body.data ?? {}),
                  hops: undefined,
                  multipath: multipath ?? undefined,
                  mtu: mtu ?? undefined,
                  ...pathFacts,
                  ...(job.type === 'a2a' ? { peers: parsePaths(body.data?.peers) } : {}),
                  ...(vitals ? { vitals } : {}),
                }
              : null,
        }),
        pathSig,
        destLoss,
        problemHop,
        inMaintenance,
        Math.min(5, Math.max(0, Math.trunc(Number(body.retries) || 0))),
        manual,
      ],
    );
    // One statement per table, however many rows: a browser run can carry thousands of requests.
    // Every detail row carries its run's team and time: the tables are partitioned on the time, and the team is what their
    // row-level security checks.
    const detail = (table: string, columns: string[], types: string[], rows: unknown[][]) =>
      bulkInsert(
        client,
        table,
        [...columns, 'org_id', 'ts'],
        [...types, 'uuid', 'timestamptz'],
        rows.map((r) => [...r, job.org_id, started.toISOString()]),
      );
    await detail(
      'run_steps',
      ['run_uid', 'step', 'ms'],
      ['text', 'text', 'int4'],
      Object.entries(body.steps ?? {}).flatMap(([step, ms]) => {
        const v = int(ms);
        return v === null ? [] : [[uid, step, v]];
      }),
    );
    await detail(
      'page_perf',
      [
        'run_uid',
        'page',
        'ttfb_ms',
        'dom_content_ms',
        'load_ms',
        'fcp_ms',
        'lcp_ms',
        'cls',
        'inp_ms',
      ],
      ['text', 'text', 'int4', 'int4', 'int4', 'int4', 'int4', 'numeric', 'int4'],
      Object.entries(body.navigation ?? {}).map(([page, p]) => [
        uid,
        page,
        int(p.ttfbMs),
        int(p.domContentLoadedMs),
        int(p.loadMs),
        int(p.fcpMs),
        int(p.lcpMs),
        num(p.clsValue) === null ? null : Math.max(0, Math.round(num(p.clsValue)! * 10000) / 10000),
        int(p.inpMs),
      ]),
    );
    await detail(
      'hops',
      [
        'run_uid',
        'hop',
        'ip',
        'loss_pct',
        'sent',
        'last_ms',
        'avg_ms',
        'best_ms',
        'worst_ms',
        'stdev_ms',
        'asn',
        'org',
        'rdns',
        'country',
        'verdict',
        'jitter_ms',
        'jitter_max_ms',
        'alts',
      ],
      [
        'text',
        'int4',
        'text',
        'float4',
        'int4',
        'float4',
        'float4',
        'float4',
        'float4',
        'float4',
        'int4',
        'text',
        'text',
        'text',
        'text',
        'float4',
        'float4',
        'jsonb',
      ],
      hops.map((h, i) => [
        uid,
        h.hop,
        h.ip,
        h.loss_pct,
        h.sent ?? null,
        h.last_ms ?? null,
        h.avg_ms ?? null,
        h.best_ms ?? null,
        h.worst_ms ?? null,
        h.stdev_ms ?? null,
        h.asn ?? null,
        h.org ?? null,
        h.rdns ?? null,
        h.country ?? null,
        verdicts[i] ?? null,
        h.jitter_ms ?? null,
        h.jitter_max_ms ?? null,
        h.alts ? JSON.stringify(h.alts) : null,
      ]),
    );
    await detail(
      'run_requests',
      [
        'run_uid',
        'seq',
        'step',
        'url',
        'domain',
        'provider',
        'method',
        'status',
        'resource_type',
        'start_ms',
        'blocked_ms',
        'dns_ms',
        'connect_ms',
        'ssl_ms',
        'wait_ms',
        'receive_ms',
        'total_ms',
        'bytes',
        'req_headers',
        'res_headers',
      ],
      [
        'text',
        'int4',
        'text',
        'text',
        'text',
        'text',
        'text',
        'int4',
        'text',
        'int4',
        'int4',
        'int4',
        'int4',
        'int4',
        'int4',
        'int4',
        'int4',
        'int4',
        'jsonb',
        'jsonb',
      ],
      (body.requests ?? []).slice(0, deps.cfg.maxRequestsPerRun).map((r, i) => {
        const url = typeof r.url === 'string' ? r.url.slice(0, 500) : '';
        let domain = '';
        try {
          domain = new URL(url).hostname;
        } catch {
          /* data: urls etc. */
        }
        return [
          uid,
          i,
          typeof r.step === 'string' ? r.step : null,
          url,
          domain,
          domain ? providerFor(domain, originHost) : null,
          typeof r.method === 'string' ? r.method : null,
          int(r.status),
          typeof r.resourceType === 'string' ? r.resourceType : null,
          int(r.startMs),
          int(r.blockedMs),
          int(r.dnsMs),
          int(r.connectMs),
          int(r.sslMs),
          int(r.waitMs),
          int(r.receiveMs),
          int(r.totalMs),
          int(r.bytes),
          asJson(cleanHeaders(r.reqHeaders)),
          asJson(cleanHeaders(r.resHeaders)),
        ];
      }),
    );
    // Prometheus counters (runs, failures, time buckets): runs on demand and in maintenance are not counted, as in availability.
    if (!inMaintenance)
      await recordHist(client, {
        checkId: job.check_id,
        agentId: agent.id,
        orgId: job.org_id,
        type: job.type,
        status,
        durationMs: int(body.duration_ms),
        steps: body.steps,
      });
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }

  if (manual) return { uid };
  if (deps.otlp) {
    try {
      const team =
        (await db.query('SELECT slug FROM orgs WHERE id = $1', [job.org_id])).rows[0]?.slug ?? '';
      const tid = body.data?.trace_id;
      deps.otlp.record({
        ts: started,
        durationMs: body.duration_ms ?? 0,
        status,
        error,
        check: job.slug,
        checkName: job.name,
        type: job.type,
        team,
        agent: agent.name,
        site: (agent as { site?: string }).site ?? '',
        steps: body.steps,
        traceId: typeof tid === 'string' ? tid : null,
        uid,
        group: job.group_name ?? '',
        tags: Array.isArray(job.tags) ? job.tags : [],
        provider: (agent as { provider?: string | null }).provider ?? '',
        region: (agent as { region?: string | null }).region ?? '',
        stepSpans: Array.isArray(body.data?.step_spans)
          ? (body.data.step_spans as Array<{ step: string; startMs: number; ms: number }>)
          : undefined,
        requests: (body.requests ?? []).slice(0, MAX_REQUEST_SPANS) as OtlpRequest[],
        net: {
          loss_pct: destLoss,
          jitter_ms: typeof body.data?.jitter_ms === 'number' ? body.data.jitter_ms : null,
          hops: typeof pathFacts.hop_count === 'number' ? pathFacts.hop_count : null,
        },
        vitals: ((v) =>
          v ? { lcp: v.lcp_ms, fcp: v.fcp_ms, ttfb: v.ttfb_ms, inp: v.inp_ms, cls: v.cls } : null)(
          worstVitals(body.navigation),
        ),
        proxy: (
          (body.data as Record<string, unknown> | undefined)?.proxy as
            | { used?: boolean }
            | undefined
        )?.used
          ? (body.data!.proxy as { loss_pct?: number; avg_ms?: number; jitter_ms?: number })
          : null,
      });
    } catch (e) {
      console.error('otlp record failed:', (e as Error).message);
    }
  }
  // a passed browser result that is still to be compared with its baseline pictures is not final: a changed picture fails it
  const work = {
    uid,
    check_id: job.check_id,
    slug: job.slug,
    agent_uuid: agent.id,
    agent_id: agent.name,
  };
  if (status === 'passed' && waitsForPictures(job)) await holdEvaluation(db, work);
  else await evaluateRun(deps, work);
  return { uid };
}

export { systemDns };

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
