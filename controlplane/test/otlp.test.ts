import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { OtlpExporter, otlpFromEnv } from '../src/otlp';

describe('OpenTelemetry export', () => {
  let ctx: TestCtx;
  let exporter: OtlpExporter;
  let posts: { url: string; headers: Record<string, string>; body: any }[];
  let fail = false;
  const TRACE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  before(async () => {
    posts = [];
    exporter = new OtlpExporter(
      'http://collector.test:4318',
      { 'x-api-key': 'k1' },
      'vantageprobe-test',
      (async (url: string, init: { headers: Record<string, string>; body: string }) => {
        if (fail) return { ok: false, status: 503 };
        posts.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      }) as never,
    );
    ctx = await makeApp({}, undefined, undefined, { otlp: exporter });
    await ctx.db.query(`UPDATE agents SET provider = 'aws', region = 'eu-west-1'`);
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      target: 'https://shop.example.com',
      tags: 'shop',
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('exports each result as metrics and a span, keeping the traceparent trace id', async () => {
    await runCheck(ctx, 'checkout', {
      duration_ms: 420,
      steps: { dns: 20, ttfb: 300, TOTAL: 420 },
      data: { trace_id: TRACE },
    });
    await runCheck(ctx, 'checkout', {
      status: 'failed',
      duration_ms: 5000,
      error: 'dial tcp: i/o timeout',
      data: {
        proxy: {
          used: true,
          address: 'p:3128',
          sent: 10,
          received: 7,
          loss_pct: 30,
          avg_ms: 12.5,
          jitter_ms: 3.2,
        },
      },
    });
    assert.equal(exporter.pending, 2);
    await exporter.flush();
    assert.equal(exporter.pending, 0);
    const metrics = posts.find((p) => p.url.endsWith('/v1/metrics'))!,
      traces = posts.find((p) => p.url.endsWith('/v1/traces'))!;
    assert.equal(metrics.headers['x-api-key'], 'k1');
    assert.equal(metrics.headers['content-type'], 'application/json');
    const rm = metrics.body.resourceMetrics[0];
    assert.equal(
      rm.resource.attributes.find((a: any) => a.key === 'service.name').value.stringValue,
      'vantageprobe-test',
    );
    const byName = Object.fromEntries(rm.scopeMetrics[0].metrics.map((m: any) => [m.name, m]));
    assert.deepEqual(Object.keys(byName).sort(), [
      'vantageprobe.check.duration',
      'vantageprobe.check.proxy.jitter',
      'vantageprobe.check.proxy.latency',
      'vantageprobe.check.proxy.loss',
      'vantageprobe.check.run.duration',
      'vantageprobe.check.step.duration',
      'vantageprobe.check.success',
    ]);
    const h = byName['vantageprobe.check.run.duration'].histogram;
    assert.equal(h.aggregationTemporality, 1, 'delta: each point is one run');
    assert.equal(h.dataPoints[0].count, '1');
    assert.equal(h.dataPoints[0].sum, 420);
    assert.equal(h.dataPoints[0].bucketCounts.length, h.dataPoints[0].explicitBounds.length + 1);
    assert.equal(
      h.dataPoints[0].bucketCounts[h.dataPoints[0].explicitBounds.indexOf(500)],
      '1',
      '420 ms falls in the bucket up to 500 ms',
    );
    assert.deepEqual(
      [
        byName['vantageprobe.check.proxy.loss'],
        byName['vantageprobe.check.proxy.latency'],
        byName['vantageprobe.check.proxy.jitter'],
      ].map((m: any) => m.gauge.dataPoints.map((d: any) => d.asDouble)),
      [[30], [12.5], [3.2]],
      'only the run that went through a proxy has proxy points',
    );
    const dur = byName['vantageprobe.check.duration'].gauge.dataPoints;
    assert.deepEqual(
      dur.map((d: any) => d.asDouble),
      [420, 5000],
    );
    assert.deepEqual(
      byName['vantageprobe.check.success'].gauge.dataPoints.map((d: any) => d.asDouble),
      [1, 0],
    );
    const attr = (dp: any, k: string) =>
      dp.attributes.find((a: any) => a.key === k)?.value.stringValue;
    assert.deepEqual(
      [
        attr(dur[0], 'vantageprobe.check'),
        attr(dur[0], 'vantageprobe.check.type'),
        attr(dur[0], 'vantageprobe.team'),
        attr(dur[0], 'vantageprobe.agent'),
        attr(dur[0], 'vantageprobe.site'),
      ],
      ['checkout', 'http', 'main', 'local', 'hq'],
    );
    assert.deepEqual(
      [attr(dur[0], 'cloud.provider'), attr(dur[0], 'cloud.region')],
      ['aws', 'eu-west-1'],
      'where the agent runs',
    );
    const steps = byName['vantageprobe.check.step.duration'].gauge.dataPoints;
    assert.deepEqual(
      steps.map((s: any) => attr(s, 'vantageprobe.step')).sort(),
      ['dns', 'ttfb'],
      'TOTAL is not a step',
    );
    assert.match(dur[0].timeUnixNano, /^\d{19}$/, 'nanoseconds are strings of digits');
    const all = traces.body.resourceSpans[0].scopeSpans[0].spans;
    const spans = all.filter((x: any) => !x.parentSpanId);
    assert.equal(spans.length, 2);
    // the HTTP run's stages hang under it, one after another, in the same trace
    const kids = all.filter((x: any) => x.parentSpanId === spans[0].spanId);
    assert.equal(kids.length, 2, 'dns and ttfb; TOTAL is the run itself');
    assert.equal(kids[0].name, 'DNS lookup');
    assert.equal(kids[1].startTimeUnixNano, kids[0].endTimeUnixNano);
    assert.ok(kids.every((k: any) => k.traceId === TRACE));
    assert.equal(spans[0].traceId, TRACE, 'the run joins the trace its requests carried');
    assert.match(spans[1].traceId, /^[0-9a-f]{32}$/);
    assert.notEqual(spans[1].traceId, TRACE);
    assert.match(spans[0].spanId, /^[0-9a-f]{16}$/);
    assert.equal(spans[0].name, 'check checkout');
    assert.equal(spans[0].kind, 3);
    assert.equal(
      BigInt(spans[0].endTimeUnixNano) - BigInt(spans[0].startTimeUnixNano),
      420_000_000n,
    );
    assert.deepEqual(spans[0].status, { code: 1 });
    assert.deepEqual(spans[1].status, { code: 2, message: 'dial tcp: i/o timeout' });
  });

  it('sends a browser run as a tree: steps, then the requests each step made', () => {
    const e = new OtlpExporter('http://x', {}, 's', (async () => ({
      ok: true,
      status: 200,
    })) as never);
    const ts = new Date('2026-01-01T00:00:00Z');
    const spans = e.spansOf({
      ts,
      durationMs: 3000,
      status: 'failed',
      error: 'button missing',
      check: 'shop',
      checkName: 'Shop',
      type: 'browser',
      team: 't',
      agent: 'a',
      site: 's',
      uid: 'job-1',
      tags: ['web', 'shop'],
      steps: { '0010 Open home': 1200, '0020 Add to cart': 1800, TOTAL: 3000 },
      stepSpans: [
        { step: '0010 Open home', startMs: 0, ms: 1200 },
        { step: '0020 Add to cart', startMs: 1200, ms: 1800 },
      ],
      requests: [
        {
          step: '0010 Open home',
          startMs: 10,
          totalMs: 300,
          url: 'https://shop.test/?token=abc',
          method: 'get',
          status: 200,
          dnsMs: 5,
          waitMs: 200,
        },
        {
          step: '0020 Add to cart',
          startMs: 1300,
          totalMs: 90,
          url: 'https://api.shop.test/cart',
          method: 'POST',
          status: 500,
        },
        { startMs: 2000, totalMs: 10, url: 'https://cdn.test/a.js', status: 200 },
      ],
      vitals: { lcp: 900, cls: 0.02 },
    });
    const [root, s1, s2, r1, r2, r3] = spans;
    assert.equal(spans.length, 6);
    assert.equal(root.parentSpanId, undefined);
    assert.ok(spans.every((x) => x.traceId === root.traceId));
    assert.deepEqual(
      [s1.name, s2.name],
      ['Open home', 'Add to cart'],
      'step numbers are not part of the name',
    );
    assert.equal(s1.parentSpanId, root.spanId);
    assert.equal(BigInt(s2.startTimeUnixNano) - BigInt(root.startTimeUnixNano), 1_200_000_000n);
    assert.deepEqual(s2.status, { code: 2 }, 'the step running when the run broke');
    assert.equal(r1.parentSpanId, s1.spanId);
    assert.equal(r2.parentSpanId, s2.spanId);
    assert.equal(r3.parentSpanId, root.spanId, 'a request no step claims hangs from the run');
    assert.equal(r1.name, 'GET shop.test');
    const a = (sp: any, k: string) => sp.attributes.find((x: any) => x.key === k)?.value;
    assert.equal(
      a(r1, 'url.full').stringValue,
      'https://shop.test/',
      'the query string, which can hold tokens, is left out',
    );
    assert.equal(a(r2, 'http.response.status_code').intValue, '500');
    assert.deepEqual(r2.status, { code: 2 });
    assert.equal(a(r1, 'vantageprobe.request.dns_ms').intValue, '5');
    assert.equal(a(root, 'vantageprobe.check.tags').stringValue, 'web,shop');
    assert.equal(a(root, 'vantageprobe.requests').intValue, '3');
    const m = e.metricsPayload([
      {
        ts,
        durationMs: 3000,
        status: 'passed',
        check: 'c',
        checkName: 'c',
        type: 'browser',
        team: 't',
        agent: 'a',
        site: 's',
        uid: 'u',
        vitals: { lcp: 900, cls: 0.02 },
        net: { loss_pct: 5, hops: 11 },
      },
    ]);
    const names = m.resourceMetrics[0].scopeMetrics[0].metrics.map((x: any) => x.name);
    for (const n of [
      'vantageprobe.check.page.lcp',
      'vantageprobe.check.page.cls',
      'vantageprobe.check.network.loss',
      'vantageprobe.check.network.hops',
    ])
      assert.ok(names.includes(n), n);
    assert.ok(
      !names.includes('vantageprobe.check.page.inp'),
      'no point for a vital that was not measured',
    );
  });

  it('keeps results and retries when the collector is down, and bounds memory', async () => {
    posts.length = 0;
    fail = true;
    await runCheck(ctx, 'checkout', { duration_ms: 100 });
    await exporter.flush();
    assert.equal(exporter.pending, 1);
    assert.equal(exporter.failures, 1);
    assert.equal(posts.length, 0);
    fail = false;
    await exporter.flush();
    assert.equal(exporter.pending, 0);
    assert.equal(posts.filter((p) => p.url.endsWith('/v1/traces')).length, 1);
    const small = new OtlpExporter(
      'http://x',
      {},
      's',
      (async () => ({ ok: false, status: 500 })) as never,
      5,
    );
    for (let i = 0; i < 9; i++)
      small.record({
        ts: new Date(),
        durationMs: 1,
        status: 'passed',
        check: 'c',
        checkName: 'c',
        type: 'http',
        team: 't',
        agent: 'a',
        site: 's',
        uid: `job-${i}`,
      });
    assert.equal(small.pending, 5);
    assert.ok(small.dropped > 0);
  });

  it('monitoring is unaffected by a broken exporter, and is configured from the standard variables', async () => {
    fail = true;
    await runCheck(ctx, 'checkout', { duration_ms: 90 });
    assert.equal((await ctx.db.query(`SELECT count(*)::int AS n FROM runs`)).rows[0].n >= 4, true);
    fail = false;
    assert.equal(otlpFromEnv({}), undefined);
    const e = otlpFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com:4318/',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20abc,x-team=ops',
      OTEL_SERVICE_NAME: 'syn',
    })!;
    assert.ok(e);
    assert.equal((e as any).endpoint, 'https://otel.example.com:4318');
    assert.deepEqual((e as any).headers, { authorization: 'Bearer abc', 'x-team': 'ops' });
    assert.equal((e as any).service, 'syn');
  });

  it('works with a traces-only backend and never sends a signal twice', async () => {
    const got: string[] = [];
    const metricsStatus = 404;
    let tracesFail = 0;
    const e = new OtlpExporter('http://jaeger.test:4318', {}, 's', (async (url: string) => {
      const path = url.replace('http://jaeger.test:4318', '');
      if (path === '/v1/metrics') return { ok: false, status: metricsStatus };
      if (tracesFail > 0) {
        tracesFail--;
        return { ok: false, status: 503 };
      }
      got.push(path);
      return { ok: true, status: 200 };
    }) as never);
    const run = (i: number) => ({
      ts: new Date(),
      durationMs: 5,
      status: 'passed' as const,
      check: 'c',
      checkName: 'c',
      type: 'http',
      team: 't',
      agent: 'a',
      site: 's',
      uid: `job-${i}`,
    });
    e.record(run(1));
    await e.flush();
    assert.deepEqual(got, ['/v1/traces'], 'a backend without metrics still gets traces');
    assert.equal(e.pending, 0);
    e.record(run(2));
    await e.flush();
    assert.deepEqual(
      got,
      ['/v1/traces', '/v1/traces'],
      'metrics are not attempted again once the backend refused them',
    );
    // a transient failure of the supported signal is retried, and only that signal
    const f = new OtlpExporter('http://jaeger.test:4318', {}, 's', (async (url: string) => {
      const path = url.replace('http://jaeger.test:4318', '');
      (f as any).calls = [...((f as any).calls ?? []), path];
      if (path === '/v1/traces' && tracesFail > 0) {
        tracesFail--;
        return { ok: false, status: 503 };
      }
      return { ok: true, status: 200 };
    }) as never);
    tracesFail = 1;
    f.record(run(3));
    await f.flush();
    assert.equal(f.pending, 1);
    assert.deepEqual((f as any).calls.sort(), ['/v1/metrics', '/v1/traces']);
    (f as any).calls = [];
    await f.flush();
    assert.deepEqual(
      (f as any).calls,
      ['/v1/traces'],
      'metrics were delivered the first time and are not sent again',
    );
    assert.equal(f.pending, 0);
    void metricsStatus;
  });
});
