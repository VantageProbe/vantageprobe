/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from '../helpers';

// Visual regression for VantageProbe's own pages: a set of pages, in light and dark and at desktop and phone sizes, is drawn in a real browser and
// compared with pictures kept in the repository. A change to the style sheet or a page's markup that moves, recolours or hides something
// fails here with a picture of what changed, before a person notices it.
//
// Pictures differ between browser versions (text is drawn a little differently), so they are kept per Chromium major version, in
// test/visual/chromium-<major>/. A browser with no pictures of its own writes them to test-results/visual/ and the comparison is skipped, saying
// so. To accept a change, or to add pictures for another browser, run with UPDATE_VISUAL=1 and commit the files it writes.
//
// What changes on its own from run to run (times, countdowns, charts drawn from the clock) is covered with a flat box before the picture is
// taken, so it is the layout around them that is compared.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

const ROOT = path.resolve(__dirname, '../../../test');
const OUT = path.resolve(__dirname, '../../../test-results/visual');
const UPDATE = process.env.UPDATE_VISUAL === '1';
// what changes by itself between two runs of the same page
const VOLATILE = [
  'time',
  '[data-ago]',
  '[data-countdown]',
  '[data-next]',
  '.countdown',
  '.ago',
  '.rel-time',
  'canvas',
  '.shell-version',
  '[data-volatile]',
];
// a pixel counts as different when a colour channel moves by more than this; the same browser draws the same page the same way to the
// pixel (the test below makes sure), so this only keeps a change of a shade or two in a gradient from counting
const CHANNEL = 24;
// and a picture as different when more than this many of its pixels did: a corner radius that changes is about eight
const allowed = (total: number) => Math.max(4, Math.round(total * 0.000002));

interface Shot {
  name: string;
  url: string;
  phone?: boolean;
  signedOut?: boolean;
}

