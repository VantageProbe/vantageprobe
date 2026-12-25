/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, makeApp, TEST_DB, type TestCtx, up } from '../helpers';
import { ChangeHub } from '../../src/changehub';
import { Listener } from '../../src/listener';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

// A page that takes in new results is the same page afterwards: what was chosen on it is still chosen.
describe('live refresh of a check page', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let id = '';
  let org = '';
  let n = 0;
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, {
      name: 'Live',
      slug: 'live',
      type: 'http',
      target: 'https://live.example.com',
      interval_seconds: '30',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    id = c.id;
    org = c.org_id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (500000 + g), 'job-' || (500000 + g), now() - make_interval(secs => g * 30), $1, 't', 'passed', 100 + g % 7, $2, 'a1'
         FROM generate_series(1, 200) g`,
      [id, org],
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });
  const newRun = () =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || $3, 'job-' || $3, now(), $1, (SELECT id FROM agents WHERE org_id = $2 LIMIT 1), 't', 'passed', 777, $2, 'a1'`,
      [id, org, String(600000 + ++n)],
    );
  const open = async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    await context.addInitScript(() => {
      (window as any).PULSE_EVERY = 300;
      (window as any).PULSE_IDLE = 200;
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'load' });
    await page.waitForSelector('.rn-ranges a');
    await page.waitForSelector('#txchart svg');
    await page.evaluate(() => ((window as any).__same = true));
    await page.waitForTimeout(800);
    return { page, context };
  };

  it('keeps the chosen window, the chosen measures and the scroll, and shows the new run', async () => {
    const { page, context } = await open();
    const first = page.waitForResponse((r: any) => r.url().includes('/series?'), {
      timeout: 8000,
    });
    await page.locator('.rn-ranges a', { hasText: '1h' }).first().click();
    await first;
    const label = await page.locator('.rn-label').first().textContent();
    const measures = () =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll('#txmetric option:checked'))
          .map((o) => (o as HTMLOptionElement).value)
          .join(','),
      );
    const chosen = await measures();
    await page.evaluate(() => scrollTo(0, 120));
    const y = await page.evaluate(() => scrollY);
    const series = page.waitForResponse((r: any) => r.url().includes('/series?'), {
      timeout: 8000,
    });
    await newRun();
    await series; // the chart asked for its data again, for the window it was on
    await page.waitForTimeout(500);
    assert.equal(await page.evaluate(() => (window as any).__same === true), true, 'not reloaded');
    assert.equal(await page.evaluate(() => scrollY), y, 'the scroll did not move');
    assert.equal(await page.locator('.rn-label').first().textContent(), label, 'same window');
    assert.equal(await measures(), chosen, 'the chosen measures are still chosen');
    assert.ok(
      ((await page.locator('main').textContent()) ?? '').includes('777'),
      'the new run (777 ms) is on the page',
    );
    assert.equal(await page.locator('.live-pill.stale').count(), 0);
    await context.close();
  });

  it('never says it will refresh when nobody is typing', async () => {
    const { page, context } = await open();
    await page.mouse.click(5, 5); // a click that is not on anything
    await page.keyboard.press('Shift'); // a key that types nothing, a moment ago
    await page.mouse.wheel(0, 200);
    await newRun();
    await page.waitForTimeout(2500);
    assert.equal(await page.locator('.live-pill.stale').count(), 0, 'no message about waiting');
    assert.equal(await page.evaluate(() => (window as any).__same === true), true);
    await context.close();
  });

  it('leaves a selection of text alone', async () => {
    const { page, context } = await open();
    await page.evaluate(() => {
      const h = document.querySelector('main h1, main h2') as HTMLElement;
      const r = document.createRange();
      r.selectNodeContents(h);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(r);
      (window as any).__sel = String(getSelection());
    });
    await newRun();
    await page.waitForTimeout(1500);
    assert.equal(
      await page.evaluate(() => String(getSelection()) === (window as any).__sel),
      true,
      'what was selected is still selected',
    );
    assert.equal(await page.evaluate(() => (window as any).__same === true), true);
    await context.close();
  });
});

// Told, not asking: with the page's own asking slowed to once a minute, a new result still shows within moments, because the server pushes it.
describe('changes pushed to an open check page', { skip: !chromium }, () => {
  let ctx: TestCtx;
  const line = new Listener(TEST_DB);
  let base = '';
  let browser: any;
  let id = '';
  let org = '';
  before(async () => {
    ctx = await makeApp({}, undefined, undefined, { changes: new ChangeHub(line) });
    await up(line);
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, { name: 'Pushed', slug: 'pushed', target: 'https://push.example.com' });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    id = c.id;
    org = c.org_id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-' || (700000 + g), 'job-' || (700000 + g), now() - make_interval(secs => g * 30), $1, 't', 'passed', 100, $2, 'a1'
         FROM generate_series(1, 20) g`,
      [id, org],
    );
  });
  after(async () => {
    line.stop();
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('shows a new run within moments without asking for it', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
    await context.addInitScript(() => {
      (window as any).PULSE_EVERY = 60000;
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}`, { waitUntil: 'load' });
    await page.evaluate(() => ((window as any).__same = true));
    await page.waitForFunction(() => (window as any).VantageProbePulse?.pushing(), null, {
      timeout: 8000,
    });
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, test_id, status, duration_ms, org_id, agent_id)
       SELECT 'job-799999', 'job-799999', now(), $1, (SELECT id FROM agents WHERE org_id = $2 LIMIT 1), 't', 'failed', 4321, $2, 'a1'`,
      [id, org],
    );
    const asked: string[] = [];
    page.on('request', (r: any) => asked.push(r.url()));
    await page
      .waitForFunction(() => document.body.innerHTML.includes('job-799999'), null, {
        timeout: 5000,
      })
      .catch(async () => {
        throw new Error(`not shown; asked: ${asked.map((u) => u.replace(base, '')).join(' ')}`);
      });
    assert.equal(await page.evaluate(() => (window as any).__same === true), true, 'not reloaded');
    // a page in the background keeps no line open
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() => !(window as any).VantageProbePulse.pushing());
    await context.close();
  });
});
