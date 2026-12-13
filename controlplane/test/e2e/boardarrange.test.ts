/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, makeApp, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

// A board is arranged on the board itself: drag to move, drag the edge to resize, or the keyboard.
describe('arranging a board in place', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let id = '';
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    const org = (await ctx.db.query(`SELECT id FROM orgs ORDER BY created_at LIMIT 1`)).rows[0].id;
    const widgets = ['One', 'Two', 'Three'].map((title) => ({
      type: 'text',
      title,
      text: title,
      w: 1,
    }));
    id = (
      await ctx.db.query(
        `INSERT INTO boards (org_id, name, widgets, created_by) VALUES ($1, 'Wall', $2, 'x') RETURNING id`,
        [org, JSON.stringify(widgets)],
      )
    ).rows[0].id;
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });
  const saved = async () =>
    (await ctx.db.query('SELECT widgets FROM boards WHERE id = $1', [id])).rows[0].widgets.map(
      (w: { title: string; w: number }) => `${w.title}:${w.w}`,
    );

  it('moves, resizes and saves; the keyboard does the same', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/boards/${id}`);
    assert.equal(await page.locator('.arrange-bar').isVisible(), false, 'no bar until Arrange');
    await page.click('[data-arrange]');
    assert.equal(await page.locator('.board.arranging').count(), 1);
    assert.equal(await page.locator('.arrange-bar').isVisible(), true);
    // drag Three onto One's left half: it goes first
    await page.dragAndDrop('.bw[data-i="2"]', '.bw[data-i="0"]', {
      targetPosition: { x: 10, y: 10 },
    });
    assert.deepEqual(await page.$$eval('.bw h3', (hs: Element[]) => hs.map((h) => h.textContent)), [
      'Three',
      'One',
      'Two',
    ]);
    // drag Three's right edge across two more columns: full width
    const edge = await page.locator('.bw[data-i="2"] .bw-size').boundingBox();
    const boardBox = await page.locator('.board').boundingBox();
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
    await page.mouse.down();
    await page.mouse.move(boardBox.x + boardBox.width - 5, edge.y + edge.height / 2, { steps: 5 });
    await page.mouse.up();
    assert.equal(await page.getAttribute('.bw[data-i="2"]', 'data-w'), '3');
    await page.click('[data-arrange-save]');
    await page.waitForSelector('.board:not(.arranging)');
    assert.equal(await page.locator('.arrange-bar').isVisible(), false);
    assert.deepEqual(await saved(), ['Three:3', 'One:1', 'Two:1']);
    // the keyboard: Two moves up one place and gets wider
    await page.click('[data-arrange]');
    await page.focus('.bw:nth-child(3)');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('+');
    await page.click('[data-arrange-save]');
    await page.waitForSelector('.board:not(.arranging)');
    assert.deepEqual(await saved(), ['Three:3', 'Two:2', 'One:1']);
    // Cancel puts the page back as saved
    await page.click('[data-arrange]');
    await page.focus('.bw:nth-child(1)');
    await page.keyboard.press('ArrowDown');
    await Promise.all([page.waitForEvent('load'), page.click('[data-arrange-cancel]')]);
    assert.deepEqual(await page.$$eval('.bw h3', (hs: Element[]) => hs.map((h) => h.textContent)), [
      'Three',
      'Two',
      'One',
    ]);
    assert.deepEqual(errors, []);
    await context.close();
  });
});
