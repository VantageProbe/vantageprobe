/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, enc, form, makeApp, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

describe('the workflow canvas', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let id = '';
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Canvas', start: 'ticket' }),
    });
    id = /\/workflows\/([0-9a-f-]{36})\/edit/.exec(String(r.headers.location))![1];
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });
  const open = async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1360, height: 1300 }, // tall enough that the whole graph is in view for dragging
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/workflows/${id}/edit`, { waitUntil: 'load' });
    await page.waitForSelector('.wf-node');
    return { page, context, errors };
  };

  it('draws the steps and the lines between them, with no script errors', async () => {
    const { page, context, errors } = await open();
    assert.equal(await page.locator('.wf-node').count(), 4);
    assert.equal(await page.locator('path.wf-edge').count(), 3);
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('adds a step, connects it from the panel, edits it, and saves what was drawn', async () => {
    const { page, context } = await open();
    await page.getByRole('button', { name: 'Wait', exact: true }).click();
    await page.waitForSelector('.wf-node.on');
    await page.locator('.wf-panel input').first().fill('Pause a while');
    // connect "Open ticket" -> the new step, from that step's panel
    await page.locator('.wf-node[data-id="create"]').click({ position: { x: 20, y: 20 } });
    await page
      .locator('.wf-panel select[aria-label^="Connect"]')
      .first()
      .selectOption({ label: 'Pause a while' });
    assert.equal(await page.locator('path.wf-edge').count(), 4);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.wf-status')?.textContent === 'Saved');
    const g = (await ctx.db.query('SELECT graph FROM workflows WHERE id = $1', [id])).rows[0].graph;
    assert.ok(g.nodes.some((n: any) => n.name === 'Pause a while' && n.type === 'wait'));
    assert.ok(g.edges.some((e: any) => e.from === 'create'));
    await page.reload({ waitUntil: 'load' });
    await page.waitForSelector('.wf-node');
    assert.equal(await page.locator('.wf-node').count(), 5, 'what was saved is what comes back');
    await context.close();
  });

  it('connects by dragging from a handle, and refuses a connection that would loop', async () => {
    const { page, context } = await open();
    await page.evaluate(() => {
      const c = document.querySelector('.wf-canvas') as HTMLElement;
      c.scrollTop = c.scrollHeight; // the new step is at the bottom
    });
    const before = await page.locator('path.wf-edge').count();
    const from = await page
      .locator('.wf-node', { hasText: 'Pause a while' })
      .locator('.wf-port')
      .boundingBox();
    const to = await page.locator('.wf-node[data-id="create"]').boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 40, to.y + 30, { steps: 6 });
    await page.mouse.up();
    assert.equal(
      await page.locator('path.wf-edge').count(),
      before,
      'a loop back to an earlier step is not made',
    );
    assert.match((await page.locator('.wf-status').textContent()) ?? '', /earlier step/);
    await context.close();
  });

  it('runs a test with sample data and marks each step', async () => {
    const { page, context } = await open();
    await page.getByRole('button', { name: 'Test run' }).click();
    await page.waitForSelector('.wf-node.r-skipped, .wf-node.r-ok');
    assert.ok((await page.locator('.wf-res').count()) >= 3);
    await page.locator('.wf-node[data-id="create"]').click({ position: { x: 20, y: 20 } });
    assert.match(
      (await page.locator('.wf-panel .wf-detail').last().textContent()) ?? '',
      /is failing/,
    );
    await context.close();
  });

  it('fits a narrow screen without sideways scrolling of the page', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 390, height: 800 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/workflows/${id}/edit`, { waitUntil: 'load' });
    await page.waitForSelector('.wf-node');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      true,
    );
    await context.close();
  });
});
