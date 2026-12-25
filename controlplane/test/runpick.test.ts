import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks } from './dom';

const apiRun = (ok: boolean, ms: number) => ({
  status: ok ? 'passed' : 'failed',
  error: ok ? undefined : 'step "orders": unexpected HTTP status 500',
  duration_ms: ms,
  data: {
    api_steps: [
      {
        name: 'login',
        method: 'POST',
        url: 'https://api.example.com/login',
        ok: true,
        status_code: 200,
        ms: ms / 2,
      },
      {
        name: 'orders',
        method: 'GET',
        url: 'https://api.example.com/orders',
        ok,
        status_code: ok ? 200 : 500,
        ms: ms / 2,
        error: ok ? undefined : 'unexpected HTTP status 500',
      },
    ],
    steps_total: 2,
    steps_passed: ok ? 2 : 1,
    completion_pct: ok ? 100 : 50,
    transaction_ms: ms,
  },
  steps: { login: ms / 2, orders: ms / 2 },
});

describe('a run is picked on the check page, in place', () => {
  let ctx: TestCtx;
  let first: string;
  let second: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  let id: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Orders API',
      slug: 'orders-api',
      type: 'api',
      target: 'https://api.example.com',
      cfg_steps: JSON.stringify([
        { name: 'login', url: 'https://api.example.com/login' },
        { name: 'orders', url: 'https://api.example.com/orders' },
      ]),
    });
    await addCheckVia(ctx, {
      name: 'Site',
      slug: 'site',
      type: 'http',
      target: 'https://example.com',
    });
    first = await runCheck(ctx, 'orders-api', apiRun(true, 120));
    second = await runCheck(ctx, 'orders-api', apiRun(false, 480));
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'orders-api'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('sends the address of an API or HTTP run to the check page, with that run picked', async () => {
    for (const uid of [first, second]) {
      const r = await get(`/runs/${uid}`);
      assert.equal(r.statusCode, 302);
      assert.match(
        String(r.headers.location),
        new RegExp(`^/checks/${id}\\?agent=.*&run=${uid}#transaction$`),
      );
    }
  });

  it('links every run on the page to the same page, to be swapped in place', async () => {
    const page = (await get(`/checks/${id}`)).body;
    assertHas(page, '[data-runpick]');
    assertHas(page, `a[data-pick][href="/checks/${id}?run=${first}#transaction"]`);
    assertHas(page, `a[data-pick][href="/checks/${id}?run=${second}#transaction"]`);
    assertLacks(page, `a[href="/runs/${first}"]`);
  });

  it('shows the run that was asked for: its steps, its error and the way back to the latest', async () => {
    const page = (await get(`/checks/${id}?run=${second}`)).body;
    assert.match(page, /unexpected HTTP status 500/);
    assertLacks(page, '[data-runpart=runbar] a[data-pick]'); // it is the latest
    assertHas(page, '[data-runpart=steps]', /orders/);
    const old = (await get(`/checks/${id}?run=${first}`)).body;
    assertHas(old, '[data-runpart=runbar] a[data-pick]', /Back to the latest run/);
    assert.ok(
      !/class="err">[^<]*unexpected HTTP status 500/.test(old.split('data-runpart="details"')[0]),
      'the older run passed, so its error is not shown',
    );
  });

  it('keeps what one run found in its own section, with the range chart above it, and the config in the summary', async () => {
    const page = (await get(`/checks/${id}?run=${second}`)).body;
    const overview = page.split('id="transaction"')[0];
    assert.equal(
      (overview.match(/API steps/g) ?? []).length,
      0,
      'the overview has the numbers and the config, not the steps',
    );
    const tx = page.split('id="transaction"')[1].split('id="runs"')[0];
    assert.equal((tx.match(/<h2[^>]*>API steps/g) ?? []).length, 1);
    // the one chart and its choice of measures are above the run, in their own section
    assertHas(overview, 'select#txmetric option', /Transaction time/);
    assertHas(overview, '#txchart');
    assertHas(overview, '.rangenav[data-metric=txmetric]');
    assertHas(tx, '[data-runpart=steps] .apistep');
  });

  it('draws an HTTP request’s phases as one bar above the table', async () => {
    const run = await runCheck(ctx, 'site', {
      data: { status_code: 200 },
      steps: { dns: 10, connect: 20, tls: 40, wait: 80, download: 50 },
      duration_ms: 200,
    });
    const siteId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    const page = (await get(`/checks/${siteId}?run=${run}`)).body;
    assertHas(page, '.phasebar i.ph-wait');
    // one table names each phase beside its colour, with its share of the run (there is no separate legend to repeat it)
    assertHas(page, '.steptable i.swatch');
    assertHas(page, '.steptable', /Wait for the server/);
    assertHas(page, '.steptable', /40%/); // 80 of 200 ms
  });

  it('starts with the transaction time and every phase drawn, which the picker shows as chosen', async () => {
    const run = await runCheck(ctx, 'site', {
      data: { status_code: 200 },
      steps: { dns: 10, connect: 20, wait: 80, download: 50 },
      duration_ms: 160,
    });
    await runCheck(ctx, 'site', {
      data: { status_code: 200 },
      steps: { dns: 12, connect: 18, wait: 90, download: 40 },
      duration_ms: 160,
    });
    const siteId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    const page = (await get(`/checks/${siteId}?run=${run}`)).body;
    const picker = /<select id="txmetric"[\s\S]*?<\/select>/.exec(page)![0];
    const chosen = [...picker.matchAll(/<option value="([^"]+)"[^>]*\bselected\b/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(chosen, ['total', 'step:dns', 'step:connect', 'step:wait', 'step:download']);
    const spec = JSON.parse(
      /data-spec="([^"]+)"/
        .exec(page.split('id="txchart"')[1])![1]
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&'),
    );
    const lines = spec.series.map((x: any) => String(x.id).split('|')[0]);
    for (const m of chosen) assert.ok(lines.includes(m), `${m} is drawn`);
    assert.equal(
      new Set(spec.series.map((x: any) => x.color)).size,
      5,
      'each phase has its own colour',
    );
  });
});
