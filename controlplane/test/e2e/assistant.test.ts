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

describe('the assistant panel', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  before(async () => {
    ctx = await makeApp({}, async (url, init) => {
      if (!url.startsWith('https://models.test/')) return { ok: true, status: 200 };
      const body = JSON.parse(init.body);
      const asked = body.messages.filter((m: any) => m.role === 'user').pop().content;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: asked.startsWith('format')
                    ? '**Two** checks failed:\n- Checkout at 02:10\n- Search at 02:40'
                    : `You asked: ${asked}`,
                },
              },
            ],
          }),
      } as never;
    });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
    const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO ai_settings (org_id, enabled, endpoint, model) VALUES ($1, true, 'https://models.test/v1', 'm')`,
      [org],
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('opens from the corner, answers, keeps the conversation, and closes with Escape', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks`, { waitUntil: 'load' });
    await page.waitForSelector('#as-btn');
    assert.equal(await page.locator('#as-panel').isHidden(), true, 'closed until asked for');
    await page.click('#as-btn');
    await page.locator('#as-panel textarea').fill('how is checkout?');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.as-msg.as-assistant:has-text("You asked: how is checkout?")');
    await page.locator('#as-panel textarea').fill('and yesterday?');
    await page.click('#as-panel .btn.pri');
    await page.waitForSelector('.as-msg.as-assistant:has-text("You asked: and yesterday?")');
    assert.ok((await page.locator('.as-msg.as-user').count()) === 2);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#as-panel').isHidden(), true);
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('offers questions that fit the page, formats the answer, and opens from the keyboard', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks`, { waitUntil: 'load' });
    await page.waitForSelector('#as-btn');
    assert.match((await page.locator('#as-btn').textContent()) ?? '', /Ask Argus/);
    await page.keyboard.press('Control+j');
    assert.equal(await page.locator('#as-panel').isVisible(), true, 'Ctrl+J opens it');
    assert.ok((await page.locator('.as-chip').count()) >= 2, 'questions to start from');
    await page.locator('#as-panel textarea').fill('format please');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.as-msg.as-assistant strong');
    assert.equal(await page.locator('.as-msg.as-assistant li').count(), 2, 'a list is a list');
    assert.equal(
      await page.locator('.as-chip').count(),
      0,
      'the starting questions go once the conversation has begun',
    );
    await context.close();
  });

  it('offers to explain a failed run, and hands Argus that question', async () => {
    const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    const c = (await ctx.db.query('SELECT id FROM checks LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, error, duration_ms, org_id, agent_id) VALUES ('job-777001', 'job-777001', now(), $1, 't', 'failed', 'connection reset', 100, $2, 'a1')`,
      [c, org],
    );
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/runs/job-777001`, { waitUntil: 'load' });
    await page.waitForSelector('#as-btn');
    const explain = page.getByRole('button', { name: 'Explain with Argus' });
    assert.equal(await explain.count(), 1, 'a failed run has the button');
    await explain.click();
    await page.waitForSelector('.as-msg.as-user:has-text("Explain why this run failed")');
    assert.equal(await page.locator('#as-panel').isVisible(), true, 'the panel opened by itself');
    await page.waitForSelector(
      '.as-msg.as-assistant:has-text("You asked: Explain why this run failed")',
    );
    await context.close();
  });

  it('says why when the connection is off, and fits a phone', async () => {
    await ctx.db.query('UPDATE ai_settings SET enabled = false');
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 390, height: 780 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks`, { waitUntil: 'load' });
    await page.click('#as-btn');
    await page.locator('#as-panel textarea').fill('hello');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.as-bad');
    assert.match((await page.locator('.as-bad').textContent()) ?? '', /not switched on/);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      true,
    );
    const box = await page.locator('#as-panel').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390, 'the panel is inside the screen');
    await context.close();
  });
});