describe('visual regression of VantageProbe’s own pages', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let dir = '';
  let haveBaselines = false;
  const shots: Shot[] = [];

  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    // the same few checks every time, with no runs, so every number on the pages is the same from run to run
    const at = await addCheckVia(ctx, {
      name: 'Shop home page',
      target: 'https://shop.example.com',
      tags: 'shop',
    });
    await addCheckVia(ctx, {
      name: 'Payments API',
      target: 'https://pay.example.com/health',
      tags: 'payments',
    });
    await addCheckVia(ctx, { name: 'Intranet', type: 'tcp', target: 'intranet.example.com:443' });
    const shop = await addCheckVia(ctx, {
      name: 'Shop checkout',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'checkout.spec.ts',
    });
    const check = at.replace(/\/edit$/, '').replace(/\?.*$/, '');
    const browserCheck = shop.replace(/\/edit$/, '').replace(/\?.*$/, '');
    fs.rmSync(OUT, { recursive: true, force: true }); // what an earlier run left is not this run's result
    browser = await chromium.launch();
    const major = String(browser.version()).split('.')[0];
    dir = path.join(ROOT, 'visual', `chromium-${major}`);
    haveBaselines = fs.existsSync(dir) && !UPDATE;
    shots.push(
      { name: 'login', url: '/login', signedOut: true },
      { name: 'checks', url: '/checks' },
      { name: 'check-new', url: '/checks/new' },
      { name: 'check-edit', url: `${check}/edit` },
      { name: 'check-page', url: check },
      { name: 'check-settings', url: `${check}#settings` },
      { name: 'browser-check-page', url: browserCheck },
      { name: 'browser-check-settings', url: `${browserCheck}#settings` },
      { name: 'alert-rule-new', url: '/alerts/rules/new' },
      { name: 'alert-channel-new', url: '/alerts/channels/new' },
      { name: 'browser-defaults', url: '/tests/defaults' },
      { name: 'secrets', url: '/secrets' },
      { name: 'role-new', url: '/settings/roles/new' },
      { name: 'test-editor', url: '/tests/builder' },
      { name: 'checks', url: '/checks', phone: true },
      { name: 'check-new', url: '/checks/new', phone: true },
      { name: 'login', url: '/login', phone: true, signedOut: true },
    );
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  /** Draws one page as a PNG, with what changes by itself covered. */
  async function draw(s: Shot, theme: 'light' | 'dark'): Promise<Buffer> {
    const context = await browser.newContext({
      extraHTTPHeaders: s.signedOut ? {} : ADMIN,
      viewport: s.phone ? { width: 390, height: 844 } : { width: 1360, height: 860 },
      colorScheme: theme,
      reducedMotion: 'reduce',
      deviceScaleFactor: 1,
      timezoneId: 'UTC',
      locale: 'en-GB',
    });
    const page = await context.newPage();
    try {
      const res = await page.goto(base + s.url, { waitUntil: 'networkidle' });
      assert.ok(res && res.status() < 400, `${s.url} answered ${res?.status()}`);
      await page.evaluate(() => document.fonts.ready);
      // a link to a tab (#settings) scrolls to it, by an amount that depends on timing; the picture is of the whole page from its top
      if (s.url.includes('#')) await page.evaluate(() => window.scrollTo(0, 0));
      // where the page's content ends, once it holds for a few looks in a row (a script may still draw, fetch or size a field). Not the
      // document's scroll height: that also counts boxes that are drawn nowhere, and on some pages it is a few pixels more on some loads.
      const height = await page.evaluate(async () => {
        const bottom = () => {
          let b = 0;
          for (const el of document.body.querySelectorAll('*')) {
            if (getComputedStyle(el).position === 'fixed') continue;
            const r = el.getBoundingClientRect();
            if (r.width && r.height) b = Math.max(b, r.bottom + window.scrollY);
          }
          return Math.ceil(b);
        };
        let last = -1;
        let same = 0;
        for (let i = 0; i < 40 && same < 4; i++) {
          await new Promise((ok) => setTimeout(ok, 100));
          const h = bottom();
          same = h === last ? same + 1 : 0;
          last = h;
        }
        return last;
      });
      return await page.screenshot({
        fullPage: true,
        clip: { x: 0, y: 0, width: s.phone ? 390 : 1360, height: Math.min(height + 24, 4000) },
        animations: 'disabled',
        caret: 'hide',
        mask: [page.locator(VOLATILE.join(','))],
        maskColor: theme === 'dark' ? '#3a3a44' : '#d8d8e0',
        // what floats over the page (the assistant's button, toasts, the loading bar) would be drawn over whatever is under it in a picture of the whole page
        style: '.as-btn, .toasts, .nprog { visibility: hidden !important; }',
      });
    } finally {
      await context.close();
    }
  }

  /** Compares two PNGs in the browser (a canvas reads their pixels), and returns how many pixels differ and a picture of where. */
  async function compare(want: Buffer, got: Buffer) {
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      return (await page.evaluate(
        async ({ a, b, channel }: { a: string; b: string; channel: number }) => {
          const load = (src: string) =>
            new Promise<HTMLImageElement>((ok, bad) => {
              const im = new Image();
              im.onload = () => ok(im);
              im.onerror = bad;
              im.src = src;
            });
          const [x, y] = await Promise.all([load(a), load(b)]);
          if (x.width !== y.width || x.height !== y.height)
            return {
              size: `${x.width}×${x.height} before, ${y.width}×${y.height} now`,
              differ: -1,
              total: 0,
              diff: '',
            };
          const w = x.width;
          const h = x.height;
          const read = (im: HTMLImageElement) => {
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            const g = c.getContext('2d')!;
            g.drawImage(im, 0, 0);
            return g.getImageData(0, 0, w, h);
          };
          const p = read(x);
          const q = read(y);
          const out = new ImageData(w, h);
          let differ = 0;
          for (let i = 0; i < p.data.length; i += 4) {
            const d = Math.max(
              Math.abs(p.data[i] - q.data[i]),
              Math.abs(p.data[i + 1] - q.data[i + 1]),
              Math.abs(p.data[i + 2] - q.data[i + 2]),
            );
            // the picture of the change: the page faded to grey, and what changed in red
            const grey =
              (p.data[i] * 0.3 + p.data[i + 1] * 0.59 + p.data[i + 2] * 0.11) * 0.35 + 165;
            if (d > channel) {
              differ++;
              out.data.set([230, 30, 40, 255], i);
            } else out.data.set([grey, grey, grey, 255], i);
          }
          const c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          c.getContext('2d')!.putImageData(out, 0, 0);
          return { size: '', differ, total: w * h, diff: differ ? c.toDataURL('image/png') : '' };
        },
        {
          a: `data:image/png;base64,${want.toString('base64')}`,
          b: `data:image/png;base64,${got.toString('base64')}`,
          channel: CHANNEL,
        },
      )) as { size: string; differ: number; total: number; diff: string };
    } finally {
      await context.close();
    }
  }

  for (const theme of ['light', 'dark'] as const) {
    it(`looks as it did, in ${theme}`, async (t) => {
      fs.mkdirSync(OUT, { recursive: true });
      const changed: string[] = [];
      for (const s of shots) {
        const file = `${s.name}${s.phone ? '-phone' : ''}-${theme}.png`;
        const got = await draw(s, theme);
        if (UPDATE) {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, file), got);
          continue;
        }
        if (!haveBaselines) {
          fs.writeFileSync(path.join(OUT, file), got);
          continue;
        }
        const kept = path.join(dir, file);
        if (!fs.existsSync(kept)) {
          fs.writeFileSync(path.join(OUT, file), got);
          changed.push(
            `${file}: no picture kept yet (written to test-results/visual; run with UPDATE_VISUAL=1 to keep it)`,
          );
          continue;
        }
        const r = await compare(fs.readFileSync(kept), got);
        if (r.differ)
          t.diagnostic(`${file}: ${r.differ < 0 ? r.size : `${r.differ} pixels differ`}`);
        if (r.size || r.differ > allowed(r.total)) {
          fs.writeFileSync(path.join(OUT, file), got);
          if (r.diff)
            fs.writeFileSync(
              path.join(OUT, file.replace(/\.png$/, '.diff.png')),
              Buffer.from(r.diff.split(',')[1], 'base64'),
            );
          changed.push(
            `${file} (${s.url}): ${r.size ? `the page is a different size, ${r.size}` : `${r.differ} pixels changed (${((r.differ / r.total) * 100).toFixed(2)}%)`}`,
          );
        }
      }
      if (UPDATE) return t.diagnostic(`pictures written to ${path.relative(process.cwd(), dir)}`);
      if (!haveBaselines)
        return t.skip(
          `no pictures kept for ${path.basename(dir)}: this browser's are in test-results/visual; run with UPDATE_VISUAL=1 to keep them`,
        );
      assert.deepEqual(
        changed,
        [],
        `pages look different from the pictures kept (the new ones and a picture of the change are in test-results/visual):\n${changed.join('\n')}`,
      );
    });
  }

  it('compares like for like: the same page drawn twice is the same picture, and a real change is found', async () => {
    const one = await draw({ name: 'checks', url: '/checks' }, 'light');
    const two = await draw({ name: 'checks', url: '/checks' }, 'light');
    const same = await compare(one, two);
    assert.equal(same.size, '');
    assert.equal(
      same.differ,
      0,
      'nothing on the page changes by itself once the volatile parts are covered',
    );
    await ctx.db.query(
      `UPDATE checks SET name = 'Shop home page, renamed' WHERE name = 'Shop home page'`,
    );
    try {
      const three = await draw({ name: 'checks', url: '/checks' }, 'light');
      const r = await compare(one, three);
      assert.ok(
        r.size || r.differ > allowed(r.total),
        `a renamed check is a visible change: ${r.differ} pixels`,
      );
    } finally {
      await ctx.db.query(
        `UPDATE checks SET name = 'Shop home page' WHERE name = 'Shop home page, renamed'`,
      );
    }
  });
});
