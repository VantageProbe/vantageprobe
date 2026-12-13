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

// The check page's chart from the keyboard: F walks the failed runs, P pins two runs and offers to compare them, ? lists the
// keys and Esc closes things one at a time.
describe('the chart from the keyboard', { skip: !chromium }, () => {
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
      name: 'Keys',
      slug: 'keys',
      type: 'http',
      target: 'https://keys.example.com',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    id = c.id;
    // one run a minute for the last hour; minutes 10, 25 and 40 ago failed
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id, error)
       SELECT 'job-' || (500000 + g), 'job-' || (500000 + g), now() - make_interval(mins => g), $1, 't',
              CASE WHEN g IN (10, 25, 40) THEN 'failed' ELSE 'passed' END, 100 + g % 7, $2, 'a1',
              CASE WHEN g IN (10, 25, 40) THEN 'timed out' END
         FROM generate_series(1, 55) g`,
      [id, c.org_id],
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('walks the failed runs, pins two to compare, lists the keys and closes them with Esc', async () => {
    const page = await (
      await browser.newContext({ extraHTTPHeaders: ADMIN, viewport: { width: 1280, height: 900 } })
    ).newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'networkidle' });
    const chart = page.locator('#txchart .ichart');
    await chart.focus();

    // F three times: the three failed runs, oldest first (none shown yet), then back to the first
    const tipTime = async () =>
      page.evaluate(
        () => (document.querySelector('#txchart .ichart') as any).__chart.hover as number,
      );
    const failedAt: number[] = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('f');
      failedAt.push(await tipTime());
      assert.match(
        await chart.locator('.ichart-pins').innerText(),
        new RegExp(`Failed run ${i + 1} of 3`),
      );
    }
    assert.ok(failedAt[0] < failedAt[1] && failedAt[1] < failedAt[2], 'oldest to newest');
    await page.keyboard.press('f');
    assert.equal(await tipTime(), failedAt[0], 'wraps to the first');
    assert.match(await chart.locator('.ichart-pins').innerText(), /back to the first/);
    await page.keyboard.press('Shift+F');
    assert.equal(await tipTime(), failedAt[2], 'Shift+F goes back');

    // pin this failed run, move on and pin a passed one: a link compares the later with the earlier
    await page.keyboard.press('p');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('p');
    assert.equal(await chart.locator('svg .pins .pin-dot').count(), 2);
    const link = chart.locator('.ichart-pins a', { hasText: 'Compare these two runs' });
    const href = await link.getAttribute('href');
    assert.match(href!, /^\/runs\/job-\d+\/compare\?with=job-\d+$/);
    const [later, earlier] = href!.match(/job-\d+/g)!.map((u: string) => Number(u.slice(4)));
    assert.ok(
      later < earlier,
      'the later run (smaller minute offset) is compared with the earlier one',
    );
    // pressing P on a pinned run unpins it
    await page.keyboard.press('p');
    assert.equal(await chart.locator('svg .pins .pin-dot').count(), 1);
    await page.keyboard.press('p');

    // ? lists the keys; Esc closes the list, then the tooltip, then the pins
    await page.keyboard.press('?');
    assert.ok(await chart.locator('.ichart-keys').isVisible());
    assert.equal(
      await page.evaluate(() => document.activeElement?.classList.contains('ichart')),
      true,
      "the page's own ? (all shortcuts) leaves a focused chart alone",
    );
    assert.match(await chart.locator('.ichart-keys').innerText(), /Next or previous failed run/);
    await page.keyboard.press('Escape');
    assert.ok(!(await chart.locator('.ichart-keys').isVisible()));
    await page.keyboard.press('Escape');
    assert.equal(await tipTime(), null);
    assert.equal(
      await chart.locator('svg .pins .pin-dot').count(),
      2,
      'the pins outlast the tooltip',
    );
    await page.keyboard.press('Escape');
    assert.equal(await chart.locator('svg .pins .pin-dot').count(), 0);
    assert.ok(!(await chart.locator('.ichart-pins').isVisible()));

    // the compare link opens the comparison of those two runs
    await page.keyboard.press('f');
    await page.keyboard.press('p');
    await page.keyboard.press('Home');
    await page.keyboard.press('p');
    // (opened with goto: the test signs in with a header, which a clicked link does not carry)
    const h2 = await link.getAttribute('href');
    const opened = await page.goto(base + h2);
    assert.equal(opened?.status(), 200);
    assert.match(await page.locator('h1').first().innerText(), /compar/i);
    assert.deepEqual(errors, []);
  });
});
