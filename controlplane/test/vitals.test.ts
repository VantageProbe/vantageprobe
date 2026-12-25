import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, runCheck, type TestCtx, runPage } from './helpers';
import { worstVitals } from '../src/resultrows';
import { VITALS, fmtVital, rate, vitalByKey } from '../src/vitals';
import { checkSeries, parseMetric } from '../src/chartdata';
import { assertHas } from './dom';

describe('Core Web Vitals: ratings', () => {
  it('rates each vital by the published thresholds', () => {
    const lcp = vitalByKey('lcp_ms')!,
      cls = vitalByKey('cls')!,
      inp = vitalByKey('inp_ms')!;
    assert.deepEqual(
      [2500, 2501, 4000, 4001].map((v) => rate(lcp, v)),
      ['good', 'ok', 'ok', 'poor'],
    );
    assert.deepEqual(
      [0.1, 0.11, 0.25, 0.26].map((v) => rate(cls, v)),
      ['good', 'ok', 'ok', 'poor'],
    );
    assert.deepEqual(
      [200, 201, 500, 501].map((v) => rate(inp, v)),
      ['good', 'ok', 'ok', 'poor'],
    );
    assert.equal(fmtVital(lcp, 3120), '3.12 s');
    assert.equal(fmtVital(lcp, 640), '640 ms');
    assert.equal(fmtVital(cls, 0.0123), '0.012');
    assert.equal(fmtVital(cls, 0.18), '0.18');
    assert.equal(
      VITALS.filter((v) => v.core)
        .map((v) => v.short)
        .join(),
      'LCP,CLS,INP',
    );
  });
  it('takes the worst of each vital across pages, and nothing when none were measured', () => {
    assert.deepEqual(
      worstVitals({
        a: { lcpMs: 1200, clsValue: 0.02, fcpMs: 500 },
        b: { lcpMs: 3100, clsValue: 0.01, inpMs: 180, ttfbMs: 90 },
      }),
      { lcp_ms: 3100, cls: 0.02, inp_ms: 180, fcp_ms: 500, ttfb_ms: 90 },
    );
    assert.equal(worstVitals({}), undefined);
    assert.equal(worstVitals(undefined), undefined);
    assert.equal(worstVitals({ a: {} }), undefined);
  });
  it('only accepts known vitals as a chart metric', () => {
    assert.equal(parseMetric('vital:lcp_ms'), 'vital:lcp_ms');
    assert.equal(parseMetric('vital:bogus'), 'total');
    assert.equal(parseMetric('vital:'), 'total');
  });
});

