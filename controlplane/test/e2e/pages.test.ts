/// <reference lib="dom" />
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { seedDemo } from '../../src/demo';
import { sha256 } from '../../src/auth';
import { ADMIN, makeApp, type TestCtx } from '../helpers';
import { SECTIONS } from '../../src/sections';

// Opens every page of the interface in a real browser, at the sizes people use, and fails on the things that make a page feel unfinished:
// a page that scrolls sideways, text drawn over other text, a script error, a missing heading, a menu that does not say where you are, or a
// detail page with no way back. The list of pages comes from the menu itself, so a page added to it is checked without touching this file.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const SIZES = [
  { name: 'desktop', width: 1360, height: 860 },
  { name: 'tablet', width: 820, height: 1100 },
  { name: 'phone', width: 390, height: 844 },
];

interface Finding {
  page: string;
  size: string;
  problem: string;
}

/** Runs in the page. Returns what is wrong with it; an empty list means the page is fine. */
function inspect(): string[] {
  const problems: string[] = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1)
    problems.push(`scrolls sideways by ${root.scrollWidth - root.clientWidth}px`);
  const headings = document.querySelectorAll('main h1').length;
  if (headings !== 1) problems.push(`has ${headings} main headings`);

  const shown = (el: Element) =>
    (el as HTMLElement).checkVisibility({ checkVisibilityCSS: true, contentVisibilityAuto: true });
  // text that sits inside something deliberately layered or scrolled (a map, a chart, a table in its own scroller) is not compared
  // a bar pinned to the edge of the screen (a form's footer of actions) covers what scrolls under it on purpose
  const pinned = (el: Element) => {
    for (let a: Element | null = el; a && a !== document.body; a = a.parentElement) {
      const p = getComputedStyle(a).position;
      if (p === 'sticky' || p === 'fixed') return true;
    }
    return false;
  };
  const layered = (el: Element) =>
    !!el.closest('[data-zoom], svg, canvas, .tscroll, [style*="overflow"], .sr, .skip');
  // what of an element can actually be seen: its box cut down by every ancestor that clips or scrolls
  // a copy block keeps room for its Copy button in its own padding, so its text is measured, not its box
  const textRects = (el: Element) => {
    if (!el.parentElement?.classList.contains('copywrap')) return el.getClientRects();
    const r = document.createRange();
    r.selectNodeContents(el);
    return r.getClientRects();
  };
  const visibleBoxes = (el: Element): DOMRect[] =>
    Array.from(textRects(el))
      .map((r) => clip(el, r))
      .filter((r): r is DOMRect => !!r); // one box per line of wrapped text
  const clip = (el: Element, from: DOMRect): DOMRect | null => {
    let { left, top, right, bottom } = from;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const style = getComputedStyle(a);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const r = a.getBoundingClientRect();
      if (style.overflowX !== 'visible') {
        left = Math.max(left, r.left);
        right = Math.min(right, r.right);
      }
      if (style.overflowY !== 'visible') {
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
      }
    }
    return right > left && bottom > top ? new DOMRect(left, top, right - left, bottom - top) : null;
  };
  const scrolls = (el: Element) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const x = getComputedStyle(a).overflowX;
      if ((x === 'auto' || x === 'scroll') && a.scrollWidth > a.clientWidth) return true;
    }
    return false;
  };
  const boxes: { el: Element; rect: DOMRect; text: string }[] = [];
  for (const el of document.querySelectorAll('main *')) {
    if (el.children.length > 0 || !shown(el) || layered(el)) continue;
    const text = (el.textContent ?? '').trim();
    if (!text) continue;
    for (const rect of visibleBoxes(el))
      if (rect.width > 4 && rect.height > 4) boxes.push({ el, rect, text });
  }
  let overlaps = 0;
  for (let i = 0; i < boxes.length && overlaps < 3; i++) {
    for (let j = i + 1; j < boxes.length && overlaps < 3; j++) {
      if (boxes[i].el === boxes[j].el) continue;
      if (pinned(boxes[i].el) !== pinned(boxes[j].el)) continue;
      const a = boxes[i].rect,
        b = boxes[j].rect;
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w <= 3 || h <= 3) continue;
      const smaller = Math.min(a.width * a.height, b.width * b.height);
      if ((w * h) / smaller < 0.3) continue;
      problems.push(
        `"${boxes[i].text.slice(0, 24)}" is drawn over "${boxes[j].text.slice(0, 24)}"`,
      );
      overlaps++;
    }
  }
  // a button or link wider than the screen cannot be reached
  for (const el of document.querySelectorAll('main a, main button, main input, main select')) {
    if (!shown(el) || scrolls(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > root.clientWidth + 1 && !el.closest('[data-zoom], pre')) {
      problems.push(
        `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 24)}" runs off the screen`,
      );
      break;
    }
  }
  return problems;
}

