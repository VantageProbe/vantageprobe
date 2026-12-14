/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, VIEWER, makeApp, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

// The insert panel on a check's form offers a name that does not exist yet and makes it in place.
describe('creating a variable or secret from the insert panel', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  before(async () => {
    ctx = await makeApp({ secretsKey: 'c'.repeat(64) });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('saves the value, inserts the reference into the focused field and lists the name', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/new`);
    await page.fill('input[name=target]', 'https://x.test/');
    // the panel is a pop-up: closed until the field's {{ }} button opens it
    assert.equal(await page.locator('#insert').isVisible(), false);
    const opener = page.locator('input[name=target] + .ins-open');
    await opener.click();
    const search = page.locator('#insert input[type=search]');
    await search.fill('apiKey');
    await page.click('#insert .ins-make:has-text("Create secret APIKEY")');
    await page.fill('#insert .ins-new input', 'hunter2');
    await page.click('#insert .ins-new button.pri');
    await page.waitForFunction(() =>
      (document.querySelector('input[name=target]') as HTMLInputElement).value.includes(
        '{{secret.APIKEY}}',
      ),
    );
    const row = (await ctx.db.query(`SELECT 1 FROM secrets WHERE name = 'APIKEY'`)).rowCount;
    assert.equal(row, 1);
    // inserting closes it; the button opens it again for the same field
    assert.equal(await page.locator('#insert').isVisible(), false);
    await opener.click();
    await search.fill('baseUrl');
    await page.click('#insert .ins-make:has-text("Create variable baseUrl")');
    await page.fill('#insert .ins-new input', 'https://shop.test');
    await page.click('#insert .ins-new button.pri');
    await page.waitForFunction(() =>
      (document.querySelector('input[name=target]') as HTMLInputElement).value.includes(
        '{{var.baseUrl}}',
      ),
    );
    assert.equal(
      (await ctx.db.query(`SELECT value FROM variables WHERE name = 'baseUrl' AND env_id IS NULL`))
        .rows[0].value,
      'https://shop.test',
    );
    // it is now a name like any other: no second offer to create it
    await opener.click();
    await search.fill('baseUrl');
    assert.equal(await page.locator('#insert .ins-make:has-text("variable baseUrl")').count(), 0);
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('puts a secret into a credential field from the button beside it', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
    const page = await context.newPage();
    await page.goto(`${base}/checks/new`);
    await page.selectOption('select[name=type]', 'smtp');
    const field = page.locator('input[name=cfg_password]').first();
    await field.waitFor({ state: 'visible' });
    await field.locator('xpath=following-sibling::button[contains(@class,"ins-open")]').click();
    await page.fill('#insert input[type=search]', 'apiKey');
    await page.click('#insert .ins-list button:has-text("secret.APIKEY")');
    assert.equal(await field.inputValue(), '{{secret.APIKEY}}');
    await context.close();
  });

  it('opens under the field when {{ is typed, narrows as you type, and Enter replaces what was typed', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
    const page = await context.newPage();
    await page.goto(`${base}/checks/new`);
    const target = page.locator('input[name=target]');
    await target.click();
    await target.pressSequentially('https://x.test/{{api');
    await page.locator('#insert').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#insert input[type=search]').inputValue(), 'api');
    const fieldBox = await target.boundingBox();
    const boxBox = await page.locator('#insert').boundingBox();
    assert.ok(boxBox.y >= fieldBox.y + fieldBox.height - 1, 'the pop-up sits under the field');
    await target.press('Enter');
    assert.equal(await target.inputValue(), 'https://x.test/{{secret.APIKEY}}');
    assert.equal(await page.locator('#insert').isVisible(), false);
    // Escape closes it without touching the field
    await target.pressSequentially('{{');
    await page.locator('#insert').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#insert').isVisible(), false);
    assert.equal(await target.inputValue(), 'https://x.test/{{secret.APIKEY}}{{');
    await context.close();
  });

  it('does not offer to create what the person may not create', async () => {
    const context = await browser.newContext({ extraHTTPHeaders: VIEWER });
    const page = await context.newPage();
    const r = await page.goto(`${base}/checks/new`);
    if (r && r.status() === 200 && (await page.locator('#insert').count())) {
      await page.locator('input[name=target] + .ins-open').click();
      await page.locator('#insert input[type=search]').fill('nope');
      assert.equal(await page.locator('#insert .ins-make').count(), 0);
    }
    await context.close();
  });
});
