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

// A secret is named in a step and added from the editor itself: no trip to Settings, nothing to list on the check.
describe('adding a secret from the editor', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  before(async () => {
    ctx = await makeApp({ secretsKey: 'b'.repeat(64) });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('shows what a step names, saves a missing secret in place, and follows what is typed', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    const steps = [
      { action: 'goto', value: 'https://app.example.test/login' },
      {
        action: 'fill',
        name: 'Password',
        targets: ['label=Password'],
        value: '{{secret.QA_PASSWORD}}',
      },
    ];
    await page.goto(
      `${base}/tests/builder#recording=${Buffer.from(JSON.stringify(steps)).toString('base64url')}`,
    );
    await page.waitForSelector('.brow');
    const panel = page.locator('#secpanel');
    await panel.waitFor({ state: 'visible' });
    assert.match((await panel.textContent()) ?? '', /QA_PASSWORD · not defined yet/);

    // an empty value is refused in place; a value is saved without leaving the page
    await panel.locator('[data-addsec]').click();
    assert.match((await panel.textContent()) ?? '', /Type the value first/);
    await panel.locator('[data-sec=QA_PASSWORD]').fill('correct-horse-battery');
    await panel.locator('[data-addsec]').click();
    await panel.locator('.chip.ok').waitFor();
    assert.match((await panel.textContent()) ?? '', /QA_PASSWORD · defined/);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM secrets WHERE name = 'QA_PASSWORD'`))
        .rows[0].n,
      1,
    );
    assert.equal(await page.locator('.brow').count(), 2, 'the steps are still there');

    // typing another name in a step updates the panel; removing the reference hides it
    await page
      .locator('.brow')
      .nth(1)
      .locator('[data-f=value]')
      .fill('{{secret.API_TOKEN}} and {{secret.QA_PASSWORD}}');
    await page.waitForFunction(() =>
      /API_TOKEN · not defined yet/.test(document.getElementById('secpanel')!.textContent ?? ''),
    );
    await page.locator('.brow').nth(1).locator('[data-f=value]').fill('plain text');
    await page.locator('#secpanel').waitFor({ state: 'hidden' });
    assert.deepEqual(errors, []);
  });
});
