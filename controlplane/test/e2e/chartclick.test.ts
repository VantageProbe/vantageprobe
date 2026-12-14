/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

// A check that runs often has more runs in a day than the chart draws one by one: its points average many runs. A click on one must pick a run and stay on the
// page, not leave for a list of a time window, and the strip under the range buttons must follow the measure the chart shows.
describe('clicking a point of a busy check', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let id = '';
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, {
      name: 'Busy',
      slug: 'busy',
      type: 'http',
      target: 'https://busy.example.com',
      interval_seconds: '10',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    id = c.id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, dest_loss_pct, org_id, agent_id)
       SELECT 'job-' || (100000 + g), 'job-' || (100000 + g), now() - make_interval(secs => g * 5), $1, 't', 'passed', 100 + (g % 50), CASE WHEN g % 100 = 3 THEN 60 ELSE 0 END, $2, 'a1'
         FROM generate_series(1, 3200) g`,
      [id, c.org_id],
    );
    await ctx.db.query(
      `INSERT INTO hops (run_uid, hop, ip, loss_pct, sent, avg_ms, org_id, ts) VALUES ('job-100001', 1, '10.0.0.1', 0, 10, 2, (SELECT org_id FROM runs WHERE uid = 'job-100001'), (SELECT ts FROM runs WHERE uid = 'job-100001')), ('job-100001', 2, '203.0.113.9', 0, 10, 9, (SELECT org_id FROM runs WHERE uid = 'job-100001'), (SELECT ts FROM runs WHERE uid = 'job-100001'))`,
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('picks a run in place from the chart', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'networkidle' });
    await page.evaluate(() => ((window as any).__stayed = 'yes'));
    assert.equal(
      await page.locator('[data-panel=performance] .rangenav').count(),
      1,
      'one chart, one strip',
    );
    // the chart redraws once its data has arrived and after a pick: find the drawn one and click it, trying again if it was replaced meanwhile
    for (let attempt = 0; ; attempt++) {
      try {
        const cap = page.locator('#txchart .cap').first();
        await cap.scrollIntoViewIfNeeded({ timeout: 3000 });
        const box = await cap.boundingBox();
        // a point near the middle of the 24 h window
        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.up();
        break;
      } catch (e) {
        if (attempt >= 3) throw e;
        await page.waitForLoadState('networkidle');
      }
    }
    await page.waitForFunction(() => location.search.includes('run='), null, { timeout: 8000 });
    assert.doesNotMatch(page.url(), /\/window/, 'not the time-window page');
    assert.equal(
      await page.evaluate(() => (window as any).__stayed),
      'yes',
      `the page was not reloaded (now at ${page.url()})`,
    );
  });

  it('redraws the strip for the measure picked, loss being one choice away from the time', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}#network`);
    const strip = () =>
      page.evaluate(
        () =>
          String(document.querySelector('[data-panel=network] .rangenav .rn-svg')?.innerHTML ?? '')
            .length,
      );
    assert.ok((await strip()) > 0, 'the strip is drawn');
    const asked: string[] = [];
    page.on('request', (r: any) => {
      if (r.url().includes('/overview?')) asked.push(r.url());
    });
    const answered = page.waitForResponse((r: any) => r.url().includes('/overview?metric=net'), {
      timeout: 8000,
    });
    await page.evaluate(() => {
      const sel = document.getElementById('netmetric') as HTMLSelectElement;
      for (const o of Array.from(sel.options)) o.selected = o.value === 'net:loss';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await answered;
    assert.ok(
      asked.some((u) => u.includes('metric=net')),
      'the strip asked for the measure that was picked',
    );
  });
});
