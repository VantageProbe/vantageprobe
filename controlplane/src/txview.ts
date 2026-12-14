import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { User } from './auth';
import type { Db } from './db';
import type { Input, Json } from './views';
import type { RunRow } from './dbtypes';
import type { StepRow } from './pages.runblocks';
import { param } from './input';

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export interface TxStep {
  step: string;
  start: number;
  ms: number;
  base: number | null;
  fail: boolean;
}
export interface TxPage {
  label: string;
  start: number;
  end: number;
}
export interface TxRequest {
  q?: number;
  hh?: boolean;
  m: string | null;
  u: string;
  s: number | null;
  b: number | null;
  t: number;
  o: number;
  ph: number[];
  /** how long the request waited before it could start (queue, connection limit); the phases begin after it */
  bl?: number;
  d: string | null;
  p: string | null;
  y: string | null;
  st: string | null;
}

/** Pages of a transaction: each document request starts one, which lasts until the next document starts or the last request ends. */
export function derivePages(reqs: TxRequest[], span: number): TxPage[] {
  const docs = reqs.filter((r) => r.y === 'document').sort((a, b) => a.o - b.o);
  const end = Math.max(span, ...reqs.map((r) => r.o + r.t));
  const label = (u: string) => {
    try {
      const x = new URL(u);
      return `${x.hostname}${x.pathname === '/' ? '' : x.pathname}`.slice(0, 80);
    } catch {
      return u.slice(0, 80);
    }
  };
  return docs.map((d, i) => ({
    label: label(d.u),
    start: d.o,
    end: i + 1 < docs.length ? docs[i + 1].o : end,
  }));
}

type NetErr = { url?: string; status?: number; failure?: string };
const netErr = (kind: 'failed' | 'http') => (e: NetErr) => ({
  kind,
  url: String(e.url ?? '').slice(0, 300),
  what: e.status ?? e.failure ?? 'failed',
});

/**
 * Steps with when each started. Newer runs report exact spans; older ones only have durations, so
 * those are laid end to end,
 * which is right for a journey that does nothing between steps and a close guess otherwise. A step
 * is marked failed when it is the
 * last one of a failed run: the one that was running when the run broke.
 */
export function stepsOf(
  spans: unknown,
  durations: StepRow[],
  failedRun: boolean,
  base: Map<string, number>,
): TxStep[] {
  const list: Array<{ step: string; start: number; ms: number }> = [];
  if (Array.isArray(spans) && spans.length) {
    for (const x of spans as Json[])
      if (
        typeof x.step === 'string' &&
        Number.isFinite(Number(x.startMs)) &&
        Number.isFinite(Number(x.ms))
      )
        list.push({
          step: x.step,
          start: Math.max(0, Number(x.startMs)),
          ms: Math.max(0, Number(x.ms)),
        });
  }
  if (!list.length) {
    let at = 0;
    for (const d of durations) {
      if (String(d.step).toUpperCase() === 'TOTAL') continue;
      list.push({ step: String(d.step), start: at, ms: Number(d.ms) });
      at += Number(d.ms);
    }
  }
  list.sort((a, b) => a.start - b.start);
  return list.map((s, i) => ({
    ...s,
    base: base.get(s.step) ?? null,
    fail: failedRun && i === list.length - 1,
  }));
}

type Files = { shots: string[]; videos: string[]; traces: string[] };

