import { randomBytes } from 'node:crypto';
import { METRIC_BOUNDS_MS, bucketsFor } from './promhist';
import {
  STEP_NAMES,
  SEQUENTIAL_TYPES,
  arrangeSteps,
  normalizeSteps,
  stepDisplay,
} from './stepphases';

/**
 * OpenTelemetry export. Every check result is pushed to any OTLP/HTTP collector (OpenTelemetry
 * Collector, Grafana Alloy, Tempo,
 * Datadog Agent, Honeycomb...) as metrics (duration, success, per-step duration) and as a span.
 * When a run sent a W3C traceparent,
 * the span carries that trace id, so the synthetic run and the application's own spans for the same
 * requests meet in one trace.
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set. Export problems never affect monitoring: results
 * are buffered and retried, and the
 * oldest are dropped if the collector stays away.
 */

/** What everything exported about a run is labelled with. */
export interface OtlpLabels {
  check: string;
  checkName: string;
  type: string;
  team: string;
  agent: string;
  site: string;
  group?: string;
  tags?: string[];
  provider?: string;
  region?: string;
}

/** What a run measured of the network. */
export interface OtlpNetwork extends OtlpLabels {
  ts: Date;
  /** The path to the destination. */
  net?: { loss_pct?: number | null; jitter_ms?: number | null; hops?: number | null } | null;
  /** The way to the proxy, when it was measured. */
  proxy?: { loss_pct?: number; avg_ms?: number; jitter_ms?: number } | null;
}

/** The network path of a run that was exported before the path was there. */
export interface OtlpPath extends OtlpNetwork {
  pathOnly: true;
}

export interface OtlpRun extends OtlpNetwork {
  durationMs: number;
  status: 'passed' | 'failed';
  error?: string | null;
  steps?: Record<string, number>;
  traceId?: string | null;
  uid: string;
  /** When each step of a browser run began, from the start of the run. */
  stepSpans?: Array<{ step: string; startMs: number; ms: number }>;
  /** The requests the run made (a browser run's network log, or an API check's calls). */
  requests?: OtlpRequest[];
  /** The slowest page's Web Vitals, in milliseconds (CLS is a score). */
  vitals?: {
    lcp?: number | null;
    fcp?: number | null;
    ttfb?: number | null;
    inp?: number | null;
    cls?: number | null;
  } | null;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Array<{ key: string; value: Record<string, unknown> }>;
  status: { code: number; message?: string };
}

export interface OtlpRequest {
  startMs?: number | null;
  totalMs?: number | null;
  url?: string;
  method?: string;
  status?: number | null;
  step?: string | null;
  dnsMs?: number | null;
  connectMs?: number | null;
  sslMs?: number | null;
  waitMs?: number | null;
  receiveMs?: number | null;
}

/** Most requests one run's trace carries: a page can make thousands, and a trace backend wants spans, not a log. */
export const MAX_REQUEST_SPANS = 300;

type Item = OtlpRun | OtlpPath;
const isRun = (r: Item): r is OtlpRun => !('pathOnly' in r);

type Fetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;
type Attr = {
  key: string;
  value: { stringValue?: string; intValue?: string; boolValue?: boolean };
};
const str = (key: string, v: string): Attr => ({ key, value: { stringValue: v } });
const int = (key: string, v: number): Attr => ({ key, value: { intValue: String(Math.round(v)) } });
const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** A URL without its query and fragment, which can carry tokens. */
const bareUrl = (u: string): string => {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname}`;
  } catch {
    return '';
  }
};
const nanos = (d: number) => String(BigInt(Math.round(d)) * 1_000_000n);

export class OtlpExporter {
  private runs: Item[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  dropped = 0;
  failures = 0;
  sent = 0;

  constructor(
    private readonly endpoint: string,
    private readonly headers: Record<string, string> = {},
    private readonly service = 'vantageprobe',
    private readonly fetchFn: Fetch = fetch as unknown as Fetch,
    private readonly max = 10_000,
  ) {}

  start(everyMs = 5000): void {
    if (!this.timer) {
      this.timer = setInterval(() => void this.flush(), everyMs);
      this.timer.unref();
    }
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
  get pending(): number {
    return this.runs.length + (this.retry?.runs.length ?? 0);
  }

  record(r: Item): void {
    this.runs.push(r);
    if (this.runs.length > this.max) {
      this.runs.splice(0, this.runs.length - this.max);
      this.dropped++;
    }
    if (this.runs.length >= 200) void this.flush();
  }

  private resource() {
    return {
      attributes: [
        str('service.name', this.service),
        str('service.namespace', 'synthetic-monitoring'),
      ],
    };
  }
  private attrs(r: OtlpLabels): Attr[] {
    return [
      str('vantageprobe.check', r.check),
      str('vantageprobe.check.name', r.checkName),
      str('vantageprobe.check.type', r.type),
      str('vantageprobe.team', r.team),
      str('vantageprobe.agent', r.agent),
      str('vantageprobe.site', r.site),
      ...(r.group ? [str('vantageprobe.check.group', r.group)] : []),
      ...(r.tags?.length ? [str('vantageprobe.check.tags', r.tags.join(','))] : []),
      ...(r.provider ? [str('cloud.provider', r.provider)] : []),
      ...(r.region ? [str('cloud.region', r.region)] : []),
    ];
  }

  metricsPayload(items: Item[]) {
    const runs = items.filter(isRun);
    const gauge = (name: string, unit: string, pts: { a: Attr[]; t: Date; v: number }[]) => ({
      name,
      unit,
      gauge: {
        dataPoints: pts.map((p) => ({
          attributes: p.a,
          timeUnixNano: nanos(p.t.getTime()),
          asDouble: p.v,
        })),
      },
    });
    /** One point for each that has the number; nothing when none has. */
    const measured = <T extends Item>(
      name: string,
      unit: string,
      of: T[],
      get: (r: T) => number | null | undefined,
    ) => {
      const pts = of.flatMap((r) => {
        const v = get(r);
        return fin(v) ? [{ a: this.attrs(r), t: r.ts, v }] : [];
      });
      return pts.length ? [gauge(name, unit, pts)] : [];
    };
    const stepPts = runs.flatMap((r) =>
      Object.entries(r.steps ?? {})
        .filter(([k]) => k.toUpperCase() !== 'TOTAL')
        .map(([k, v]) => ({ a: [...this.attrs(r), str('vantageprobe.step', k)], t: r.ts, v })),
    );
    return {
      resourceMetrics: [
        {
          resource: this.resource(),
          scopeMetrics: [
            {
              scope: { name: 'vantageprobe' },
              metrics: [
                ...measured('vantageprobe.check.duration', 'ms', runs, (r) => r.durationMs),
                ...measured('vantageprobe.check.success', '1', runs, (r) =>
                  r.status === 'passed' ? 1 : 0,
                ),
                ...(runs.length
                  ? [
                      {
                        // One point per run, delta temporality: a backend adds them into true percentiles over any window.
                        name: 'vantageprobe.check.run.duration',
                        unit: 'ms',
                        histogram: {
                          aggregationTemporality: 1,
                          dataPoints: runs
                            .filter((r) => fin(r.durationMs) && r.durationMs >= 0)
                            .map((r) => ({
                              attributes: this.attrs(r),
                              startTimeUnixNano: nanos(r.ts.getTime()),
                              timeUnixNano: nanos(r.ts.getTime() + r.durationMs),
                              count: '1',
                              sum: r.durationMs,
                              min: r.durationMs,
                              max: r.durationMs,
                              explicitBounds: [...METRIC_BOUNDS_MS],
                              bucketCounts: [
                                ...bucketsFor(r.durationMs),
                                r.durationMs > METRIC_BOUNDS_MS[METRIC_BOUNDS_MS.length - 1]
                                  ? 1
                                  : 0,
                              ].map(String),
                            })),
                        },
                      },
                    ]
                  : []),
                ...(stepPts.length
                  ? [gauge('vantageprobe.check.step.duration', 'ms', stepPts)]
                  : []),
                ...measured('vantageprobe.check.network.loss', '%', items, (r) => r.net?.loss_pct),
                ...measured(
                  'vantageprobe.check.network.jitter',
                  'ms',
                  items,
                  (r) => r.net?.jitter_ms,
                ),
                ...measured('vantageprobe.check.network.hops', '1', items, (r) => r.net?.hops),
                ...measured('vantageprobe.check.page.lcp', 'ms', runs, (r) => r.vitals?.lcp),
                ...measured('vantageprobe.check.page.fcp', 'ms', runs, (r) => r.vitals?.fcp),
                ...measured('vantageprobe.check.page.ttfb', 'ms', runs, (r) => r.vitals?.ttfb),
                ...measured('vantageprobe.check.page.inp', 'ms', runs, (r) => r.vitals?.inp),
                ...measured('vantageprobe.check.page.cls', '1', runs, (r) => r.vitals?.cls),
                // (agents before the current one leave a loss of nothing out)
                ...measured('vantageprobe.check.proxy.loss', '%', items, (r) =>
                  r.proxy ? (r.proxy.loss_pct ?? 0) : null,
                ),
                ...measured(
                  'vantageprobe.check.proxy.latency',
                  'ms',
                  items,
                  (r) => r.proxy?.avg_ms,
                ),
                ...measured(
                  'vantageprobe.check.proxy.jitter',
                  'ms',
                  items,
                  (r) => r.proxy?.jitter_ms,
                ),
              ],
            },
          ],
        },
      ],
    };
  }

  tracesPayload(items: Item[]) {
    return {
      resourceSpans: [
        {
          resource: this.resource(),
          scopeSpans: [
            {
              scope: { name: 'vantageprobe' },
              spans: items.filter(isRun).flatMap((r) => this.spansOf(r)),
            },
          ],
        },
      ],
    };
  }

  /**
   * One run as a tree: the run, then its steps or phases laid out in time, then each request under the step that made it,
   * so a trace backend draws the same waterfall the run's page does. Requests past MAX_REQUEST_SPANS are left out, and the
   * run says how many there were.
   */
  spansOf(r: OtlpRun): OtlpSpan[] {
    const traceId = /^[0-9a-f]{32}$/.test(r.traceId ?? '')
      ? (r.traceId as string)
      : randomBytes(16).toString('hex');
    const id = () => randomBytes(8).toString('hex');
    const t0 = r.ts.getTime();
    const rootId = id();
    const reqs = (r.requests ?? []).filter(
      (q) => fin(q.startMs) && fin(q.totalMs) && q.totalMs >= 0,
    );
    const root = {
      traceId,
      spanId: rootId,
      name: `check ${r.check}`,
      kind: 3,
      startTimeUnixNano: nanos(t0),
      endTimeUnixNano: nanos(t0 + Math.max(0, r.durationMs)),
      attributes: [
        ...this.attrs(r),
        str('vantageprobe.run', r.uid),
        ...(fin(r.net?.loss_pct)
          ? [{ key: 'vantageprobe.network.loss_pct', value: { doubleValue: r.net.loss_pct } }]
          : []),
        ...(fin(r.net?.hops) ? [int('vantageprobe.network.hops', r.net.hops)] : []),
        ...(reqs.length ? [int('vantageprobe.requests', reqs.length)] : []),
      ],
      status:
        r.status === 'failed'
          ? { code: 2, message: String(r.error ?? 'failed').slice(0, 300) }
          : { code: 1 },
    };
    // Steps: a browser run's own spans when the agent sent them; otherwise the steps end to end (phases follow one another).
    const named = Object.entries(r.steps ?? {})
      .filter(([k, v]) => k.toUpperCase() !== 'TOTAL' && fin(v))
      .map(([step, ms]) => ({ step, ms: Number(ms) }));
    let steps: Array<{ step: string; start: number; ms: number }> = [];
    if (r.stepSpans?.length)
      steps = r.stepSpans
        .filter((x) => typeof x.step === 'string' && fin(x.startMs) && fin(x.ms))
        .map((x) => ({ step: x.step, start: Math.max(0, x.startMs), ms: Math.max(0, x.ms) }));
    else if (r.type === 'browser' || SEQUENTIAL_TYPES.has(r.type)) {
      let at = 0;
      const ordered = SEQUENTIAL_TYPES.has(r.type) ? arrangeSteps(normalizeSteps(named)) : named;
      for (const x of ordered) {
        steps.push({ step: x.step, start: at, ms: x.ms });
        at += x.ms;
      }
    }
    steps.sort((a, b) => a.start - b.start);
    const stepSpans = steps.map((x, i) => ({
      traceId,
      spanId: id(),
      parentSpanId: rootId,
      name: STEP_NAMES[x.step] ?? stepDisplay(x.step),
      kind: 1,
      startTimeUnixNano: nanos(t0 + x.start),
      endTimeUnixNano: nanos(t0 + x.start + x.ms),
      attributes: [str('vantageprobe.step', x.step)],
      status: r.status === 'failed' && i === steps.length - 1 ? { code: 2 } : { code: 0 },
    }));
    const stepOf = new Map(steps.map((x, i) => [x.step, stepSpans[i].spanId]));
    const reqSpans = reqs.slice(0, MAX_REQUEST_SPANS).map((q) => {
      const url = bareUrl(q.url ?? '');
      let host = '';
      try {
        host = new URL(url).host;
      } catch {
        /* not a URL */
      }
      const method = (q.method || 'GET').toUpperCase();
      const start = t0 + (q.startMs as number);
      const status = fin(q.status) ? q.status : null;
      const phases = (
        [
          ['dns', q.dnsMs],
          ['connect', q.connectMs],
          ['tls', q.sslMs],
          ['wait', q.waitMs],
          ['download', q.receiveMs],
        ] as const
      ).filter(([, v]) => fin(v) && (v as number) >= 0);
      return {
        traceId,
        spanId: id(),
        parentSpanId: (q.step && stepOf.get(q.step)) || rootId,
        name: host ? `${method} ${host}` : method,
        kind: 3,
        startTimeUnixNano: nanos(start),
        endTimeUnixNano: nanos(start + (q.totalMs as number)),
        attributes: [
          str('http.request.method', method),
          ...(url ? [str('url.full', url)] : []),
          ...(host ? [str('server.address', host)] : []),
          ...(status !== null ? [int('http.response.status_code', status)] : []),
          ...phases.map(([k, v]) => int(`vantageprobe.request.${k}_ms`, v as number)),
        ],
        status: status !== null && (status >= 400 || status === 0) ? { code: 2 } : { code: 0 },
      };
    });
    return [root, ...stepSpans, ...reqSpans];
  }

  /** 'ok', 'unsupported' (the backend does not take this signal: 404, 405, 415, 501) or throws for anything worth retrying. */
  private async post(path: string, body: unknown): Promise<'ok' | 'unsupported'> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await this.fetchFn(`${this.endpoint}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.headers },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      if (res.ok) return 'ok';
      if ([404, 405, 415, 501].includes(res.status)) return 'unsupported';
      throw new Error(`${path} answered HTTP ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private off = new Set<string>(); // signals the backend does not accept (a traces-only backend such as Jaeger): not sent again
  private retry: { runs: Item[]; metricsDone: boolean; tracesDone: boolean } | null = null;

  /** Sends what is buffered. Each signal is sent on its own: one that succeeded is never sent twice, one that failed is retried. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.retry && !this.runs.length) return Promise.resolve();
    let job = this.retry;
    if (!job) {
      const runs = this.runs.splice(0, 500);
      job = { runs, metricsDone: false, tracesDone: !runs.some(isRun) };
    }
    this.retry = null;
    this.flushing = (async () => {
      const send = async (
        path: string,
        name: string,
        body: () => unknown,
        done: boolean,
      ): Promise<{ done: boolean; err?: Error }> => {
        if (done || this.off.has(name)) return { done: true };
        try {
          if ((await this.post(path, body())) === 'unsupported') {
            this.off.add(name);
            console.warn(
              `otlp: ${this.endpoint}${path} is not supported by the backend; ${name} will not be sent`,
            );
          }
          return { done: true };
        } catch (e) {
          return { done: false, err: e as Error };
        }
      };
      const [m, tr] = await Promise.all([
        send('/v1/metrics', 'metrics', () => this.metricsPayload(job.runs), job.metricsDone),
        send('/v1/traces', 'traces', () => this.tracesPayload(job.runs), job.tracesDone),
      ]);
      if (m.done && tr.done) this.sent += job.runs.length;
      else {
        this.failures++;
        this.retry = { runs: job.runs, metricsDone: m.done, tracesDone: tr.done };
        if (this.failures % 12 === 1)
          console.error('otlp export failed:', (m.err ?? tr.err)!.message);
        if (this.runs.length + job.runs.length > this.max) {
          this.dropped += this.runs.length + job.runs.length - this.max;
          this.runs.splice(0, this.runs.length + job.runs.length - this.max);
        }
      }
      this.flushing = null;
    })();
    return this.flushing;
  }
}

export function otlpFromEnv(env: NodeJS.ProcessEnv = process.env): OtlpExporter | undefined {
  const ep = (env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').replace(/\/+$/, '');
  if (!ep) return undefined;
  const headers: Record<string, string> = {};
  for (const kv of (env.OTEL_EXPORTER_OTLP_HEADERS ?? '').split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) headers[kv.slice(0, i).trim()] = decodeURIComponent(kv.slice(i + 1).trim());
  }
  return new OtlpExporter(ep, headers, env.OTEL_SERVICE_NAME || 'vantageprobe');
}
