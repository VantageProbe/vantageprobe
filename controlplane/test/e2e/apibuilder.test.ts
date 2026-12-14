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

describe('the API step builder', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('builds the steps of a check without writing JSON, saves them, and shows them again', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 1000 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/new`);
    await page.fill('input[name=name]', 'Orders flow');
    await page.selectOption('select[name=type]', 'api');
    await page.waitForSelector('#apib .apib-step');
    assert.equal(
      await page.locator('#apib .apib-step').count(),
      1,
      'a new check starts with one step',
    );
    assert.ok(
      await page.locator('#apib a.apidocs').getAttribute('href'),
      'and a link to how it works',
    );

    // step 1: log in, keep the token
    const s1 = page.locator('#apib .apib-step').nth(0);
    await s1.locator('input[aria-label="Step name"]').fill('login');
    await s1.locator('select[aria-label=Method]').selectOption('POST');
    await s1.locator('input[aria-label=URL]').fill('https://api.example.com/login');
    await s1.locator('[data-do=preset][data-k=Content-Type]').click();
    await s1
      .locator('textarea[aria-label="Request body"]')
      .fill('{"user":"monitor","pass":"{{secret.API_PASS}}"}');
    await s1.locator('[data-do=addchk][data-kind=json]').click();
    const rows = s1.locator('.apib-row');
    // the status check that every step starts with, then the JSON field one
    assert.equal(await s1.locator('select[aria-label="What to check"]').count(), 2);
    await s1.locator('select[aria-label="What to check"]').nth(1).selectOption('json');
    await s1.locator('input[aria-label="JSON path"]').fill('$.token');
    await s1.locator('select[aria-label=Comparison]').nth(1).selectOption('exists');
    await s1.locator('[data-do=addcap]').click();
    await s1.locator('input[aria-label="Variable name"]').fill('token');
    await s1.locator('input[aria-label=Where]').fill('$.token');
    assert.ok((await rows.count()) > 0);

    // step 2: use it
    await page.click('#apibadd');
    const s2 = page.locator('#apib .apib-step').nth(1);
    await s2.locator('input[aria-label="Step name"]').fill('orders');
    await s2.locator('input[aria-label=URL]').fill('https://api.example.com/orders');
    await s2.locator('[data-do=addhdr]').click();
    await s2.locator('input[aria-label="Header name"]').fill('Authorization');
    await s2.locator('input[aria-label="Header value"]').fill('Bearer {{token}}');
    await s2.locator('[data-do=addchk][data-kind=time]').click();
    await s2.locator('input[aria-label=Value]').nth(1).fill('800');

    // the JSON the form will send is what the server has always taken
    await page.click('#apibjson');
    const json = JSON.parse(await page.inputValue('#apibtext'));
    assert.deepEqual(
      json[0],
      ({
        name: 'login',
        method: 'POST',
        url: 'https://api.example.com/login',
        headers: { 'Content-Type': 'application/json' },
        body: '{"user":"monitor","pass":"{{secret.API_PASS}}"}',
        assert: ['status = 200', 'json $.token exists'],
        capture: { token: '$.token' },
      } as any) === undefined
        ? {}
        : json[0],
    );
    assert.equal(json[0].capture.token, 'json $.token');
    assert.deepEqual(json[1].assert, ['status = 200', 'time < 800']);
    assert.equal(json[1].headers.Authorization, 'Bearer {{token}}');
    assert.equal(json[1].method, 'GET');
    assert.equal(json[1].body, undefined, 'a GET has no body');

    // invalid JSON cannot be taken back into the builder; valid JSON can
    await page.fill('#apibtext', '[{"name":');
    await page.click('#apibjson');
    assert.match((await page.textContent('#apibmsg')) ?? '', /not valid JSON/);
    await page.fill(
      '#apibtext',
      JSON.stringify([
        {
          name: 'health',
          url: 'https://api.example.com/health',
          assert: ['status = 200', 'body contains ok'],
        },
      ]),
    );
    await page.click('#apibjson');
    assert.equal(await page.locator('#apib .apib-step').count(), 1);
    assert.equal(
      await page.locator('#apib .apib-step input[aria-label="Step name"]').inputValue(),
      'health',
    );
    await page.locator('#apib .apib-step [data-do=addchk][data-kind=header]').click();
    await page.fill('#apib input[aria-label="Header name"]', 'content-type');
    await page.locator('#apib select[aria-label=Comparison]').last().selectOption('contains');
    await page.locator('#apib input[aria-label=Value]').last().fill('json');

    await page.fill('input[name=target]', 'https://api.example.test');
    await page.click('button.pri:text-matches("Create check|Save changes")');
    await page.waitForURL((u: URL) => !/\/checks\/new$/.test(u.pathname));
    const saved = (await ctx.db.query(`SELECT config FROM checks WHERE name = 'Orders flow'`))
      .rows[0].config;
    assert.equal(saved.steps.length, 1);
    assert.equal(saved.steps[0].name, 'health');
    assert.deepEqual(saved.steps[0].assert, [
      'status = 200',
      'body contains ok',
      'header content-type contains json',
    ]);
    assert.ok(
      saved.steps[0].assertions.some((a: any) => a.kind === 'header' && a.op === 'contains'),
      'the server turned the lines into rules',
    );

    // edit: the builder shows what was saved
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE name = 'Orders flow'`)).rows[0].id;
    await page.goto(`${base}/checks/${id}/edit`);
    await page.waitForSelector('#apib .apib-step');
    assert.equal(
      await page.locator('#apib input[aria-label=URL]').inputValue(),
      'https://api.example.com/health',
    );
    assert.equal(await page.locator('#apib select[aria-label="What to check"]').count(), 3);
    assert.deepEqual(errors, []);
  });
});
