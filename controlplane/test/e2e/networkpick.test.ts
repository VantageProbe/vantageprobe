/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const trace = (second: string, ms: number) => ({
  duration_ms: ms,
  data: {
    resolved_ip: '93.184.216.34',
    destination_reached: true,
    hops: [
      { ttl: 1, ip: '10.0.0.1', rtt_ms: 1 },
      { ttl: 2, ip: second, rtt_ms: ms / 2 },
      { ttl: 3, ip: '93.184.216.34', rtt_ms: ms },
    ],
  },
});

// The Network tab starts with its own time chart, so the path can be looked at as it was at any moment.
describe('the Network tab over time', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let id = '';
  let older = '';
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, {
      name: 'Path to site',
      slug: 'path-to-site',
      type: 'traceroute',
      target: 'example.com',
    });
    // the older run started earlier, but not before the start of this month: runs are kept in monthly partitions, and moving one across a month
    // boundary would delete it and its hops
    const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
    const back = Math.max(60_000, Math.min(5 * 3_600_000, (Date.now() - monthStart) / 2));
    await runCheck(ctx, 'path-to-site', {
      ...trace('62.1.1.1', 40),
      started_at: new Date(Date.now() - back).toISOString(),
    });
    await runCheck(ctx, 'path-to-site', trace('62.9.9.9', 20));
    // the run is known by the router it went through, not by the order the jobs were handed out
    older = (await ctx.db.query(`SELECT run_uid FROM hops WHERE ip = '62.1.1.1' LIMIT 1`)).rows[0]
      .run_uid;
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'path-to-site'`)).rows[0].id;
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('has one chart above the path, and a click on a point shows that run’s path in the same page', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/${id}#network`);
    await page.evaluate(() => ((window as any).__stayed = 'yes'));
    assert.equal(await page.locator('#netchart .chart').count(), 1, 'a chart above the path');
    assert.equal(
      await page.locator('.rangenav[data-chart=netchart]').count(),
      1,
      'with the range buttons',
    );
    // which run is shown is told by the run bar, which every part of the page below follows
    const shown = () => page.getAttribute('[data-runpart=runbar]', 'data-run');
    const latest = await shown();
    assert.ok(latest && latest !== older, 'the latest run’s path to start with');
    // a click on the older point (the left of the 24 h chart): its path is shown, in the same page
    const cap = page.locator('#netchart .cap').first();
    await cap.scrollIntoViewIfNeeded();
    const box = await cap.boundingBox();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForFunction((u: string) => location.search.includes(u), older);
    await page.waitForFunction(
      (u: string) =>
        document.querySelector('[data-runpart=runbar]')?.getAttribute('data-run') === u,
      older,
    );
    assert.equal(await shown(), older, 'the path of the picked run replaced the latest one');
    // the graph of a picked run is that run's own path, with the note that says so; the merged routes are what the latest run shows
    const specOf = () =>
      page.evaluate(() => {
        const el = document.querySelector('#network [data-runpart=network] .pr');
        return JSON.parse(el?.getAttribute('data-spec') ?? '{}');
      });
    assert.equal((await specOf()).graph, undefined, 'the graph is of that run alone');
    assert.match(
      await page.textContent('#network [data-runpart=network]'),
      /The path of this run alone/,
    );
    // what was swapped in is in the reader's own time, like the rest of the page, not the server's UTC text
    assert.doesNotMatch(
      await page.textContent('[data-runpart=runbar]'),
      /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/,
      'the time of the picked run is shown as local time',
    );
    assert.doesNotMatch(
      await page.textContent('[data-runpart=network]'),
      /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC/,
    );
    assert.equal(
      await page.evaluate(() => (window as any).__stayed),
      'yes',
      'the page was not reloaded',
    );
    assert.match(page.url(), /#network$/, 'the Network tab stays open');
    assert.equal(
      await page.locator('#network').isVisible(),
      true,
      'the path is on the page, below the run',
    );
    assert.deepEqual(errors, []);
    await context.close();
  });
});
