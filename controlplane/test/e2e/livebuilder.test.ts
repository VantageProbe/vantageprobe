/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, makeApp, type TestCtx } from '../helpers';
import { playAgent, runtimeFolder, type Relay } from './relay';

// The no-code editor with a live browser beside it, in a real browser: a step is run on the real page (the same runner a deployed test uses), a target is
// counted and outlined, ambiguity is shown before it is trusted, and what is done in the live browser can be added as steps.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const SHOP = `<!doctype html><title>Shop</title><body style="font-family:system-ui;margin:20px">
<h1>Account</h1>
<p><label for="em">Email</label> <input id="em" type="email" style="width:260px;padding:6px"></p>
<p><button id="del1" type="button">Delete</button> <button id="del2" type="button">Delete</button> <button id="save" type="button" onclick="document.getElementById('msg').textContent='Saved';fetch('/saved')">Save</button></p>
<p id="msg"></p></body>`;

// set VANTAGEPROBE_SHOTS to a folder to keep pictures of the editor at its key moments
const shot = async (page: any, name: string) => {
  if (!process.env.VANTAGEPROBE_SHOTS) return;
  // what a person sees: the window at three scroll positions, not one tall stitched picture (which misplaces the sticky sidebar)
  for (const [i, y] of [0, 520, 1100].entries()) {
    await page.evaluate((to: number) => window.scrollTo(0, to), y);
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${process.env.VANTAGEPROBE_SHOTS}/${name}-${i}.png` });
  }
  await page.evaluate(() => window.scrollTo(0, 0));
};

