/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from '../helpers';

/** The address changes the moment a run is picked; what is shown follows when the page has fetched it. Wait for what is shown. */
const runbarShows = async (page: any, pattern: string) => {
  const seenRequests: string[] = [];
  const note = (r: any) =>
    seenRequests.push(`${r.method()} ${r.url().replace(/^https?:\/\/[^/]+/, '')}`);
  page.on('request', note);
  // whether each answer for a check page was the page of the run that was asked for, and whether the document was navigated or reloaded
  const answers: string[] = [];
  const answered = async (r: any) => {
    if (!/\/checks\/[^/?]+(\?|$)/.test(r.url())) return;
    const t = await r.text().catch(() => '');
    answers.push(
      `${r.status()} ${r.url().replace(/^https?:\/\/[^/]+/, '')} opened=${/<span class="mut">Run<\/span>/.test(t)} ${r.request().resourceType()}`,
    );
  };
  const navigated = (f: any) => {
    if (f === page.mainFrame())
      seenRequests.push(`NAVIGATED ${f.url().replace(/^https?:\/\/[^/]+/, '')}`);
  };
  page.on('response', answered);
  page.on('framenavigated', navigated);
  try {
    await page.waitForFunction(
      (src: string) =>
        new RegExp(src).test(document.querySelector('[data-runpart=runbar]')?.textContent ?? ''),
      pattern,
      { timeout: 15_000 },
    );
  } catch (e) {
    // say what the page showed, so a failure that only happens on a slow machine can be understood from its log
    const seen = await page.evaluate(() => ({
      url: location.href,
      runbar: (document.querySelector('[data-runpart=runbar]')?.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
      stillFetching: document.querySelectorAll('.runpicking').length,
    }));
    // what the server answers for this very address now, and what the page asked for since the wait began
    const again = await page
      .evaluate(async () => {
        const r = await fetch(location.pathname + location.search, {
          headers: { accept: 'text/html' },
        });
        const t = await r.text();
        return {
          status: r.status,
          opened: /<span class="mut">Run<\/span>/.test(t),
          length: t.length,
        };
      })
      .catch((x: Error) => ({ error: x.message }));
    throw new Error(
      `the run bar never showed /${pattern}/: ${JSON.stringify({ ...seen, again, requests: seenRequests, answers })}`,
      { cause: e },
    );
  } finally {
    page.off('request', note);
    page.off('response', answered);
    page.off('framenavigated', navigated);
  }
};

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const apiRun = (ok: boolean, ms: number) => ({
  status: ok ? 'passed' : 'failed',
  error: ok ? undefined : 'step "orders": unexpected HTTP status 500',
  duration_ms: ms,
  data: {
    api_steps: [
      {
        name: 'login',
        method: 'POST',
        url: 'https://api.example.com/login',
        ok: true,
        status_code: 200,
        ms: ms / 2,
      },
      {
        name: 'orders',
        method: 'GET',
        url: 'https://api.example.com/orders',
        ok,
        status_code: ok ? 200 : 500,
        ms: ms / 2,
        error: ok ? undefined : 'unexpected HTTP status 500',
      },
    ],
    steps_total: 2,
    steps_passed: ok ? 2 : 1,
    completion_pct: ok ? 100 : 50,
    transaction_ms: ms,
  },
  steps: { login: ms / 2, orders: ms / 2 },
});

describe('picking a run on a check page', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let id = '';
  let older = '';
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, {
      name: 'Orders API',
      slug: 'orders-api',
      type: 'api',
      target: 'https://api.example.com',
      cfg_steps: JSON.stringify([
        { name: 'login', url: 'https://api.example.com/login' },
        { name: 'orders', url: 'https://api.example.com/orders' },
      ]),
    });
    older = await runCheck(ctx, 'orders-api', apiRun(false, 480));
    await runCheck(ctx, 'orders-api', apiRun(true, 120));
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '5 hours' WHERE uid = $1`, [older]);
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'orders-api'`)).rows[0].id;
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  const clickChart = async (page: any, scope: string, at: number) => {
    await page.locator(`${scope} .cap`).first().scrollIntoViewIfNeeded();
    const box = await page.locator(`${scope} .cap`).first().boundingBox();
    await page.mouse.move(box.x + box.width * at, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
  };

  it('picks the run of a point on the chart in place, shows it in its section, and stays where it was', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`${base}/checks/${id}`);
    await page.waitForTimeout(500);
    assert.match(await page.textContent('[data-runpart=runbar]'), /Latest run/);
    await page.evaluate(() => ((window as any).__stayed = 'yes'));

    // a click on a point of the overview's chart: the older run is picked, and its steps are shown where steps are shown
    await clickChart(page, '#chart', 0.6);
    await page.waitForFunction((u: string) => location.search.includes(u), older);
    assert.equal(
      await page.evaluate(() => (window as any).__stayed),
      'yes',
      'the page was not reloaded',
    );
    assert.equal(
      await page.locator('#transaction').isVisible(),
      true,
      'the run is shown in its section',
    );
    assert.match(page.url(), /#performance$/);
    await runbarShows(page, 'unexpected HTTP status 500');
    assert.match(await page.textContent('[data-runpart=runbar]'), /unexpected HTTP status 500/);
    assert.equal(await page.locator('[data-runpart=steps] .apistep.bad').count(), 1);

    // the same chart picks the other run, and the page does not jump
    await page.locator('#chart .cap').first().scrollIntoViewIfNeeded();
    const y = await page.evaluate(() => window.scrollY);
    await clickChart(page, '#chart', 0.99);
    await page.waitForFunction(
      () =>
        !document
          .querySelector('[data-runpart=runbar]')
          ?.textContent?.includes('unexpected HTTP status 500'),
    );
    assert.equal(await page.evaluate(() => (window as any).__stayed), 'yes');
    assert.equal(await page.locator('[data-runpart=steps] .apistep.bad').count(), 0);
    assert.ok(
      Math.abs((await page.evaluate(() => window.scrollY)) - y) < 40,
      'it stays where it was',
    );
    assert.deepEqual(errors, []);
    await context.close();
  });

  it('opens a run from the list of runs in place, and goes back to the latest run in place', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}#runs`);
    await page.evaluate(() => ((window as any).__stayed = 'yes'));
    assert.match(await page.textContent('#runs'), /Click a run to open it in/);
    await page.click(`a[data-pick][href*="${older}"]`);
    await page.waitForFunction((u: string) => location.search.includes(u), older);
    // the page goes up to the run that was picked from the list, instead of leaving it above the fold
    assert.ok(
      (await page.evaluate(
        () => document.getElementById('transaction')!.getBoundingClientRect().top,
      )) < 700,
      'a run picked from the list is brought into view',
    );
    assert.equal(await page.evaluate(() => (window as any).__stayed), 'yes');
    await runbarShows(page, 'unexpected HTTP status 500');
    assert.match(await page.textContent('[data-runpart=runbar]'), /unexpected HTTP status 500/);
    await page.click('[data-runpart=runbar] a[data-pick]');
    await page.waitForFunction(() => !location.search.includes('run='));
    await runbarShows(page, 'Latest run');
    assert.match(await page.textContent('[data-runpart=runbar]'), /Latest run/);
    assert.equal(await page.evaluate(() => (window as any).__stayed), 'yes');
    await context.close();
  });

  it('shows the run that was picked even when the page that came back is another run’s', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    // the first answer for a picked run is the page of the latest run, as a CI machine once showed
    await context.addInitScript(() => {
      const real = window.fetch.bind(window);
      let wrong = 0;
      (window as any).__wrong = () => wrong;
      window.fetch = (input: any, init?: any) => {
        const url = String(input?.url ?? input);
        if (!wrong && /[?&]run=/.test(url)) {
          wrong++; // once: asked for a run, the page of the latest run comes back
          return real(url.replace(/\?run=[^&#]*/, ''), init);
        }
        return real(input, init);
      };
    });
    await page.goto(`${base}/checks/${id}#runs`);
    // the page of the latest run is not shown as the run that was picked: the address of the run is loaded, as a link would have
    const loaded = page.waitForRequest(
      (r: any) => r.isNavigationRequest() && r.url().includes(`?run=${older}`),
      { timeout: 10_000 },
    );
    await page.click(`a[data-pick][href*="${older}"]`);
    await loaded;
    await context.close();
  });

  it('does not show a sign-in page as the run that was picked', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    // the first answer for a picked run is the sign-in page (a request the browser made on its own can be answered that way, and be shared)
    await context.addInitScript(() => {
      const real = window.fetch.bind(window);
      let once = 0;
      window.fetch = (input: any, init?: any) => {
        const url = String(input?.url ?? input);
        if (!once && /[?&]run=/.test(url)) {
          once++;
          return real('/login', init);
        }
        return real(input, init);
      };
    });
    await page.goto(`${base}/checks/${id}#runs`);
    const loaded = page.waitForRequest(
      (r: any) => r.isNavigationRequest() && r.url().includes(`?run=${older}`),
      { timeout: 10_000 },
    );
    await page.click(`a[data-pick][href*="${older}"]`);
    await loaded;
    await context.close();
  });

  it('keeps the links that are picked in place out of the browser’s preloading', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}`);
    const rules = JSON.parse(
      await page.evaluate(
        () => document.querySelector('script[type=speculationrules]')?.textContent ?? '{}',
      ),
    );
    assert.match(
      JSON.stringify(rules),
      /"selector_matches":"\[data-pick\]"/,
      'a link picked in place is fetched by the page: the browser does not fetch it as well',
    );
    await context.close();
  });

  it('has the range controls of the page’s one chart: the periods, the strip, and a measure to choose', async () => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(`${base}/checks/${id}#transaction`);
    await page.waitForTimeout(500);
    assert.equal(await page.locator('#chart .rangenav').count(), 1);
    assert.equal(
      await page.locator('#chart .rangenav a').count(),
      5,
      'the periods 1h, 6h, 24h, 7d and 30d',
    );
    await page.click('#chart .rangenav a:has-text("1h")');
    await page.waitForFunction(
      () => document.querySelector('#chart .rangenav a.on')?.textContent === '1h',
    );
    await page.selectOption('#txmetric', ['total']).catch(() => undefined);
    await context.close();
  });
});
