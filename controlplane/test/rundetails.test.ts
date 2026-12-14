import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks, assertText } from './dom';

// A browser run is looked at in one place: the transaction view of its check, with its video, trace, screenshots and web vitals under it.
describe('one place for a browser run', () => {
  let ctx: TestCtx;
  let checkId: string;
  let older: string;
  let newer: string;
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });

  before(async () => {
    ctx = await makeApp();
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
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'shop'`)).rows[0].id;
    await ctx.db.query(`UPDATE agents SET browser = true`);
    older = await runCheck(ctx, 'shop', {
      navigation: { product: { ttfbMs: 120, fcpMs: 800, lcpMs: 3200, clsValue: 0.31 } },
    });
    newer = await runCheck(ctx, 'shop', {
      navigation: { product: { ttfbMs: 90, fcpMs: 600, lcpMs: 1400, clsValue: 0.01 } },
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('sends the page of a browser run to its check, opened on that run', async () => {
    const r = await get(`/runs/${older}`);
    assert.equal(r.statusCode, 302);
    const to = String(r.headers.location);
    assert.match(to, new RegExp(`^/checks/${checkId}\\?agent=[^&]+&run=${older}#transaction$`));
    // a run that is not there is still not there
    assert.equal((await get('/runs/job-999999')).statusCode, 404);
  });

  it('opens the check on the run asked for, with its details below the view', async () => {
    const page = (await get(`/checks/${checkId}?run=${older}`)).body;
    assertHas(page, `.txview[data-uid="${older}"]`);
    assertHas(page, `#run-details[data-uid="${older}"]`);
    assertText(page, 'Web vitals and page timing');
    assert.match(page, />3\.2\d* s</, "the older run's largest paint");
    assertHas(page, 'a', 'Back to the latest run');
    // without a run it is whoever reported last
    const latest = (await get(`/checks/${checkId}`)).body;
    assertHas(latest, `#run-details[data-uid="${newer}"]`);
    assertLacks(latest, '.txview[data-uid]', undefined, 'the view picks the latest itself');
  });

  it('has no separate evidence page: the section is gone and nothing else is left over', async () => {
    const page = (await get(`/checks/${checkId}`)).body;
    assertLacks(page, 'button[data-tab="evidence"]');
    assertLacks(page, 'section[data-panel="evidence"]');
    assertHas(page, '#transaction');
  });

  it('serves the details of any run of the check, for the view to swap in, and of no other', async () => {
    const r = await get(`/checks/${checkId}/run-details?uid=${older}`);
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assertText(r.body, 'Web vitals and page timing');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal((await get(`/checks/${checkId}/run-details?uid=job-424242`)).statusCode, 404);
    assert.equal((await get(`/checks/${checkId}/run-details?uid=../../etc`)).statusCode, 404);
    assert.equal(
      (await get(`/checks/00000000-0000-4000-8000-000000000000/run-details?uid=${older}`))
        .statusCode,
      404,
    );
  });

  it('shows what an action that sent you back here has to say', async () => {
    const page = (
      await get(`/checks/${checkId}?run=${older}&ok=${encodeURIComponent('Baseline updated.')}`)
    ).body;
    assertHas(page, '.note', 'Baseline updated.');
  });

  it('leaves a run of any other kind of check on its own page', async () => {
    await addCheckVia(ctx, { name: 'Path', slug: 'path', type: 'traceroute', target: '8.8.8.8' });
    const uid = await runCheck(ctx, 'path', {
      data: {
        hops: [
          {
            hop: 1,
            ip: '192.168.1.1',
            loss_pct: 0,
            sent: 10,
            last_ms: 1,
            avg_ms: 1,
            best_ms: 1,
            worst_ms: 2,
            stdev_ms: 0,
          },
        ],
      },
    });
    assert.equal((await get(`/runs/${uid}`)).statusCode, 200);
  });

  it('shows what the test printed as its own section, open on a failed run, and keeps it out of the data listing', async () => {
    const ok = await runCheck(ctx, 'shop', { data: { log: 'cart has 2 items\n  ✓ checkout' } });
    const passed = (await get(`/checks/${checkId}/run-details?uid=${ok}`)).body;
    assertHas(passed, 'details[data-sec="output"] pre.testlog', 'cart has 2 items');
    assertLacks(passed, 'details[data-sec="output"][open]');
    assertLacks(passed, 'details[data-sec="data"] pre', 'cart has 2 items');
    const bad = await runCheck(ctx, 'shop', {
      status: 'failed',
      error: 'locator not found',
      data: { log: 'expected visible\n--- errors ---\nTimeoutError' },
    });
    const failed = (await get(`/checks/${checkId}/run-details?uid=${bad}`)).body;
    assertHas(failed, 'details[data-sec="output"][open] pre.testlog', 'TimeoutError');
    const none = await runCheck(ctx, 'shop', {});
    assertLacks(
      (await get(`/checks/${checkId}/run-details?uid=${none}`)).body,
      'details[data-sec="output"]',
    );
  });
});