describe('the editor with a live browser', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let shop: http.Server;
  let shopUrl = '';
  const relays: Relay[] = [];
  let saves = 0; // how many times the Save button was really pressed on the page the agent's browser has open

  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    shop = http.createServer((q, r) => {
      if (q.url === '/promo') {
        // a pop-up that shows until it is closed once: the browser remembers that in a cookie
        r.setHeader('content-type', 'text/html');
        return r.end(
          `<!doctype html><title>Promo</title><body><h1>Shop</h1>${
            (q.headers.cookie ?? '').includes('seen=1')
              ? ''
              : `<div id="promo" role="dialog" aria-label="Offer"><button onclick="document.cookie='seen=1';document.getElementById('promo').remove()">Close offer</button></div>`
          }</body>`,
        );
      }
      if (q.url === '/saved') {
        saves++;
        return r.end('ok');
      }
      r.setHeader('content-type', 'text/html');
      r.end(SHOP);
    });
    await new Promise<void>((ok) => shop.listen(0, '127.0.0.1', ok));
    shopUrl = `http://127.0.0.1:${(shop.address() as AddressInfo).port}/`;
    browser = await chromium.launch();
  });
  after(async () => {
    for (const r of relays) r.stop();
    await browser?.close();
    shop?.close();
    ctx.app.server.closeAllConnections(); // the fake agent's idle keep-alive connections would hold the server open until its own timeout
    await ctx.close();
  });

  it('runs a step on the real page, counts a target, shows ambiguity, and takes in what was recorded', async () => {
    const steps = [
      { action: 'goto', value: shopUrl },
      {
        action: 'fill',
        name: 'Email',
        targets: ['label=Not on this page', 'role=textbox[name="Email"]'],
        value: 'ana@corp.example',
      },
      { action: 'click', name: 'Delete', targets: ['role=button[name="Delete"]'] },
      { action: 'click', name: 'Save', targets: ['role=button[name="Save"]'] },
      { action: 'assertText', targets: ['css=#msg'], value: 'Saved' },
    ];
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1360, height: 900 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    relays.push(playAgent(base, runtimeFolder({ stale: true })));
    await page.goto(
      `${base}/tests/builder#recording=${Buffer.from(JSON.stringify(steps)).toString('base64url')}`,
    );
    await page.waitForSelector('.brow');
    assert.equal(await page.locator('.brow').count(), 5);
    assert.equal(
      await page.locator('.brow [data-do=run]').first().isDisabled(),
      true,
      'nothing to run on until a browser is open',
    );

    await page.fill('#lurl', shopUrl);
    await page.click('#lgo');
    await page.waitForFunction(
      () => !(document.querySelector('.brow [data-do=run]') as HTMLButtonElement).disabled,
      null,
      { timeout: 60000 },
    );
    assert.match((await page.textContent('#lstate')) ?? '', /Ready/);

    // the window's own tests step through one page; a clean browser each time is tested below
    await page.uncheck('#lfresh');
    const row = (i: number) => page.locator('.brow').nth(i);
    const text = async (l: any) => ((await l.textContent()) ?? '').replace(/\s+/g, ' ').trim();
    const frame = page.frameLocator('#lframe');
    // run one step: the label that is not there is skipped, and the step says which target found its element
    await row(1).locator('[data-do=run]').click();
    await row(1).locator('.bres .ok').waitFor({ timeout: 30000 });
    const ok = await text(row(1).locator('.bres'));
    assert.match(ok, /✓ \d+ ms · found by role=textbox\[name="Email"\] \(fallback 2\)/);

    // Run this step runs that step and no other: the rest are not touched, and nothing they would do has happened on the page
    for (const i of [0, 2, 3, 4])
      assert.equal(await row(i).locator('.bres').isHidden(), true, `step ${i + 1} was not run`);
    // the address box follows the page a moment after it loads
    await frame.locator('#raddr').waitFor();
    for (let k = 0; k < 50 && (await frame.locator('#raddr').inputValue()) !== shopUrl; k++)
      await page.waitForTimeout(200);
    assert.equal(
      await frame.locator('#raddr').inputValue(),
      shopUrl,
      'and the page is where it was',
    );
    // a target that finds two buttons is flagged before it is trusted; one that finds one is not; one that finds none says so
    await row(2).locator('[data-do=show]').click();
    await row(2).locator('.bres .warn').waitFor({ timeout: 30000 });
    assert.match(await text(row(2).locator('.bres')), /finds 2 elements, so the runner skips it/);
    await row(3).locator('[data-do=show]').click();
    await row(3).locator('.bres .ok').waitFor({ timeout: 30000 });
    assert.match(await text(row(3).locator('.bres')), /finds exactly one/);
    await shot(page, 'live-outline'); // the page in the live browser, with the target outlined
    await row(4).locator('textarea[data-f=targets]').fill('css=#nothing');
    await row(4).locator('[data-do=show]').click();
    await row(4).locator('.bres .bad').waitFor({ timeout: 30000 });
    assert.match(await text(row(4).locator('.bres')), /finds nothing on this page/);
    await row(4).locator('textarea[data-f=targets]').fill('css=#msg');

    // run from a step: the ambiguous click is refused by name and the run stops there
    await row(2).locator('[data-do=from]').click();
    await row(2).locator('.bres .bad').waitFor({ timeout: 30000 });
    assert.match(
      await text(row(2).locator('.bres')),
      /more than one element matches role=button\[name="Delete"\]/,
    );
    // fix it and run from there: every step after goes through
    // the same name, picked by its place: the count says which of how many
    await row(2).locator('textarea[data-f=targets]').fill('role=button[name="Delete"] >> nth=1');
    await row(2).locator('[data-do=show]').click();
    await row(2).locator('.bres .ok').waitFor({ timeout: 30000 });
    assert.match(
      await text(row(2).locator('.bres')),
      /finds exactly one \(number 2 of 2 with that name\)/,
    );
    await row(2).locator('textarea[data-f=targets]').fill('role=button[name="Delete"] >> nth=0');
    await row(2).locator('[data-do=from]').click();
    for (const i of [2, 3, 4]) await row(i).locator('.bres .ok').waitFor({ timeout: 30000 });
    assert.match(await text(row(4).locator('.bres')), /✓/);
    assert.equal(saves, 1, 'Save was pressed once, by the step that presses it');
    assert.match((await page.textContent('#lstate')) ?? '', /Done/);
    await shot(page, 'live-run');

    // what the runner did on the page (typing, clicking) is not something the person did: nothing is offered to add
    await page.waitForTimeout(2500);
    assert.match(
      (await page.textContent('#ladd')) ?? '',
      /^Add the 1 step recorded/,
      'only the page that was opened: running steps records nothing more',
    );

    // what is done in the live browser can be added as steps
    const canvas = frame.locator('#rcanvas');
    const cb = await canvas.boundingBox();
    await page.mouse.click(cb.x + cb.width * 0.2, cb.y + cb.height * 0.12); // somewhere on the page
    await page.waitForSelector('#ladd:not([hidden])', { timeout: 15000 });
    // what was recorded is listed first, so a step made by mistake can be taken out, or corrected, before anything is added
    const pend = page.locator('#lplist li');
    await page.waitForFunction(() => document.querySelectorAll('#lplist li').length === 1, null, {
      timeout: 15000,
    });
    assert.match(await pend.nth(0).locator('.t').innerText(), /Open the page/);
    await pend.nth(0).locator('[data-lp=drop]').click();
    assert.equal(await pend.count(), 0, 'the removed step is out of the list');
    assert.equal(await page.locator('#ladd').isHidden(), true, 'and there is nothing to add');
    await page.click('#lpundo');
    assert.equal(await pend.count(), 1, 'Undo brings it back');
    assert.match((await page.textContent('#ladd')) ?? '', /^Add the 1 step recorded/);
    await pend.nth(0).locator('[data-lp=edit]').click();
    await pend.nth(0).locator('input[data-lp=name]').fill('Open the shop');
    assert.match(
      await pend.nth(0).locator('.t').innerText(),
      /Open the shop/,
      'the list follows what is typed',
    );
    const before = await page.locator('.brow').count();
    await page.click('#ladd');
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.brow [data-f=name]')].some(
          (e) => (e as HTMLInputElement).value === 'Open the shop',
        ),
      null,
      { timeout: 10000 },
    ); // the corrected step is the one that was added
    assert.equal(
      await page.locator('#lpend').isHidden(),
      true,
      'nothing is left waiting once they are added',
    );
    // what is being typed is recorded first, then the steps arrive as rows
    await page.waitForFunction(
      (n: number) => document.querySelectorAll('.brow').length > n,
      before,
      { timeout: 10000 },
    );
    // running them again does not bring them back: the button stays away until the person does something new
    const rows = await page.locator('.brow').count();
    await row(0).locator('[data-do=from]').click();
    await page.waitForFunction(
      () => /Done|Stopped/.test(document.getElementById('lstate')?.textContent ?? ''),
      null,
      { timeout: 60000 },
    );
    await page.waitForTimeout(2500);
    assert.equal(await page.locator('#ladd').isHidden(), true, 'a second run adds nothing');
    assert.equal(await page.locator('.brow').count(), rows);

    // the live browser can be closed
    await page.click('#lclose');
    await page.waitForFunction(
      () => (document.querySelector('.brow [data-do=run]') as HTMLButtonElement).disabled,
    );
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('starts each run in a clean browser, so a pop-up that shows once shows again', async () => {
    const promo = shopUrl + 'promo';
    const steps = [
      { action: 'goto', value: promo },
      {
        action: 'click',
        name: 'Close the offer',
        targets: ['role=button[name="Close offer"]'],
        timeout: 3,
      },
      { action: 'assertHidden', targets: ['css=#promo'] },
    ];
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1360, height: 900 },
    });
    const page = await context.newPage();
    relays.push(playAgent(base, runtimeFolder()));
    await page.goto(
      `${base}/tests/builder#recording=${Buffer.from(JSON.stringify(steps)).toString('base64url')}`,
    );
    await page.waitForSelector('.brow');
    await page.fill('#lurl', promo);
    await page.click('#lgo');
    await page.waitForFunction(
      () => !(document.querySelector('.brow [data-do=run]') as HTMLButtonElement).disabled,
      null,
      { timeout: 60000 },
    );
    assert.equal(await page.isChecked('#lfresh'), true, 'a clean browser is the default');
    const row = (i: number) => page.locator('.brow').nth(i);
    const text = async (l: any) => ((await l.textContent()) ?? '').replace(/\s+/g, ' ').trim();

    // clean: the offer is there to close every time, because nothing is remembered between runs, and the steps before this one ran first
    for (let n = 0; n < 2; n++) {
      await row(1).locator('[data-do=run]').click();
      await row(1).locator('.bres .ok').waitFor({ timeout: 30000 });
      await page.waitForFunction(
        () => /Done/.test(document.getElementById('lstate')?.textContent ?? ''),
        null,
        { timeout: 30000 },
      );
      assert.equal(await row(0).locator('.bres .ok').count(), 1, 'the open step ran first');
      assert.equal(await row(2).locator('.bres').isHidden(), true, 'and the one after did not');
    }

    // not clean: the second try finds the offer already closed
    await page.uncheck('#lfresh');
    await row(1).locator('[data-do=run]').click();
    await row(1).locator('.bres .bad').waitFor({ timeout: 30000 });
    assert.match(await text(row(1).locator('.bres')), /Timeout 3000ms/);

    // Start over opens a clean browser without running anything: the offer is back
    await page.click('#lreset');
    await row(1).locator('[data-do=run]').click();
    await row(1).locator('.bres .ok').waitFor({ timeout: 30000 });
    await context.close();
  });

  it('replaces the empty first step when steps from the live browser are added, and when steps are imported', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1360, height: 900 },
    });
    const page = await context.newPage();
    relays.push(playAgent(base, runtimeFolder()));
    await page.goto(`${base}/tests/builder`);
    await page.waitForSelector('.brow');
    assert.equal(await page.locator('.brow').count(), 1, 'a new test starts with one empty step');
    await page.fill('#lurl', shopUrl);
    await page.click('#lgo');
    await page.waitForFunction(
      () => !(document.querySelector('.brow [data-do=run]') as HTMLButtonElement).disabled,
      null,
      { timeout: 60000 },
    );
    const canvas = await page.frameLocator('#lframe').locator('#rcanvas').boundingBox();
    await page.mouse.click(canvas.x + canvas.width * 0.2, canvas.y + canvas.height * 0.12);
    await page.waitForSelector('#ladd:not([hidden])', { timeout: 15000 });
    await page.click('#ladd');
    await page.waitForFunction(
      () => document.querySelector('#ladd')?.hasAttribute('hidden'),
      null,
      {
        timeout: 10000,
      },
    );
    const first = page.locator('.brow').first();
    assert.equal(await first.locator('[data-f=action]').inputValue(), 'goto');
    assert.equal(
      await first.locator('[data-f=value]').inputValue(),
      shopUrl,
      'the first step is the page that was opened',
    );
    const values = await page
      .locator('.brow [data-f=value]')
      .evaluateAll((els: any[]) => els.map((e: any) => e.value));
    assert.ok(!values.includes('/'), 'the empty Go to / is gone');
    assert.ok((await page.locator('.brow').count()) >= 1);
    await page.click('#lclose');
    await context.close();

    // the same for pasted steps
    const c2 = await browser.newContext({ extraHTTPHeaders: ADMIN });
    const p2 = await c2.newPage();
    await p2.goto(`${base}/tests/builder`);
    await p2.waitForSelector('.brow');
    await p2.locator('summary:has-text("Import recorded steps")').click();
    await p2.fill(
      '#itext',
      JSON.stringify([
        { action: 'goto', value: 'https://shop.example.com/' },
        { action: 'click', targets: ['css=#go'] },
      ]),
    );
    await p2.click('#imp');
    assert.equal(await p2.locator('.brow').count(), 2, 'the empty first step made way for them');
    assert.equal(
      await p2.locator('.brow [data-f=value]').first().inputValue(),
      'https://shop.example.com/',
    );
    // a step that was filled in is kept
    await p2.locator('.brow [data-f=name]').first().fill('Mine');
    await p2.fill('#itext', JSON.stringify([{ action: 'click', targets: ['css=#more'] }]));
    await p2.click('#imp');
    assert.equal(await p2.locator('.brow').count(), 3);
    await c2.close();
  });
});
