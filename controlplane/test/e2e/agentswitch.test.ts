/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PAGE_SCRIPT } from '../../src/pages.runblocks';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

// Changing the agent a check is measured from is a page load, but it must not throw away where you were: the period chosen above the chart
// and the scroll position come along.
describe('switching the agent on a check page', { skip: !chromium }, () => {
  let browser: any;
  before(async () => {
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
  });

  it('keeps the range, the tab and the scroll position', async () => {
    const page = await browser.newPage({ viewport: { width: 900, height: 500 } });
    await page.route('http://vantageprobe.test/**', (route: any) =>
      route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><body style="margin:0"><div class="tabbar" data-def="performance"><a data-tab="performance">P</a><a data-tab="network">N</a></div>
<div data-panel="performance"><p style="position:fixed;top:0"><a id="b" data-keephash href="/checks/1?agent=paris">paris</a></p><div style="height:3000px"></div></div><div data-panel="network"></div>
<script>${PAGE_SCRIPT}</script></body>`,
      }),
    );
    await page.goto('http://vantageprobe.test/checks/1?agent=oslo&range=7d#network');
    await page.evaluate(() => window.scrollTo(0, 700));
    await page.click('#b');
    await page.waitForURL('**agent=paris**');
    await page.waitForLoadState('load');
    const u = new URL(page.url());
    assert.equal(u.searchParams.get('agent'), 'paris');
    assert.equal(u.searchParams.get('range'), '7d', 'the chosen period stays');
    assert.equal(u.hash, '#network', 'the tab stays');
    await page.waitForFunction(() => window.scrollY > 600);
    await page.close();
  });
});
