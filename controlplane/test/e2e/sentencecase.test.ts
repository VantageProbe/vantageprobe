/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

// The words the interface puts on screen (headings, buttons, labels, column heads, chips, drop-down choices) start with a capital. What a person
// named (a site, an agent, a check) and technical names that are written in lower case (p95) are left as they are.
const PAGES = [
  '/',
  '/checks',
  '/checks/new',
  '/alerts',
  '/alerts/rules/new',
  '/alerts/channels/new',
  '/dashboards',
  '/audit',
  '/endpoints',
  '/runs',
  '/mesh',
  '/slos',
  '/settings/roles',
  '/agents',
  '/boards',
  '/changes',
  '/incidents',
  '/insights',
  '/library',
  '/maintenance',
  '/map',
  '/proxies',
  '/real-users',
  '/secrets',
  '/settings',
  '/settings/ai',
  '/settings/server',
  '/sla',
  '/snapshots',
  '/status-pages',
  '/summary',
  '/tests',
  '/variables',
  '/window',
  '/workflows',
  '/endpoints/apps',
  '/endpoints/enroll',
  '/endpoints/tests',
  '/api-docs',
];
const OK = /^(p\d\d|local|hq|gRPC|nobody \(show here only\)|application\/|text\/|ntfy)/;

describe('sentence case in the interface', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    await addCheckVia(ctx, {
      name: 'Site',
      slug: 'site',
      type: 'http',
      target: 'https://example.com',
    });
    await runCheck(ctx, 'site', {});
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  it('starts every heading, button, label, column head, chip and choice with a capital', async () => {
    const page = await (
      await browser.newContext({ extraHTTPHeaders: ADMIN, viewport: { width: 1400, height: 900 } })
    ).newPage();
    const found: string[] = [];
    for (const path of PAGES) {
      await page.goto(base + path);
      const bad: string[] = await page.evaluate(() => {
        const out: string[] = [];
        const sel =
          'h1,h2,h3,button,.btn,.chip,.badge,th,label,summary,.kpi .l,.tabbar a,.seg a,option';
        document.querySelectorAll(sel).forEach((e: any) => {
          if (e.closest('.mono,code,pre')) return;
          if (e.tagName !== 'OPTION' && !e.offsetParent) return;
          const t = Array.from(e.childNodes)
            .filter((n: any) => n.nodeType === 3)
            .map((n: any) => n.textContent)
            .join('')
            .trim();
          if (/^[a-z]/.test(t) && t.length > 1) out.push(`${e.tagName}: ${t.slice(0, 50)}`);
        });
        return out;
      });
      for (const b of bad) if (!OK.test(b.replace(/^[A-Z]+: /, ''))) found.push(`${path}  ${b}`);
    }
    assert.deepEqual([...new Set(found)], [], 'these start with a lower-case letter');
    await page.close();
  });
});
