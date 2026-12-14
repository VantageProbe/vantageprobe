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

// A check that was paused: what is drawn must say so. No line may join the two sides of a stretch in which nothing ran.
describe('the charts of a check that was paused for a while', { skip: !chromium }, () => {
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
      name: 'Paused',
      slug: 'paused',
      type: 'http',
      target: 'https://paused.example.com',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    id = c.id;
    // every minute for two hours, nothing for three hours, then every minute for the last hour
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (700000 + g), 'job-' || (700000 + g), now() - make_interval(mins => g), $1, 't', 'passed', 100 + g % 7, $2, 'a1'
         FROM generate_series(1, 60) g`,
      [id, c.org_id],
    );
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (710000 + g), 'job-' || (710000 + g), now() - make_interval(mins => g), $1, 't', 'passed', 100 + g % 7, $2, 'a1'
         FROM generate_series(240, 360) g`,
      [id, c.org_id],
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('breaks the line of the overview strip and of the chart where nothing ran', async () => {
    const page = await (
      await browser.newContext({ extraHTTPHeaders: ADMIN, viewport: { width: 1280, height: 900 } })
    ).newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'networkidle' });
    const answered = page.waitForResponse((r: any) => r.url().includes('/series?'), {
      timeout: 8000,
    });
    await page.locator('.rn-ranges a', { hasText: '6h' }).first().click();
    await answered;
    await page.waitForLoadState('networkidle');
    const strip = await page.locator('.rn-svg').first().locator('polyline').count();
    assert.ok(strip >= 2, `the strip draws two stretches, not one joined line (${strip})`);
    const chart = await page.locator('#txchart svg.ichart-svg polyline').count();
    assert.ok(chart >= 2, `the chart draws two stretches, not one joined line (${chart})`);
  });
});
