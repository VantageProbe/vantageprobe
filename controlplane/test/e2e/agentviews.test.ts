/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}
const PUB = path.join(__dirname, '..', '..', '..', 'public');

// Two agents on one measure: drawn together, as a chart for each agent on one scale, or as one median line with a band.
describe('the chart for several agents', { skip: !chromium }, () => {
  let browser: any;
  before(async () => {
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
  });

  it('switches between together, split and spread', async () => {
    const T = Date.now() - 3600e3;
    const pts = (f: (i: number) => number | null) =>
      Array.from({ length: 12 }, (_, i) => [
        T + i * 300e3,
        f(i),
        { runs: 1, failed: f(i) === null ? 1 : 0 },
      ]);
    const spec = {
      unit: 'ms',
      bin: 300,
      label: 'Transaction time',
      series: [
        {
          id: 'paris',
          agent: 'paris',
          label: 'paris',
          color: '#2a6',
          width: 2,
          points: pts((i) => 100 + i),
        },
        {
          id: 'tokyo',
          agent: 'tokyo',
          label: 'tokyo',
          color: '#a62',
          width: 2,
          points: pts((i) => (i === 6 ? null : 900)),
        },
      ],
      marks: [{ t: T + 6 * 300e3, w: 300e3, n: 1, of: 1, a: 'tokyo' }],
      bands: [
        {
          kind: 'alert',
          from: T + 5 * 300e3,
          to: T + 8 * 300e3,
          label: 'Failing twice',
          agent: 'tokyo',
        },
      ],
    };
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    await page.route('http://vantageprobe.test/**', (route: any) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/chart.js')
        return route.fulfill({
          contentType: 'text/javascript',
          body: fs.readFileSync(path.join(PUB, 'chart.js'), 'utf8'),
        });
      if (u.pathname === '/app.css')
        return route.fulfill({
          contentType: 'text/css',
          body: fs.readFileSync(path.join(PUB, 'app.css'), 'utf8'),
        });
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><link rel="stylesheet" href="/app.css"><body><div class="ichart" data-spec='${JSON.stringify(spec)}'></div><script src="/chart.js"></script></body>`,
      });
    });
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto('http://vantageprobe.test/');
    await page.waitForSelector('.ichart-ready svg.chart');
    assert.equal(
      (await page
        .locator('.ichart-stage svg.chart path.line, .ichart-stage svg.chart polyline')
        .count()) > 0,
      true,
    );
    // the alert strip is drawn for tokyo only: one agent's alert is not painted over the other's line
    // pointing at a moment lists every agent, the failing one first
    const box = await page.locator('.ichart-stage svg.chart').boundingBox();
    await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.4);
    await page.waitForSelector('.ichart-tip .tt-row');
    const rows = await page.locator('.ichart-tip .tt-row .tt-l').allTextContents();
    assert.deepEqual(rows, ['tokyo', 'paris'], 'the worst agent first');
    assert.match(await page.locator('.ichart-tip .tt-row b').first().textContent(), /Failed/);
    await page.mouse.move(2, 2);
    await page.click('[data-view=split]');
    await page.waitForSelector('.ichart-split .split-one');
    assert.equal(await page.locator('.split-one').count(), 2, 'a chart for each agent');
    const names = await page.locator('.split-head b').allTextContents();
    assert.deepEqual(names, ['paris', 'tokyo']);
    assert.match(
      await page.locator('.split-one').nth(1).locator('.split-head').textContent(),
      /1 failed in view/,
    );
    assert.match(
      await page.locator('.split-one').nth(0).locator('.split-head').textContent(),
      /no failures in view/,
    );
    // both are on the same scale: the labels of the top tick agree
    const tops = await page
      .locator('.split-one')
      .evaluateAll((els: Element[]) =>
        els.map((e) => [...e.querySelectorAll('text.tick')].map((t) => t.textContent).join('|')),
      );
    assert.equal(tops[0].split('|')[0], tops[1].split('|')[0], 'same scale');
    // only the failing agent's chart carries the alert
    const alerts = await page
      .locator('.split-one')
      .evaluateAll((els: Element[]) => els.map((e) => e.querySelectorAll('[class*=alert]').length));
    assert.equal(alerts[0], 0, 'paris has no alert');
    assert.ok(alerts[1] > 0, 'tokyo has it');
    await page.click('[data-view=spread]');
    assert.equal(await page.locator('.split-one').count(), 0, 'split is gone');
    assert.match(
      await page.locator('.lg-btn', { hasText: 'Median of 2 agents' }).first().textContent(),
      /Median of 2 agents/,
    );
    await page.click('[data-view=together]');
    assert.equal(await page.locator('.lg-btn', { hasText: 'paris' }).count(), 1);
    assert.deepEqual(errors, []);
    await page.close();
  });

  // one page with a spec, served the same way as above
  const open = async (spec: unknown) => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    await page.route('http://vantageprobe.test/**', (route: any) => {
      const u = new URL(route.request().url());
      if (u.pathname === '/chart.js')
        return route.fulfill({
          contentType: 'text/javascript',
          body: fs.readFileSync(path.join(PUB, 'chart.js'), 'utf8'),
        });
      if (u.pathname === '/app.css')
        return route.fulfill({
          contentType: 'text/css',
          body: fs.readFileSync(path.join(PUB, 'app.css'), 'utf8'),
        });
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><link rel="stylesheet" href="/app.css"><body><div class="ichart" data-spec='${JSON.stringify(spec)}'></div><script src="/chart.js"></script></body>`,
      });
    });
    await page.goto('http://vantageprobe.test/');
    await page.waitForSelector('.ichart-ready svg.chart');
    return page;
  };
  const T0 = Date.now() - 3600e3;
  const line = (v: number) => Array.from({ length: 12 }, (_, i) => [T0 + i * 300e3, v + i]);

  it('offers no agent views for the phases of one agent: they are measures, not places', async () => {
    const page = await open({
      unit: 'ms',
      bin: 300,
      agent: 'paris',
      series: ['DNS lookup', 'Connect', 'Wait for the server'].map((l, i) => ({
        id: `p${i}`,
        agent: 'paris',
        label: l,
        color: '#2a6',
        points: line(10 + i * 50),
      })),
    });
    assert.equal(await page.locator('[data-view]').count(), 0);
    await page.close();
  });

  it("draws one agent's alert on a chart of every agent together as a strip naming it, not a hatch over everything", async () => {
    const page = await open({
      unit: 'ms',
      bin: 300,
      series: [
        { id: 'p50', label: 'p50', color: '#26a', points: line(100) },
        { id: 'p95', label: 'p95', color: '#a62', points: line(300) },
      ],
      bands: [
        { kind: 'alert', from: T0 + 4 * 300e3, to: T0 + 11 * 300e3, label: 'Slow', agent: 'tokyo' },
      ],
    });
    const full = await page.locator('rect.band-alert:not(.band-agent)').count();
    assert.equal(full, 0, 'no full-height hatch');
    assert.equal(await page.locator('rect.band-agent').count(), 1);
    assert.match(await page.locator('svg.chart').textContent(), /tokyo: alert firing/);
    await page.close();
  });
});
