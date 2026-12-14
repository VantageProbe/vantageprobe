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

// What a person sees of a check that runs every 10 seconds: the range an average hides, and times down to the second.
describe('the chart of a check that runs every 10 seconds', { skip: !chromium }, () => {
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
      name: 'Fast',
      slug: 'fast',
      type: 'http',
      target: 'https://fast.example.com',
      interval_seconds: '10',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    id = c.id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (300000 + g), 'job-' || (300000 + g), now() - make_interval(secs => g * 10), $1, 't', 'passed',
              CASE WHEN g = 4000 THEN 5000 ELSE 100 + (g % 5) END, $2, 'a1'
         FROM generate_series(1, 8640) g`,
      [id, c.org_id],
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  const hover = async (page: any, at: number) => {
    // the chart can draw itself again just after load (its width settles), so take the box of the one that stays
    let box: any = null;
    for (let i = 0; i < 5 && !box; i++) {
      const cap = page.locator('#txchart .cap').first();
      try {
        await cap.scrollIntoViewIfNeeded({ timeout: 2000 });
        box = await cap.boundingBox();
      } catch {
        await page.waitForTimeout(200);
      }
    }
    await page.mouse.move(box.x + box.width * at, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width * at + 2, box.y + box.height / 2);
    // the time only: a single run's header also carries its result (Passed, Failed)
    return page
      .locator('#txchart .tt-head')
      .first()
      .evaluate((el: Element) => el.firstChild?.textContent ?? '');
  };

  it('draws the range of the runs an averaged point stands for, and says it in the tooltip', async () => {
    const page = await (
      await browser.newContext({ extraHTTPHeaders: ADMIN, viewport: { width: 1280, height: 900 } })
    ).newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'networkidle' });
    assert.ok(
      (await page.locator('#txchart svg polygon.range').count()) > 0,
      'a band behind the line',
    );
    const head = await hover(page, 0.5);
    assert.match(head ?? '', / – /, 'a bucket is a range of time');
    assert.match(
      head ?? '',
      /\d\d:\d\d:\d\d/,
      'down to the second, since a bucket starts at odd seconds',
    );
    assert.match(
      await page.locator('#txchart .tt-sub', { hasText: 'average of' }).first().textContent(),
      /average of \d+ runs: .* to /,
    );
    assert.match(
      await page.locator('#txchart .tt-sub').last().textContent(),
      /slowest run in this period/,
      'what a click on an averaged point opens',
    );
  });

  it('shows a single run as an instant with seconds when the window is short', async () => {
    const page = await (
      await browser.newContext({ extraHTTPHeaders: ADMIN, viewport: { width: 1280, height: 900 } })
    ).newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'networkidle' });
    const answered = page.waitForResponse((r: any) => r.url().includes('/series?'), {
      timeout: 8000,
    });
    await page.locator('.rn-ranges a', { hasText: '1h' }).first().click();
    await answered;
    await page.waitForLoadState('networkidle');
    const head = await hover(page, 0.5);
    assert.match(head ?? '', /\d\d:\d\d:\d\d$/, `one run, to the second (${head})`);
    assert.doesNotMatch(head ?? '', / – /, 'an instant, not a range');
    assert.equal(
      await page.locator('#txchart svg polygon.range').count(),
      0,
      'no band for single runs',
    );
  });

  it('puts seconds on the axis for a window of a few minutes, with ticks between whole minutes when it is shorter still', async () => {
    const page = await (
      await browser.newContext({ extraHTTPHeaders: ADMIN, viewport: { width: 1280, height: 900 } })
    ).newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'networkidle' });
    const axis = (seconds: number) =>
      page.evaluate((span: number) => {
        const c = (document.querySelector('#txchart .ichart') as any).__chart;
        const to = Date.now();
        c.span = [to - span * 1000, to]; // what a zoom sets
        c.draw();
        return Array.from(document.querySelectorAll('#txchart svg text.tick'))
          .map((e) => e.textContent ?? '')
          .filter((l) => /^\d\d:\d\d(:\d\d)?$/.test(l));
      }, seconds);
    const four = (await axis(240)) as string[];
    assert.ok(four.length >= 3, `time labels on the axis (${four.join(', ')})`);
    assert.ok(
      four.every((l: string) => /^\d\d:\d\d:\d\d$/.test(l)),
      `a window of four minutes labels its seconds: ${four.join(', ')}`,
    );
    const short = (await axis(90)) as string[];
    assert.ok(
      short.some((l: string) => Number(l.slice(-2)) % 60 !== 0),
      `a window of a minute and a half has ticks between whole minutes: ${short.join(', ')}`,
    );
  });
});
