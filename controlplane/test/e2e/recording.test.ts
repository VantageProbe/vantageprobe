/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { recorderScripts } from '../../src/recording';
import { ADMIN, makeApp, type TestCtx } from '../helpers';
import { playAgent, runtimeFolder, type Relay } from './relay';

// Recording a test from the VantageProbe page, with nothing mocked but the agent's own relay: a real Chromium shows the page, a second real Chromium
// is opened by agent/record.mjs (the same file the agent runs), and the steps come from the same page watcher the Chrome extension uses. The
// relay between record.mjs and the control plane is written out here in a few lines; the agent's Go version of it has its own test.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const SHOP = `<!doctype html><title>Shop</title><body style="font-family:system-ui">
<h1>Sign in</h1><form id="f" onsubmit="event.preventDefault();fetch('/signed?email='+encodeURIComponent(em.value)+'&country='+encodeURIComponent(c.value)+'&keep='+t.checked)">
<p><label for="em">Email</label><br><input id="em" type="email" placeholder="you@example.com" style="width:300px;padding:8px"></p>
<p><label for="pw">Password</label><br><input id="pw" type="password" style="width:300px;padding:8px"></p>
<p><label>Country <select id="c" aria-label="Country"><option>France</option><option>Japan</option></select></label></p>
<p><label><input type="checkbox" id="t"> Keep me signed in</label></p>
<button type="submit" data-testid="signin" style="padding:10px 20px">Sign in</button></form><script>console.error('the offers feed failed to load');</script></body>`;

describe('recording in the page, in a real browser', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let shop: http.Server;
  let shopUrl = '';
  const signed: string[] = [];
  const relays: Relay[] = [];

  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    shop = http.createServer((q, r) => {
      if (q.url?.startsWith('/signed')) {
        signed.push(decodeURIComponent(q.url.split('?')[1]));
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

  it('records a sign-in, drop-down and all, from the page, and hands the steps to the editor', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1500, height: 1000 },
      // DOCS_IMG=<folder> also keeps a picture of the recording for the documentation (docs/img/recorder.png), 2000 px wide
      deviceScaleFactor: process.env.DOCS_IMG ? 4 / 3 : 1,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    page.on('console', (m: any) => m.type() === 'error' && errors.push(m.text()));
    const agent = playAgent(base, runtimeFolder());
    relays.push(agent);

    await page.goto(`${base}/tests/record`);
    await page.fill('#rurl', shopUrl);
    await page.click('text=Start recording');
    await page.waitForSelector('#rec');
    await page.waitForFunction(
      () => (document.getElementById('rnote') as HTMLElement).hidden,
      null,
      { timeout: 60000 },
    );

    // where things are in the recorded browser (1280 x 720), then on the picture of it
    const ref = await (
      await browser.newContext({ viewport: { width: 1280, height: 720 } })
    ).newPage();
    await ref.goto(shopUrl);
    const box = async (sel: string) => {
      const b = await ref.locator(sel).first().boundingBox();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    };
    const cb = await page.locator('#rcanvas').boundingBox();
    const scale = cb.width / 1280;
    const click = async (sel: string) => {
      const p = await box(sel);
      await page.mouse.click(cb.x + p.x * scale, cb.y + p.y * scale);
    };

    await click('#em');
    await page.keyboard.type('ana@corp.example');
    await click('#pw');
    await page.keyboard.type('hunter2');
    await click('select');
    await page.waitForSelector('.rec-menu:not([hidden])');
    await page.click('.rec-menu li:has-text("Japan")');
    await click('#t');
    const top = (await page.locator('#rcanvas').boundingBox()).y;
    await page.click('[data-mode=check]');
    // choosing Add a check does not squeeze the address or move the page
    assert.ok(
      (await page.locator('#raddr').boundingBox()).width >= 160,
      'the address can still be read',
    );
    assert.equal(
      (await page.locator('#rcanvas').boundingBox()).y,
      top,
      'and the picture stays where it was',
    );
    assert.equal(await page.locator('[data-mode=act]').isVisible(), true);
    await page.selectOption('#rkind', 'visible');
    await click('button[data-testid=signin]');
    assert.equal(
      await page.locator('.rec-flash').isVisible(),
      true,
      'a check was added and says so',
    );
    await page.click('[data-mode=act]');
    // Hover is its own mode: it does not show the list of things to check, and the picture does not move
    const topNow = (await page.locator('#rcanvas').boundingBox()).y;
    await page.click('[data-mode=hover]');
    assert.equal(await page.locator('#rkind').isHidden(), true, 'hover has no list of checks');
    assert.equal((await page.locator('#rcanvas').boundingBox()).y, topNow);
    await page.click('[data-mode=act]');
    await click('button[data-testid=signin]');
    await page.waitForFunction(() => document.querySelectorAll('#rsteps li').length >= 7, null, {
      timeout: 15000,
    });

    const listed = await page.locator('#rsteps li').allInnerTexts();
    const text = listed.join('\n');
    assert.match(text, /Open the page/);
    assert.match(text, /Type into Email\s+ana@corp\.example/);
    assert.match(
      text,
      /\{\{secret\.PASSWORD\}\}/,
      'a password is recorded as a secret, never as typed',
    );
    assert.doesNotMatch(text, /hunter2/);
    assert.match(text, /Choose in Country\s+Japan/);
    assert.match(text, /Tick Keep me signed in/);
    assert.match(text, /Check Sign in is visible/);
    assert.match(text, /Click Sign in/);
    // and what was recorded really happened in the other browser
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(
      signed,
      ['email=ana%40corp.example&country=Japan&keep=true'].map((s) => decodeURIComponent(s)),
    );

    if (process.env.DOCS_IMG)
      await page.screenshot({ path: `${process.env.DOCS_IMG}/recorder.png` });
    await page.click('#rdone');
    await page.waitForURL(/\/tests\/builder/, { timeout: 15000 });
    await page.waitForSelector('.brow');
    assert.ok((await page.locator('.brow').count()) >= 7, 'the steps arrive in the editor');
    assert.deepEqual(errors, []);
    // the picture and the session are gone once it is finished
    const row = (
      await ctx.db.query(
        'SELECT status, frame FROM record_sessions ORDER BY created_at DESC LIMIT 1',
      )
    ).rows[0];
    assert.deepEqual([row.status, row.frame], ['ended', null]);
    await context.close();
    await ref.context().close();
    assert.ok(recorderScripts().length > 1000, 'the watcher the agent is given is the extension’s');
  });
  // The last thing typed, with the field never left, is in the steps Finish hands to the editor. (Finish used to take the steps while the recorder was still holding it.)
  it('keeps the last typed value when Finish is pressed straight after typing, with no click elsewhere', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1500, height: 1000 },
    });
    const page = await context.newPage();
    relays.push(playAgent(base, runtimeFolder()));
    await page.goto(`${base}/tests/record`);
    await page.fill('#rurl', shopUrl);
    await page.click('text=Start recording');
    await page.waitForSelector('#rec');
    await page.waitForFunction(
      () => (document.getElementById('rnote') as HTMLElement).hidden,
      null,
      { timeout: 60000 },
    );
    const ref = await (
      await browser.newContext({ viewport: { width: 1280, height: 720 } })
    ).newPage();
    await ref.goto(shopUrl);
    const b = await ref.locator('#em').boundingBox();
    const cb = await page.locator('#rcanvas').boundingBox();
    const scale = cb.width / 1280;
    await page.mouse.click(cb.x + (b.x + b.width / 2) * scale, cb.y + (b.y + b.height / 2) * scale);
    await page.keyboard.type('last@typed.example');
    // Finish at once: the field was never left, and the recorder has not yet been idle long enough to record it by itself
    const pressed = Date.now();
    await page.click('#rdone');
    await page.waitForURL(/\/tests\/builder/, { timeout: 20000 });
    await page.waitForSelector('.brow');
    // the browser said it had recorded what it held, so Finish did not sit out its waiting time
    assert.ok(Date.now() - pressed < 3500, `Finish took ${Date.now() - pressed} ms`);
    const values = await page
      .locator('.brow [data-f=value]')
      .evaluateAll((els: any[]) => els.map((e: any) => e.value));
    assert.ok(values.includes('last@typed.example'), `the editor has ${JSON.stringify(values)}`);
    await context.close();
    await ref.context().close();
  });

  it('lists what is on the page and what its console said, and turns an element into a check', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1500, height: 1000 },
    });
    const page = await context.newPage();
    relays.push(playAgent(base, runtimeFolder()));
    await page.goto(`${base}/tests/record`);
    await page.fill('#rurl', shopUrl);
    await page.click('text=Start recording');
    await page.waitForSelector('#rec');
    await page.waitForFunction(
      () => (document.getElementById('rnote') as HTMLElement).hidden,
      null,
      { timeout: 60000 },
    );
    assert.equal(await page.locator('#rinsp').isHidden(), true, 'closed until it is asked for');
    await page.click('[data-mode=inspect]');
    await page.click('[data-tab=els]');
    await page.waitForSelector('#rinspbody .el', { timeout: 15000 });
    const rows = await page.locator('#rinspbody .el').allInnerTexts();
    assert.ok(
      rows.some((r: string) => /Sign in/.test(r)),
      `the button is listed: ${JSON.stringify(rows)}`,
    );
    await page.fill('#rinspfilter', 'signin');
    assert.equal((await page.locator('#rinspbody .el').count()) >= 1, true);
    await page.hover('#rinspbody .el');
    assert.equal(
      await page.locator('#rhl').isVisible(),
      true,
      'the element is outlined on the picture',
    );
    await page.fill('#rinspfilter', '');
    // every tab is whole: none is cut off by the Refresh button beside them
    const cut = await page
      .locator('#rinsp [role=tab]')
      .evaluateAll(
        (els: Element[]) =>
          els.filter(
            (e) =>
              e.scrollWidth > e.clientWidth + 1 ||
              e.getBoundingClientRect().right >
                (e.closest('#rinsp') as Element).getBoundingClientRect().right,
          ).length,
      );
    assert.equal(cut, 0, 'no tab is clipped');
    await page.click('[data-tab=con]');
    assert.match(await page.locator('#rinspbody').innerText(), /the offers feed failed to load/);
    await page.click('[data-tab=els]');
    await page.fill('#rinspfilter', 'signin');
    await page.locator('#rinspbody .el button:has-text("Check")').first().click();
    assert.equal(
      await page.locator('.rec-flash').isVisible(),
      true,
      'a check was added and says so',
    );
    await page.waitForFunction(() => document.querySelectorAll('#rsteps li').length >= 1, null, {
      timeout: 15000,
    });
    await context.close();
  });
});