export function registerTxView(
  ui: FastifyInstance,
  db: Db,
  listFiles: (uid: string) => Promise<Files>,
): void {
  const U = (req: FastifyRequest): User => req.user!;

  // The headers of one request, fetched when its detail panel opens (they are too heavy to send for
  // every row of every run).
  ui.get('/checks/:id/request-headers', async (req, reply) => {
    const id = param(req, 'id');
    const q = req.query as Input;
    const org = U(req).orgId;
    const seq = Number(q.seq);
    if (!isUuid(id) || !/^job-\d+$/.test(String(q.uid ?? '')) || !Number.isInteger(seq))
      return reply.code(400).send({ error: 'uid and seq are required' });
    const r = (
      await db.query(
        `SELECT q.url, q.method, q.status, q.req_headers, q.res_headers FROM run_requests q JOIN runs r ON r.uid = q.run_uid
      WHERE q.run_uid = $1 AND q.seq = $2 AND r.check_id = $3 AND r.org_id = $4`,
        [q.uid, seq, id, org],
      )
    ).rows[0];
    if (!r) return reply.code(404).send({ error: 'not found' });
    return reply.header('cache-control', 'no-store').send({
      url: r.url,
      method: r.method,
      status: r.status,
      request: r.req_headers,
      response: r.res_headers,
    });
  });

  // One run laid out for the timeline: steps, pages, requests and the filmstrip. ?uid=… for a run,
  // ?near=<ms>&agent=… for the run of
  // that agent closest to a moment (a click on a bucket of the chart), ?latest=1&agent=… for the
  // newest. prev and next walk one agent's runs.
  ui.get('/checks/:id/run-view', async (req, reply) => {
    const id = param(req, 'id');
    const q = req.query as Input;
    const org = U(req).orgId;
    if (
      !isUuid(id) ||
      !(await db.query('SELECT 1 FROM checks WHERE id = $1 AND org_id = $2', [id, org])).rowCount
    )
      return reply.code(404).send({ error: 'not found' });
    const agent = typeof q.agent === 'string' && q.agent ? q.agent : null;
    let run: RunRow | undefined;
    if (typeof q.uid === 'string' && /^job-\d+$/.test(q.uid))
      run = (
        await db.query('SELECT * FROM runs WHERE uid = $1 AND check_id = $2 AND org_id = $3', [
          q.uid,
          id,
          org,
        ])
      ).rows[0];
    else if (Number.isFinite(Number(q.near)))
      run = (
        await db.query(
          `SELECT * FROM runs WHERE check_id = $1 AND org_id = $2 AND ($3::text IS NULL OR agent_id = $3) ORDER BY abs(extract(epoch FROM ts) * 1000 - $4::float8) LIMIT 1`,
          [id, org, agent, Number(q.near)],
        )
      ).rows[0];
    else
      run = (
        await db.query(
          'SELECT * FROM runs WHERE check_id = $1 AND org_id = $2 AND ($3::text IS NULL OR agent_id = $3) ORDER BY ts DESC LIMIT 1',
          [id, org, agent],
        )
      ).rows[0];
    if (!run) return reply.send({ run: null });

    const [steps, reqs, prev, next, latest, base, perf] = await Promise.all([
      db.query(`SELECT step, ms FROM run_steps WHERE run_uid = $1`, [run.uid]),
      db.query(
        `SELECT seq, step, url, domain, provider, method, status, resource_type, start_ms, blocked_ms, dns_ms, connect_ms, ssl_ms, wait_ms, receive_ms, total_ms, bytes, (req_headers IS NOT NULL OR res_headers IS NOT NULL) AS hh FROM run_requests WHERE run_uid = $1 ORDER BY start_ms, seq LIMIT 20000`,
        [run.uid],
      ),
      db.query(
        `SELECT r.uid FROM runs r, runs me WHERE me.uid = $4 AND r.check_id = $1 AND r.org_id = $2 AND r.agent_id = $3 AND (r.ts, r.uid) < (me.ts, me.uid) ORDER BY r.ts DESC, r.uid DESC LIMIT 1`,
        [id, org, run.agent_id, run.uid],
      ),
      db.query(
        `SELECT r.uid FROM runs r, runs me WHERE me.uid = $4 AND r.check_id = $1 AND r.org_id = $2 AND r.agent_id = $3 AND (r.ts, r.uid) > (me.ts, me.uid) ORDER BY r.ts, r.uid LIMIT 1`,
        [id, org, run.agent_id, run.uid],
      ),
      db.query(
        `SELECT uid FROM runs WHERE check_id = $1 AND org_id = $2 AND agent_id = $3 ORDER BY ts DESC LIMIT 1`,
        [id, org, run.agent_id],
      ),
      // how long each step usually takes from this agent: the median of the passing runs in the
      // week before this one
      db.query(
        `SELECT s.step, percentile_cont(0.5) WITHIN GROUP (ORDER BY s.ms) AS med FROM run_steps s JOIN runs r ON r.uid = s.run_uid, runs me
                WHERE me.uid = $4 AND r.check_id = $1 AND r.org_id = $2 AND r.agent_id = $3 AND r.status = 'passed' AND NOT COALESCE(r.maintenance, false) AND r.uid <> me.uid
                  AND r.ts < me.ts AND r.ts > me.ts - interval '7 days' GROUP BY s.step HAVING count(*) >= 5`,
        [id, org, run.agent_id, run.uid],
      ),
      db.query(
        `SELECT page, ttfb_ms, dom_content_ms, load_ms, fcp_ms, lcp_ms, cls, inp_ms FROM page_perf WHERE run_uid = $1 ORDER BY page`,
        [run.uid],
      ),
    ]);
    const requests: TxRequest[] = reqs.rows.map((r) => ({
      q: r.seq,
      hh: r.hh,
      m: r.method,
      u: r.url,
      s: r.status,
      b: r.bytes,
      t: r.total_ms ?? 0,
      o: r.start_ms ?? 0,
      bl: Math.max(0, Number(r.blocked_ms ?? 0)) || undefined,
      ph: [r.dns_ms, r.connect_ms, r.ssl_ms, r.wait_ms, r.receive_ms].map((x) =>
        Math.max(0, Number(x ?? 0)),
      ),
      d: r.domain,
      p: r.provider,
      y: r.resource_type,
      st: r.step,
    }));
    const stepList = stepsOf(
      run.extra?.data?.step_spans,
      steps.rows,
      run.status === 'failed',
      new Map(base.rows.map((b) => [b.step as string, Math.round(Number(b.med))])),
    );
    const files = await listFiles(run.uid);
    const frames = files.shots
      .map((n) => ({ n, m: /(?:^|\/)film-(\d+)-\d+\.jpe?g$/i.exec(n) }))
      .filter((x) => x.m)
      .map((x) => ({ at: Number(x.m![1]), url: `/artifacts/${run.uid}/${x.n}` }))
      .sort((a, b) => a.at - b.at);
    // the timeline reaches the last picture too: one is taken just after the final step ends
    const span = Math.max(
      Number(run.duration_ms ?? 0),
      ...stepList.map((s) => s.start + s.ms),
      ...requests.map((r) => r.o + r.t),
      ...frames.map((f) => f.at),
      1,
    );
    const shots = files.shots
      .filter((n) => !/(?:^|\/)film-\d+-\d+\.jpe?g$/i.test(n))
      .map((n) => `/artifacts/${run.uid}/${n}`);
    return reply.header('cache-control', 'no-store').send({
      run: {
        uid: run.uid,
        ts: run.ts,
        status: run.status,
        duration_ms: run.duration_ms,
        agent: run.agent_id,
        site: run.agent_site,
        error: run.error,
        manual: !!run.manual,
        target: run.target,
      },
      span,
      steps: stepList,
      pages: derivePages(requests, span),
      requests,
      total: Math.max(requests.length, Number(run.request_count ?? 0)),
      frames,
      shots,
      perf: perf.rows,
      counts: {
        failed: Number(run.failed_requests ?? 0),
        http: Number(run.http_errors ?? 0),
        console: Number(run.console_errors ?? 0),
        page: Number(run.page_errors ?? 0),
      },
      errors: {
        // the requests the browser gave up on (no answer at all) and the ones that got an error answer, kept apart because they are
        // different things: only the second can be a row of the waterfall
        network: [
          ...((run.extra?.network?.failed ?? []) as NetErr[]).slice(0, 25).map(netErr('failed')),
          ...((run.extra?.network?.httpErrors ?? []) as NetErr[]).slice(0, 25).map(netErr('http')),
        ],
        console: [
          ...((run.extra?.console?.errors ?? []) as string[]),
          ...((run.extra?.console?.pageErrors ?? []) as string[]),
        ]
          .slice(0, 25)
          .map((x) => String(x).slice(0, 300)),
      },
      prev: prev.rows[0]?.uid ?? null,
      next: next.rows[0]?.uid ?? null,
      latest: latest.rows[0]?.uid === run.uid,
    });
  });
}
