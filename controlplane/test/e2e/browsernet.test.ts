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

const run = (second: string, ms: number, loss: number) => ({
  duration_ms: ms,
  steps: { Open: ms / 2, Pay: ms / 2 },
  data: {
    dest_loss_pct: loss,
    hops: [
      { ttl: 1, ip: '10.0.0.1', rtt_ms: 1 },
      { ttl: 2, ip: second, rtt_ms: ms / 20 },
      { ttl: 3, ip: '93.184.216.34', rtt_ms: ms / 10 },
    ],
  },
});

// A browser check keeps its own transaction view, but its Network tab works like every other check's: the same measures, and a point picks the path.
describe('the Network tab of a browser check', { skip: !chromium }, () => {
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
      name: 'Checkout',
      slug: 'checkout-net',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'a.spec.ts',
    });
    await ctx.db.query('UPDATE agents SET browser = true');
    const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
    const back = Math.max(60_000, Math.min(5 * 3_600_000, (Date.now() - monthStart) / 2));
    await runCheck(ctx, 'checkout-net', {
      ...run('62.1.1.1', 400, 2),
      started_at: new Date(Date.now() - back).toISOString(),
    });
    await runCheck(ctx, 'checkout-net', run('62.9.9.9', 200, 0));
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout-net'`)).rows[0].id;
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('follows a point picked on the Performance chart too', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/${id}`);
    await page.evaluate(() => ((window as any).__stayed = 'yes'));
    const path = () =>
      page.evaluate(() => document.querySelector('[data-runpart=network]')?.textContent ?? '');
    await page.waitForFunction(() => document.querySelector('.txview-ready'));
    assert.match(await path(), /62\.9\.9\.9/);
    const cap = page.locator('#txchart .cap').first();
    await cap.scrollIntoViewIfNeeded();
    const box = await cap.boundingBox();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForFunction(
      () => /62\.1\.1\.1/.test(document.querySelector('[data-runpart=network]')?.textContent ?? ''),
      null,
      { timeout: 8000 },
    );
    assert.equal(
      await page.evaluate(() => (window as any).__stayed),
      'yes',
      'the page was not reloaded',
    );
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('offers network measures only, and a click on a point shows that run’s path', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/${id}#network`);
    const labels = await page.$$eval('#netmetric option', (o: any[]) =>
      o.map((x) => x.textContent.trim()),
    );
    assert.ok(labels.length > 0, 'the network chart has measures');
    assert.ok(
      !labels.some((l: string) => /^Step/i.test(l)),
      'no transaction steps among the network measures: ' + labels.join(' | '),
    );
    const shown = () =>
      page.evaluate(
        () => document.querySelector('#network [data-runpart=network]')?.textContent ?? '',
      );
    await page.evaluate(() => ((window as any).__stayed = 'yes'));
    const before = await shown();
    assert.match(before, /62\.9\.9\.9/, 'the latest run’s path to start with');
    const cap = page.locator('#netchart .cap').first();
    await cap.scrollIntoViewIfNeeded();
    const box = await cap.boundingBox();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForFunction(
      () =>
        /62\.1\.1\.1/.test(
          document.querySelector('#network [data-runpart=network]')?.textContent ?? '',
        ),
      null,
      { timeout: 8000 },
    );
    assert.match(page.url(), /run=/);
    assert.equal(
      await page.evaluate(() => (window as any).__stayed),
      'yes',
      'the page was not reloaded',
    );
    assert.equal(await page.locator('#network').isVisible(), true, 'the Network tab stays open');
    const groups = await page.$$eval('#netmetric', (s: any[]) =>
      s[0].getAttribute('data-pct-label'),
    );
    assert.equal(groups, 'Loss');
    assert.deepEqual(errors, []);
    await context.close();
  });
});