describe(
  'every page in a real browser',
  { skip: chromium ? false : 'Playwright is not installed' },
  () => {
    let ctx: TestCtx;
    let base = '';
    let browser: any;
    let pages: string[] = [];
    const details: string[] = [];
    const findings: Finding[] = [];

    before(async () => {
      ctx = await makeApp();
      await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-pages-'));
      await seedDemo(ctx.db, dir);
      // enough agents that the overview and the lists take their wide-fleet form
      const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
      for (let i = 0; i < 12; i++) {
        await ctx.db.query(
          `INSERT INTO agents (name, site, token_hash, org_id, last_seen) VALUES ($1,$2,$3,$4, now())`,
          [`extra-${i}`, `Extra site ${i}`, sha256(`extra-${i}`), org],
        );
      }
      browser = await chromium.launch();

      const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
      const page = await context.newPage();
      await page.goto(`${base}/`);
      pages = await page.$$eval('aside.rail nav a', (links: HTMLAnchorElement[]) =>
        links.map((a) => a.getAttribute('href') ?? ''),
      );
      // the pages of a section are tabs, not menu entries, so they are added from the table that defines them
      for (const sec of SECTIONS) for (const [h] of sec.tabs) if (!pages.includes(h)) pages.push(h);
      for (const h of ['/audit', '/api-docs']) if (!pages.includes(h)) pages.push(h);
      pages.push(
        '/checks/new',
        '/mesh?view=map',
        '/settings/roles',
        '/endpoints/enroll',
        '/alerts/rules/new',
        // the newer pages at their fullest: a split question, the provider list, a measure alert
        '/explore?measure=duration&stat=p95&by=site&range=7d',
        '/explore?measure=rum:lcp&stat=p75&by=page&range=7d',
        '/networks',
        '/alerts/measures/new?query=measure%3Dnet%3Aloss%26stat%3Dmax%26by%3Dsite',
        '/alerts/measures/new?kind=network&asn=3356',
      );
      // one detail page for each list: the first link under the list that goes a level down
      for (const list of pages.filter((p) => !p.includes('?') && p !== '/')) {
        await page.goto(base + list);
        const link = await page.$$eval(
          'main a',
          (as: HTMLAnchorElement[], from: string) => {
            const prefix = `${from}/`;
            return (
              as
                .map((a) => a.getAttribute('href') ?? '')
                .find(
                  (h) => h.startsWith(prefix) && !/\/(new|enroll|import)\b|\.csv|\.md/.test(h),
                ) ?? ''
            );
          },
          list,
        );
        if (link && !details.includes(link)) details.push(link);
      }
      // the pages of one alert and of one rule, which the lists only reach through a click
      const rule = (await ctx.db.query('SELECT id FROM alert_rules ORDER BY name LIMIT 1')).rows[0];
      if (rule) details.push(`/alerts/rules/${rule.id}`);
      const firing = (
        await ctx.db.query(
          'SELECT rule_id, check_id, agent_id FROM alert_state ORDER BY since DESC LIMIT 1',
        )
      ).rows[0];
      if (firing)
        details.push(`/alerts/state/${firing.rule_id}/${firing.check_id}/${firing.agent_id}`);
      await context.close();
    });
    after(async () => {
      await browser?.close();
      await ctx.close();
    });

    async function visit(url: string, size: (typeof SIZES)[number]) {
      const context = await browser.newContext({
        viewport: { width: size.width, height: size.height },
        extraHTTPHeaders: ADMIN,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(e.message));
      page.on('console', (m: any) => {
        if (m.type() === 'error') errors.push(m.text());
      });
      const res = await page.goto(base + url, { waitUntil: 'load' });
      await page.waitForTimeout(250);
      const problems: string[] =
        res?.status() === 200 ? await page.evaluate(inspect) : [`answers ${res?.status()}`];
      const nav = await page.evaluate(() => ({
        current:
          document.querySelector('aside.rail nav a[aria-current]')?.getAttribute('href') ?? '',
        trail: document.querySelector('.crumbs')?.textContent ?? '',
      }));
      await context.close();
      return {
        problems: [
          ...problems,
          ...errors.map((e) => `script or network error: ${e.slice(0, 100)}`),
        ],
        nav,
      };
    }

    it('notices the problems it exists to find, and leaves good pages alone', async () => {
      const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
      const check = async (body: string) => {
        await page.setContent(`<body style="margin:0"><main>${body}</main></body>`);
        return page.evaluate(inspect);
      };
      assert.deepEqual(
        await check(
          '<h1>Fine</h1><p>One line of text</p><div style="overflow-x:auto;width:100px"><div style="width:600px">wide but scrolls inside</div></div>',
        ),
        [],
      );
      assert.match(
        (
          await check('<h1>A</h1><div style="width:900px;height:10px;background:red"></div>')
        ).join(),
        /scrolls sideways/,
      );
      assert.match((await check('<h1>A</h1><h1>B</h1>')).join(), /2 main headings/);
      assert.match((await check('<p>No heading</p>')).join(), /0 main headings/);
      assert.match(
        (
          await check(
            '<h1>A</h1><div style="position:relative;height:40px"><span style="position:absolute;left:0;top:0">first words</span><span style="position:absolute;left:10px;top:4px">second words</span></div>',
          )
        ).join(),
        /drawn over/,
      );
      assert.match(
        (
          await check('<h1>A</h1><button style="margin-left:380px;width:80px">Reach me</button>')
        ).join(),
        /runs off the screen/,
      );
      // wrapped text is one element on several lines: its lines are not an overlap with its neighbours
      assert.deepEqual(
        await check(
          '<h1>A</h1><p style="width:120px"><b>name</b> <code>203.0.113.34</code> (seen address) and more words that wrap</p>',
        ),
        [],
      );
      await page.close();
    });

    describe('the transaction view', () => {
      // the browser check of the demo, its newest run made to have what the page has to explain: 140 requests the browser gave up on
      // (of which it kept 3), and one answered with an error
      const prepare = async () => {
        const check = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'shop-checkout'`))
          .rows[0].id;
        const uid = (
          await ctx.db.query(`SELECT uid FROM runs WHERE check_id = $1 ORDER BY ts DESC LIMIT 1`, [
            check,
          ])
        ).rows[0].uid;
        await ctx.db.query(`DELETE FROM run_requests WHERE run_uid = $1`, [uid]);
        for (const [seq, status] of [
          [0, 200],
          [1, 200],
          [2, 503],
        ])
          await ctx.db.query(
            `INSERT INTO run_requests (run_uid, seq, url, domain, method, status, resource_type, start_ms, total_ms, bytes, org_id, ts)
             VALUES ($1, $2, $3, 'shop.example.com', 'GET', $4, 'fetch', $5, 120, 900, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
            [uid, seq, `https://shop.example.com/api/${seq}`, status, 100 * seq],
          );
        await ctx.db.query(
          `UPDATE runs SET request_count = 3, failed_requests = 140, http_errors = 1,
             extra = jsonb_set(coalesce(extra, '{}'::jsonb), '{network}', $2::jsonb) WHERE uid = $1`,
          [
            uid,
            JSON.stringify({
              requests: 3,
              failed: [1, 2, 3].map((i) => ({
                url: `https://tracker${i}.example.net/pixel`,
                failure: 'net::ERR_BLOCKED_BY_CLIENT',
              })),
              httpErrors: [{ url: 'https://shop.example.com/api/2', status: 503 }],
            }),
          ],
        );
        return check as string;
      };

      it('says what failed, separates answers that were errors from requests with no answer, and says why those have no row', async () => {
        const check = await prepare();
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        await page.goto(`${base}/checks/${check}#transaction`);
        await page.waitForSelector('.txview .txchip');
        const chips: string[] = await page.$$eval('.txview .txchip', (els: Element[]) =>
          els.map((e) => e.textContent ?? ''),
        );
        assert.ok(chips.includes('1 error answer'), chips.join(' | '));
        assert.ok(chips.includes('140 failed to load'), chips.join(' | '));
        // the first one filters the waterfall to exactly the rows it counts
        await page.click('.txchip:has-text("error answer")');
        assert.equal(
          await page.locator('.iwf-row.iwf-data').count(),
          1,
          'the filter shows the one row the chip counted',
        );
        // the second opens the list of what failed to load, which says it is a list of 3 of 140
        await page.click('.txchip:has-text("failed to load")');
        assert.equal(
          await page.locator('[data-sec="failed"]').evaluate((e: HTMLDetailsElement) => e.open),
          true,
        );
        assert.match(
          (await page.locator('[data-sec="failed"] > summary').textContent()) ?? '',
          /Requests that failed to load\s*140/,
        );
        const card = await page.locator('[data-sec="failed"] > .card').textContent();
        assert.match(card ?? '', /nothing to time/);
        assert.match(card ?? '', /The first 3 are listed; 140 failed in all\./);
        assert.equal(await page.locator('[data-sec="failed"] tbody tr').count(), 3);
        await context.close();
      });

      it('folds each section away and remembers it, and filters and orders the lists', async () => {
        const check = await prepare();
        const uid = (
          await ctx.db.query(`SELECT uid FROM runs WHERE check_id = $1 ORDER BY ts DESC LIMIT 1`, [
            check,
          ])
        ).rows[0].uid;
        await ctx.db.query(
          `UPDATE runs SET extra = jsonb_set(extra, '{network,failed}', $2::jsonb) WHERE uid = $1`,
          [
            uid,
            JSON.stringify(
              Array.from({ length: 12 }, (_, i) => ({
                url: `https://tracker${i + 1}.example.net/pixel`,
                failure: i % 2 ? 'net::ERR_BLOCKED_BY_CLIENT' : 'net::ERR_ABORTED',
              })),
            ),
          ],
        );
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        await page.goto(`${base}/checks/${check}#transaction`);
        await page.waitForSelector('[data-sec="failed"]');
        const open = () =>
          page.locator('[data-sec="failed"]').evaluate((e: HTMLDetailsElement) => e.open);
        assert.equal(await open(), false, 'a long list starts out of the way');
        await page.click('[data-sec="failed"] > summary');
        assert.equal(await open(), true);
        // filter on any column
        const rows = () => page.locator('[data-sec="failed"] tbody tr');
        assert.equal(await rows().count(), 12);
        await page.fill('[data-sec="failed"] .txdt-bar input', 'tracker7.');
        assert.equal(await rows().count(), 1);
        assert.match(
          (await page.textContent('[data-sec="failed"] .txdt-bar .mut')) ?? '',
          /1 of 12 rows/,
        );
        await page.fill('[data-sec="failed"] .txdt-bar input', 'ERR_ABORTED');
        assert.equal(await rows().count(), 6, 'the reason is searched too');
        await page.fill('[data-sec="failed"] .txdt-bar input', 'nothing like this');
        assert.match((await rows().first().textContent()) ?? '', /Nothing matches/);
        await page.fill('[data-sec="failed"] .txdt-bar input', '');
        // order by a heading, and back the other way
        const first = async () => (await rows().first().locator('td').first().textContent()) ?? '';
        await page.click('[data-sec="failed"] .txdt-sort:has-text("Request")');
        assert.match(await first(), /tracker1\./);
        await page.click('[data-sec="failed"] .txdt-sort:has-text("Request")');
        assert.match(
          await first(),
          /tracker9\./,
          'descending: tracker9 sorts after tracker12 as text',
        );
        // it stays open on reload, and a closed one stays closed
        await page.reload();
        await page.waitForSelector('[data-sec="failed"]');
        assert.equal(await open(), true);
        await page.click('[data-sec="failed"] > summary');
        await page.reload();
        await page.waitForSelector('[data-sec="failed"]');
        assert.equal(await open(), false);
        await context.close();
      });

      it('keeps the overview of a few hundred simultaneous requests inside its own strip, clear of the table', async () => {
        const check = await prepare();
        const uid = (
          await ctx.db.query(`SELECT uid FROM runs WHERE check_id = $1 ORDER BY ts DESC LIMIT 1`, [
            check,
          ])
        ).rows[0].uid;
        // every one starts at the same moment, so every one needs a track of its own
        await ctx.db.query(
          `INSERT INTO run_requests (run_uid, seq, url, domain, method, status, resource_type, start_ms, total_ms, bytes, org_id, ts)
           SELECT $1, 10 + g, 'https://cdn.example.com/b/' || g, 'cdn.example.com', 'GET', 200, 'script', 10, 800, 500, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1) FROM generate_series(1, 400) g`,
          [uid],
        );
        await ctx.db.query(`UPDATE runs SET request_count = 403 WHERE uid = $1`, [uid]);
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        await page.goto(`${base}/checks/${check}#transaction`);
        await page.waitForSelector('.txlane-map .txreq');
        const strip = (await page.locator('.txlane-map .txa').boundingBox())!;
        assert.ok(strip.height <= 80, `the strip is a fixed few dozen pixels: ${strip.height}`);
        const bars: { y: number; h: number }[] = await page
          .locator('.txlane-map .txreq')
          .evaluateAll((els: HTMLElement[]) =>
            els.map((e) => {
              const r = e.getBoundingClientRect();
              return { y: r.y, h: r.height };
            }),
          );
        assert.ok(bars.length >= 400);
        const lowest = Math.max(...bars.map((b) => b.y + b.h));
        assert.ok(
          lowest <= strip.y + strip.height + 1,
          `no bar below the strip: ${lowest} > ${strip.y + strip.height}`,
        );
        // and the table starts below it
        const table = (await page.locator('.iwf-row').first().boundingBox())!;
        assert.ok(table.y >= strip.y + strip.height, 'the table is below the overview');
        await context.close();
      });

      it('keeps the video, trace and screenshots under the view, following the run that is open, and puts the run in the address', async () => {
        const check = await prepare();
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        await page.goto(`${base}/checks/${check}#transaction`);
        await page.waitForSelector('.txview .txchip');
        const box = page.locator('#run-details');
        const first = await box.getAttribute('data-uid');
        assert.ok(first, 'the details belong to a run');
        // no separate evidence tab to go and find it in
        assert.equal(await page.locator('[data-tab="evidence"]').count(), 0);
        // moving to an older run swaps the details and says which run in the address
        await page.click('.txview button:has-text("Older")');
        await page.waitForFunction(
          (was: string) => document.querySelector('#run-details')?.getAttribute('data-uid') !== was,
          first,
        );
        const now = await box.getAttribute('data-uid');
        assert.notEqual(now, first);
        assert.match(page.url(), new RegExp(`[?&]run=${now}(&|#|$)`));
        // the address is a link to that run: it opens on it
        const again = await context.newPage();
        await again.goto(page.url());
        await again.waitForSelector('.txview .txchip');
        assert.equal(await again.locator('#run-details').getAttribute('data-uid'), now);
        assert.equal(await again.locator('.txview').getAttribute('data-uid'), now);
        await context.close();
      });

      it('lists a large request table in pages, with more one click away', async () => {
        const check = await prepare();
        const uid = (
          await ctx.db.query(`SELECT uid FROM runs WHERE check_id = $1 ORDER BY ts DESC LIMIT 1`, [
            check,
          ])
        ).rows[0].uid;
        await ctx.db.query(
          `INSERT INTO run_requests (run_uid, seq, url, domain, method, status, resource_type, start_ms, total_ms, bytes, org_id, ts)
           SELECT $1, 10 + g, 'https://cdn.example.com/a/' || g, 'cdn.example.com', 'GET', 200, 'script', g, 20, 500, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1) FROM generate_series(1, 447) g`,
          [uid],
        );
        await ctx.db.query(`UPDATE runs SET request_count = 450 WHERE uid = $1`, [uid]);
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        await page.goto(`${base}/checks/${check}#transaction`);
        await page.waitForSelector('.iwf-row.iwf-data');
        assert.equal(await page.locator('.iwf-row.iwf-data').count(), 200, 'the first page only');
        assert.match(
          (await page.locator('.iwf-more').textContent()) ?? '',
          /Show 200 more.*Show all 450.*250 more not shown yet/s,
        );
        await page.click('.iwf-more button:has-text("Show 200 more")');
        assert.equal(await page.locator('.iwf-row.iwf-data').count(), 400);
        await page.click('.iwf-more button:has-text("Show 50 more")');
        assert.equal(await page.locator('.iwf-row.iwf-data').count(), 450);
        assert.equal(await page.locator('.iwf-more').count(), 0, 'nothing left to list');
        // changing the filter starts the listing again
        await page.click('.txchip:has-text("error answer")');
        assert.equal(await page.locator('.iwf-row.iwf-data').count(), 1);
        await context.close();
      });

      it('picks several measures for one chart and asks for all of them', async () => {
        const check = await prepare();
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        await page.goto(`${base}/checks/${check}#transaction`);
        await page.waitForSelector('.msel');
        await page.click('.msel summary');
        const boxes = page.locator('.msel input[type=checkbox]');
        assert.ok((await boxes.count()) >= 3, 'the measures are listed with a box each');
        // the limit is stated up front, with a running count
        assert.match(
          (await page.textContent('.mselcount')) ?? '',
          /1 of 10 selected\. A chart shows up to 10 measures at a time/,
        );
        const [req] = await Promise.all([
          page.waitForRequest(
            (r: any) =>
              r.url().includes('/series') &&
              new URL(r.url()).searchParams.getAll('metric').length >= 2,
          ),
          // measures in another unit would switch the chart instead of joining it, so the second one is in the unit of the first
          page.evaluate(() => {
            const all = [
              ...document.querySelectorAll<HTMLInputElement>('.msel input[type=checkbox]'),
            ];
            const unitOf = (b: HTMLInputElement) =>
              document
                .querySelector(`select option[value="${CSS.escape(b.value)}"]`)
                ?.getAttribute('data-unit') || 'ms';
            const on = all.find((b) => b.checked)!;
            const other = all.find((b) => !b.checked && unitOf(b) === unitOf(on))!;
            other.click();
          }),
        ]);
        assert.ok(new URL(req.url()).searchParams.getAll('metric').length >= 2);
        assert.match((await page.textContent('.mselcount')) ?? '', /^2 of 10 selected/);
        await context.close();
      });
    });

    describe('failures in the response-time charts', () => {
      // each failure is one marker, so one failure reads as one and two as two; failures too close to tell apart are one marker that says how many
      const markers = (page: any, sel: string) =>
        page.evaluate(
          (q: string) =>
            [...document.querySelectorAll(`${q} g.fmark`)].map((g) => ({
              n: Number(g.getAttribute('data-n')),
              badge: g.querySelector('.fcount')?.textContent ?? null,
              wide: [...g.querySelectorAll('rect')].some(
                (r) => Number(r.getAttribute('width')) > 15,
              ),
            })),
          sel,
        );
      const bands = (page: any, sel: string) =>
        page.evaluate(
          (q: string) =>
            [...document.querySelectorAll(`${q} rect`)].filter(
              (r) =>
                r.getAttribute('fill') === 'var(--bad)' &&
                !r.closest('g.fmark') &&
                Number(r.getAttribute('width')) > 8 &&
                Number(r.getAttribute('height')) > 20,
            ).length,
          sel,
        );

      it('draws one marker for one failure, two for two, and one with a count where they are too close to tell apart', async () => {
        const form = { 'content-type': 'application/x-www-form-urlencoded' };
        const org = (await ctx.db.query(`SELECT id FROM orgs LIMIT 1`)).rows[0].id;
        const agent = (
          await ctx.db.query(`SELECT id, name, site FROM agents WHERE NOT system LIMIT 1`)
        ).rows[0];
        const make = async (slug: string, failedAt: number[]) => {
          await ctx.app.inject({
            method: 'POST',
            url: '/checks',
            headers: { ...ADMIN, ...form },
            payload: new URLSearchParams({
              name: slug,
              slug,
              type: 'http',
              target: 'https://example.com',
              interval_seconds: '300',
              timeout_seconds: '10',
              enabled: 'on',
              all_agents: 'on',
            }).toString(),
          });
          const check = (await ctx.db.query(`SELECT id FROM checks WHERE slug = $1`, [slug]))
            .rows[0];
          for (let i = 0; i < 16; i++)
            await ctx.db.query(
              `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms)
               VALUES ($1, $1, now() - make_interval(secs => $2), $3, $4, $5, $6, $7, $8, $9, $10)`,
              [
                `${slug}-${i}`,
                (16 - i) * 1200,
                check.id,
                org,
                agent.id,
                agent.name,
                agent.site,
                slug,
                failedAt.includes(i) ? 'failed' : 'passed',
                200 + (i % 3) * 20,
              ],
            );
          return check.id as string;
        };
        const one = await make('mark-one', [8]);
        const two = await make('mark-two', [6, 12]); // 2 hours apart: far enough to be two
        const crowd = await make('mark-crowd', [8, 9, 10]); // 20 minutes apart is two markers in a day, so these sit closer below
        await ctx.db.query(
          `UPDATE runs SET ts = now() - interval '5 hours' - make_interval(secs => (uid = 'mark-crowd-9')::int * 20 + (uid = 'mark-crowd-10')::int * 40) WHERE check_id = $1 AND uid IN ('mark-crowd-8','mark-crowd-9','mark-crowd-10')`,
          [crowd],
        );
        const context = await browser.newContext({
          extraHTTPHeaders: ADMIN,
          viewport: { width: 1360, height: 900 },
        });
        const page = await context.newPage();
        for (const [check, count] of [
          [one, 1],
          [two, 2],
        ] as const) {
          await page.goto(`${base}/checks/${check}`);
          await page.waitForSelector('.rangenav svg polyline');
          for (const sel of ['.rangenav svg', '#txchart svg']) {
            const m = await markers(page, sel);
            assert.equal(
              m.length,
              count,
              `${count} failure(s) are ${count} marker(s) in ${sel}: ${JSON.stringify(m)}`,
            );
            assert.ok(
              m.every((x: any) => x.n === 1 && x.badge === null && !x.wide),
              `${sel}: each stands for one run, with no count and no band`,
            );
            assert.equal(await bands(page, sel), 0, `${sel}: no band stretches across the gap`);
          }
        }
        // the Transaction tab's chart draws the failures the same way
        await page.goto(`${base}/checks/${two}#transaction`);
        await page.waitForSelector('#txchart svg polyline');
        assert.equal(
          (await markers(page, '#txchart svg')).length,
          2,
          'two failures, two markers, in the Transaction tab too',
        );
        // three failures a few seconds apart: one marker, saying three
        await page.goto(`${base}/checks/${crowd}`);
        await page.waitForSelector('#txchart svg polyline');
        const chart = await markers(page, '#txchart svg');
        assert.equal(chart.length, 1, JSON.stringify(chart));
        assert.equal(chart[0].n, 3);
        assert.equal(chart[0].badge, '3', 'the marker says how many');
        const strip = await markers(page, '.rangenav svg');
        assert.equal(
          strip.reduce((n: number, x: any) => n + x.n, 0),
          3,
          'the strip counts the same three',
        );
        await context.close();
      });
    });

    describe('the browser test picker', () => {
      it('lists every test of the repository even when one is already chosen, and fills the box', async () => {
        for (const p of ['checkout.spec.ts', 'login.spec.ts'])
          await ctx.app.inject({
            method: 'POST',
            url: '/tests/save',
            headers: { ...ADMIN, 'content-type': 'application/x-www-form-urlencoded' },
            payload: `path=${p}&content=${encodeURIComponent('// test')}&do=save`,
          });
        const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
        const page = await context.newPage();
        await page.goto(`${base}/checks/new`);
        await page.selectOption('select[name=type]', 'browser');
        const pick = page.locator('select.spec-pick');
        await pick.waitFor();
        const options: string[] = await pick
          .locator('option')
          .evaluateAll((o: HTMLOptionElement[]) => o.map((x) => x.value));
        assert.ok(
          options.includes('checkout.spec.ts') && options.includes('login.spec.ts'),
          options.join(),
        );
        assert.ok(options.includes(''), 'a way to name another file');
        // choosing one writes it into the box that is saved
        await pick.selectOption('login.spec.ts');
        assert.equal(await page.inputValue('#cfg_spec'), 'login.spec.ts');
        assert.equal(
          await page.locator('#cfg_spec').isVisible(),
          false,
          'the box is out of the way',
        );
        // another file shows the box, and takes what is typed
        await pick.selectOption('');
        assert.equal(await page.locator('#cfg_spec').isVisible(), true);
        await page.fill('#cfg_spec', 'other/thing.spec.ts');
        assert.equal(await page.inputValue('#cfg_spec'), 'other/thing.spec.ts');
        // the settings that apply are read for the chosen test and follow the timeout
        await pick.selectOption('checkout.spec.ts');
        await page.locator('details#pwsettings > summary').click(); // the limits sit in the browser settings row
        await page.waitForSelector('#specsettings-live .limits');
        assert.match((await page.textContent('#specsettings-live')) ?? '', /The test’s time limit/);
        await page.locator('details#more > summary').click(); // the timeout is in the folded settings
        await page.fill('input[name=timeout_seconds]', '10');
        await page.waitForSelector('#specsettings-live p.note-warn:has-text("keeps nothing")');
        assert.match(
          (await page.textContent('#specsettings-live p.note-warn:has-text("keeps nothing")')) ??
            '',
          /not above the test’s \(30 s\)/,
        );
        // a check that already names a test still gets the whole list
        await pick.selectOption('checkout.spec.ts');
        assert.equal(await pick.locator('option').count(), options.length);
        await context.close();
      });
    });

    describe('folds sections away', () => {
      // a check with several sections: the network path check of the demo has four
      const pageWithSections = async () => {
        const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
        const page = await context.newPage();
        const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'path-shop'`)).rows[0]
          .id;
        const url = `/checks/${id}`;
        await page.goto(base + url);
        assert.ok(
          (await page.locator('main h2.foldable').count()) >= 3,
          'the check page has sections',
        );
        return { page, context, url };
      };
      const coveredBy = (page: any, index: number) =>
        page.evaluate((i: number) => {
          const shown = [...document.querySelectorAll<HTMLElement>('main h2.foldable')].filter(
            (x) => x.checkVisibility({ checkVisibilityCSS: true }),
          );
          const h = shown[i];
          const next = h.nextElementSibling as HTMLElement | null;
          return next ? next.checkVisibility({ checkVisibilityCSS: true }) : null;
        }, index);

      it('hides a section when its arrow is chosen, and remembers it for that kind of page', async () => {
        const { page, context, url } = await pageWithSections();
        assert.equal(await coveredBy(page, 0), true, 'open to begin with');
        await page.locator('main h2.foldable .fold-btn').first().click();
        assert.equal(
          await page.getAttribute('main h2.foldable .fold-btn', 'aria-expanded'),
          'false',
        );
        assert.equal(await coveredBy(page, 0), false, 'its content is hidden');
        assert.equal(await coveredBy(page, 1), true, 'the next section is not');
        await page.goto(base + url);
        assert.equal(await coveredBy(page, 0), false, 'still folded after a reload');
        await context.close();
      });

      it('folds and opens every section at once', async () => {
        const { page, context } = await pageWithSections();
        await page.click('.foldbar [data-all="0"]');
        const count = await page.locator('main h2.foldable:visible').count();
        for (let i = 0; i < count; i++)
          assert.equal(await coveredBy(page, i), false, `section ${i}`);
        await page.click('.foldbar [data-all="1"]');
        for (let i = 0; i < count; i++)
          assert.equal(await coveredBy(page, i), true, `section ${i} reopened`);
        await context.close();
      });

      it('works from the keyboard', async () => {
        const { page, context } = await pageWithSections();
        await page.locator('main h2.foldable .fold-btn').first().focus();
        await page.keyboard.press('Enter');
        assert.equal(await coveredBy(page, 0), false);
        await page.keyboard.press('Space');
        assert.equal(await coveredBy(page, 0), true);
        await context.close();
      });
    });

    describe('keeps itself up to date', () => {
      let n = 0;
      // a new result for the first check on the list, as an agent would report it
      const newResult = (checkId: string) =>
        ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, status, org_id, duration_ms)
           SELECT 'pulse-' || $2, 'pulse-' || $2, now(), check_id, agent_uuid, agent_id, agent_site, test_id, status, org_id, duration_ms
           FROM runs WHERE check_id = $1 LIMIT 1`,
          [checkId, String(++n)],
        );
      const open = async (url: string) => {
        const context = await browser.newContext({ extraHTTPHeaders: ADMIN });
        // ask every 300 ms and treat 200 ms of stillness as idle, so the test does not wait for the real intervals
        await context.addInitScript(() => {
          (window as any).PULSE_EVERY = 300;
          (window as any).PULSE_IDLE = 200;
        });
        const page = await context.newPage();
        await page.goto(base + url);
        await page.evaluate(() => {
          (window as any).__still_here = true;
        });
        await page.waitForTimeout(800); // the first answer is the one later answers are compared with
        return { page, context };
      };
      const checkUrl = () => details.find((d) => /^\/checks\/[0-9a-f-]{36}$/.test(d)) ?? '';
      const stillHere = (page: any) => page.evaluate(() => (window as any).__still_here === true);

      it('takes a new result in without reloading the page', async () => {
        const url = checkUrl();
        assert.ok(url, 'a check page to watch');
        const { page, context } = await open(url);
        const before = await page.locator('main').innerHTML();
        await newResult(url.split('/')[2]);
        await page.waitForFunction(
          (h: string) => document.querySelector('main')?.innerHTML !== h,
          before,
          { timeout: 8000 },
        );
        assert.equal(await stillHere(page), true, 'the same page, updated where it is');
        assert.equal(await page.locator('.live-pill span').textContent(), 'Live');
        await context.close();
      });

      it('does not say anything is waiting while a field holds typing, and does not touch it', async () => {
        const url = checkUrl();
        const { page, context } = await open('/checks');
        await page.fill('main input[name="q"]', 'half typed');
        await newResult(url.split('/')[2]);
        await page.waitForTimeout(1500);
        assert.equal(await stillHere(page), true, 'the page was not reloaded under the typing');
        assert.equal(await page.inputValue('main input[name="q"]'), 'half typed');
        assert.equal(
          await page.locator('.live-pill.stale').count(),
          0,
          'nothing is being held back',
        );
        await context.close();
      });

      it('can be paused from the top bar, and says so', async () => {
        const url = checkUrl();
        const { page, context } = await open(url);
        await page.click('.live-pill');
        assert.equal(await page.getAttribute('.live-pill', 'aria-pressed'), 'false');
        assert.equal(await page.locator('.live-pill span').textContent(), 'Paused');
        await newResult(url.split('/')[2]);
        await page.waitForTimeout(1500);
        assert.equal(await stillHere(page), true, 'a paused page is not refreshed');
        await context.close();
      });

      it('does not touch a page where something is being filled in', async () => {
        const { page, context } = await open('/checks/new');
        assert.equal(await page.locator('.live-pill').count(), 0, 'no refresh on a form');
        await context.close();
      });
    });

    it('finds the pages from the menu', () => {
      assert.ok(pages.length >= 20, `only ${pages.length} pages in the menu`);
      assert.ok(
        details.length >= 4,
        `only ${details.length} detail pages found: ${details.join(', ')}`,
      );
    });

    for (const size of SIZES) {
      it(`has no layout problems at ${size.name} width (${size.width}px)`, async () => {
        for (const url of [...pages, ...details]) {
          const { problems } = await visit(url, size);
          for (const problem of problems) findings.push({ page: url, size: size.name, problem });
        }
        const mine = findings.filter((f) => f.size === size.name);
        assert.deepEqual(mine, [], `\n${mine.map((f) => `${f.page}: ${f.problem}`).join('\n')}`);
      });
    }

    it('says where you are on every page: the menu marks the section, a detail page has a trail back', async () => {
      const wrong: string[] = [];
      for (const url of [...pages.filter((p) => p !== '/'), ...details]) {
        const { nav } = await visit(url, SIZES[0]);
        if (!nav.current) wrong.push(`${url}: no item in the menu is marked`);
        const depth = url.split('?')[0].split('/').filter(Boolean).length;
        // a tab of a section has its way back in the tab bar
        const isTab = SECTIONS.some((sec) => sec.tabs.some(([h]) => h === url));
        if (depth > 1 && !nav.trail && !isTab) wrong.push(`${url}: no way back`);
      }
      assert.deepEqual(wrong, []);
    });
  },
);