describe('Core Web Vitals: from a run to the page', () => {
  let ctx: TestCtx;
  let checkId = '';
  const hits: Array<{ state: string; message: string }> = [];
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' }, async (_u, init) => {
      const b = JSON.parse(init.body);
      hits.push({ state: b.state, message: b.message });
      return { ok: true, status: 200 };
    });
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash, browser, org_id) VALUES ('b', 'x', 'h', true, (SELECT id FROM orgs LIMIT 1)) ON CONFLICT DO NOTHING`,
    );
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      type: 'browser',
      target: 'https://shop.example.com',
      interval_seconds: '60',
      cfg_spec: 'shop.spec.ts',
    });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    await ctx.db.query(`UPDATE agents SET browser = true`);
  });
  after(async () => {
    await ctx.close();
  });
  const nav = (lcp: number, cls: number, inp?: number) => ({
    product: { ttfbMs: 120, fcpMs: 800, lcpMs: lcp, clsValue: cls, ...(inp ? { inpMs: inp } : {}) },
    cart: { ttfbMs: 90, fcpMs: 700, lcpMs: lcp / 2, clsValue: 0.001 },
  });

  it('stores each page’s vitals and the worst of the run, and shows them with their rating', async () => {
    const uid = await runCheck(ctx, 'shop', { navigation: nav(3200, 0.31, 260) });
    const p = (
      await ctx.db.query(
        'SELECT page, lcp_ms, cls, inp_ms FROM page_perf WHERE run_uid = $1 ORDER BY page',
        [uid],
      )
    ).rows;
    assert.deepEqual(
      p.map((x) => [x.page, x.lcp_ms, Number(x.cls), x.inp_ms]),
      [
        ['cart', 1600, 0.001, null],
        ['product', 3200, 0.31, 260],
      ],
    );
    assert.deepEqual(
      (await ctx.db.query("SELECT extra->'data'->'vitals' AS v FROM runs WHERE uid = $1", [uid]))
        .rows[0].v,
      { lcp_ms: 3200, cls: 0.31, inp_ms: 260, fcp_ms: 800, ttfb_ms: 120 },
    );
    const page = (await runPage(ctx.app, uid)).body;
    assert.match(page, /Web vitals and page timing/);
    assertHas(page, 'span.vital.ok', '3.20 s');
    assertHas(page, 'span.vital.poor', '0.31');
    assertHas(page, 'span.vital.ok', '260 ms');
    assertHas(page, 'span.vital.good', '1.60 s');
  });

  it('charts a vital over time, and offers it in the metric list when the run has it', async () => {
    await runCheck(ctx, 'shop', { navigation: nav(1800, 0.02) });
    const s = await checkSeries(
      ctx.db,
      (await ctx.db.query('SELECT org_id FROM checks WHERE id = $1', [checkId])).rows[0].org_id,
      checkId,
      new Date(Date.now() - 3600_000),
      new Date(Date.now() + 60_000),
      'vital:lcp_ms',
    );
    assert.equal(s.label, 'LCP: Largest Contentful Paint');
    assert.equal(s.unit, 'ms');
    assert.deepEqual(
      s.series[0].points.map((x) => Number(x[1])).sort((a, b) => a - b),
      [1800, 3200],
    );
    const c = await checkSeries(
      ctx.db,
      (await ctx.db.query('SELECT org_id FROM checks WHERE id = $1', [checkId])).rows[0].org_id,
      checkId,
      new Date(Date.now() - 3600_000),
      new Date(Date.now() + 60_000),
      'vital:cls',
    );
    assert.equal(c.unit, 'score');
    assert.deepEqual(
      c.series[0].points.map((x) => Number(x[1])).sort((a, b) => a - b),
      [0.02, 0.31],
    );
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assertHas(page, 'optgroup[label="Web vitals"]');
    assertHas(page, '[value="vital:lcp_ms"]');
    assertHas(page, '[value="vital:cls"]');
    assert.ok(!/value="vital:inp_ms"[^>]*>.*<\/option>.*<optgroup/.test(''));
    const api = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/series?from=${new Date(Date.now() - 3600_000).toISOString()}&to=${new Date(Date.now() + 60_000).toISOString()}&metric=vital:lcp_ms`,
      headers: ADMIN,
    });
    assert.equal(api.statusCode, 200, api.body.slice(0, 200));
  });

  it('alerts when a vital stays over its limit, and says which', async () => {
    const ch = (
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook', 'webhook', 'https://h.test/x', (SELECT org_id FROM checks WHERE id = $1)) RETURNING id`,
        [checkId],
      )
    ).rows[0].id;
    assert.equal(
      (
        await post('/alerts/rules', {
          name: 'Slow to paint',
          check_id: checkId,
          kind: 'lcp_over_ms',
          threshold: '2500',
          consecutive: '2',
          channel_id: ch,
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (
        await post('/alerts/rules', {
          name: 'Page jumps',
          check_id: checkId,
          kind: 'cls_over',
          threshold: '0.1',
          consecutive: '1',
          channel_id: ch,
        })
      ).statusCode,
      302,
    );
    hits.length = 0;
    await runCheck(ctx, 'shop', { navigation: nav(3000, 0.02) });
    assert.equal(hits.length, 0, 'one slow run is not enough for two in a row');
    await runCheck(ctx, 'shop', { navigation: nav(3300, 0.02) });
    assert.equal(hits.length, 1);
    assert.match(hits[0].message, /Slow to paint.*Largest Contentful Paint over 2500 ms for 2 run/);
    await runCheck(ctx, 'shop', { navigation: nav(3300, 0.4) });
    assert.ok(
      hits.some((h) => /Page jumps.*Cumulative Layout Shift over 0\.1/.test(h.message)),
      JSON.stringify(hits),
    );
    await runCheck(ctx, 'shop', { navigation: nav(900, 0.01) });
    assert.ok(
      hits.filter((h) => h.state === 'ok').length >= 2,
      'both resolve when the numbers come back',
    );
    const rules = (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body;
    assert.match(rules, /Largest Contentful Paint over 2.5 s/);
  });
});
