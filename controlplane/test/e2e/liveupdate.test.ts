/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, runCheck, type TestCtx } from '../helpers';

let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}
const SCRIPT = path.join(process.cwd(), 'public', 'livepatch.js');

// public/livepatch.js by itself: a newer page is brought on screen, and what the person did stays with what it was done to.
describe('bringing a page in line with a newer one', { skip: !chromium }, () => {
  let browser: any;
  let page: any;
  before(async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.setContent('<main></main>');
    await page.addScriptTag({ content: fs.readFileSync(SCRIPT, 'utf8') });
    await page.evaluate(() => {
      const w = window as any;
      const parsed = (html: string) =>
        new DOMParser().parseFromString(`<main>${html}</main>`, 'text/html').querySelector('main')!;
      w.start = (html: string) => {
        const main = document.querySelector('main')!;
        main.innerHTML = html;
        w.update = w.LivePatch(main, main.cloneNode(true));
      };
      w.now = (html: string) => w.update(parsed(html));
      w.same = (html: string) => document.querySelector('main')!.isEqualNode(parsed(html));
    });
  });
  after(() => browser?.close());

  it('ends at the server’s page after any change, with each row the same row and its tick still on it', async () => {
    const wrong = await page.evaluate(() => {
      const w = window as any;
      let seed = 7;
      const rnd = (n: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
      };
      const row = (k: number) =>
        `<li data-key="k${k}" class="${['ok', 'bad', 'ok new'][rnd(3)]}"><input type="checkbox" name="ids" value="${k}"><b>${rnd(4)}</b>${rnd(2) ? ` and <i>${rnd(5)}</i> more` : ''}</li>`;
      const plain = () => ['p', 'div', 'span'][rnd(3)];
      const make = () => {
        const keys = Array.from({ length: 9 }, (_, i) => i).filter(() => rnd(4));
        keys.sort(() => rnd(3) - 1);
        const loose = Array.from({ length: rnd(4) }, () => {
          const t = plain();
          return `<${t} title="${rnd(3)}">${rnd(6)}</${t}>`;
        });
        return `<h1>${rnd(5)} checks</h1>${loose.join(rnd(2) ? ' ' : '')}<ul>${keys.map(row).join('')}</ul>${rnd(2) ? 'tail' : ''}`;
      };
      const rows = () =>
        new Map(
          [...document.querySelectorAll('li')].map(
            (e) => [e.getAttribute('data-key')!, e] as const,
          ),
        );
      const ticked = () =>
        [...document.querySelectorAll('li')]
          .filter((e) => e.querySelector('input')!.checked)
          .map((e) => e.getAttribute('data-key')!);
      const faults: string[] = [];
      for (let round = 0; round < 150; round++) {
        w.start(make());
        for (let step = 0; step < 8; step++) {
          document.querySelectorAll('input').forEach((b) => {
            if (!rnd(4)) b.checked = !b.checked;
          });
          const before = rows();
          const chosen = ticked();
          const html = make();
          const done = w.now(html);
          const at = `round ${round}, step ${step}`;
          if (!done || done.owed) faults.push(`${at}: ${JSON.stringify(done)}`);
          if (!w.same(html)) faults.push(`${at}: the screen is not the page`);
          const after = rows();
          for (const [k, e] of after)
            if (before.has(k) && before.get(k) !== e) faults.push(`${at}: ${k} is another element`);
          const want = chosen.filter((k) => after.has(k)).sort();
          if (ticked().sort().join() !== want.join())
            faults.push(`${at}: ticked ${ticked()} instead of ${want}`);
        }
      }
      return faults.slice(0, 5);
    });
    assert.deepEqual(wrong, []);
  });

  it('keeps what was typed, and lets a field that nobody touched follow the server', async () => {
    const form = (id: string, note: string, n: number) =>
      `<form data-key="f"><input type="hidden" name="rule" value="${id}"><input type="text" name="note" value="${note}"><input type="text" name="other" value="${note}"></form><p>${n}</p>`;
    await page.evaluate((h: string) => (window as any).start(h), form('a', '', 1));
    await page.fill('[name=note]', 'on it');
    // while it is being typed in it waits, the rest does not
    const typing = await page.evaluate((h: string) => (window as any).now(h), form('b', 'x', 2));
    assert.equal(typing.owed, true);
    assert.equal(await page.textContent('p'), '2');
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    const done = await page.evaluate((h: string) => (window as any).now(h), form('b', 'x', 3));
    assert.equal(done.owed, false);
    assert.deepEqual(
      await page.evaluate(() => [...document.querySelectorAll('input')].map((i) => i.value)),
      ['b', 'on it', 'x'],
    );
  });

  it('leaves selected text until it is let go of, then makes up for it', async () => {
    await page.evaluate(() => {
      (window as any).start('<p id="a">one</p><p id="b">two</p>');
      getSelection()!.selectAllChildren(document.getElementById('a')!);
    });
    const html = '<p id="a">ONE</p><p id="b">TWO</p>';
    assert.equal((await page.evaluate((h: string) => (window as any).now(h), html)).owed, true);
    assert.equal(await page.textContent('main'), 'oneTWO');
    await page.evaluate(() => getSelection()!.removeAllRanges());
    assert.equal((await page.evaluate((h: string) => (window as any).now(h), html)).owed, false);
    assert.equal(await page.textContent('main'), 'ONETWO');
  });

  it('changes nothing at all when a chart appears, which has to be loaded', async () => {
    await page.evaluate(() => (window as any).start('<p>1</p>'));
    const r = await page.evaluate(() => (window as any).now('<p>2</p><div class="ichart"></div>'));
    assert.equal(r, null);
    assert.equal(await page.textContent('main'), '1');
  });

  it('keeps what a script or the person changed beside what the server changed', async () => {
    const r = await page.evaluate(() => {
      const w = window as any;
      w.start('<details id="d" class="ok"><summary>s</summary>1</details>');
      const d = document.querySelector('details')!;
      d.open = true;
      d.classList.add('mine');
      w.now('<details id="d" class="bad"><summary>s</summary>2</details>');
      return [d.isConnected, d.open, d.className, d.textContent];
    });
    assert.deepEqual([r[0], r[1], r[3]], [true, true, 's2']);
    assert.deepEqual(r[2].split(' ').sort(), ['bad', 'mine']);
  });
});

// The same on real pages.
describe('pages that change while they are open', { skip: !chromium }, () => {
  let ctx: TestCtx;
  let base = '';
  let browser: any;
  let org = '';
  let agent = '';
  let n = 0;
  const check: Record<string, string> = {};
  before(async () => {
    ctx = await makeApp();
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
    for (const [name, type, target] of [
      ['Alpha', 'http', 'https://a.example.com'],
      ['Bravo', 'http', 'https://b.example.com'],
      ['Charlie', 'http', 'https://c.example.com'],
      ['Port', 'tcp', 'd.example.com:1'],
      ['Shop', 'browser', 'https://e.example.com'],
    ]) {
      const to = await addCheckVia(ctx, {
        name,
        slug: name.toLowerCase(),
        type,
        target,
        cfg_spec: 'a.spec.ts',
      });
      check[name] = to.split('/').pop()!;
    }
    org = (await ctx.db.query('SELECT org_id FROM checks LIMIT 1')).rows[0].org_id;
    agent = (await ctx.db.query('SELECT id FROM agents WHERE NOT system')).rows[0].id;
  });
  after(async () => {
    await browser?.close();
    ctx.app.server.closeAllConnections();
    await ctx.close();
  });

  const add = async (
    name: string,
    ago: number,
    o: { ms?: number; bad?: boolean; via?: string },
  ) => {
    const uid = `job-${900000 + ++n}`;
    const ts = new Date(Date.now() - ago * 1000).toISOString();
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, test_id, status, duration_ms, org_id, agent_id, suite, dest_loss_pct, extra)
       VALUES ($1, $1, $2, $3, $4, 't', $5, $6, $7, 'local', 'http', 0, '{"data":{"path_target":"x.example.com"}}')`,
      [uid, ts, check[name], agent, o.bad ? 'failed' : 'passed', o.ms ?? 100, org],
    );
    for (const [i, ip] of (o.via ? ['10.0.0.1', o.via, '203.0.113.9'] : []).entries())
      await ctx.db.query(
        'INSERT INTO hops (run_uid, hop, ts, org_id, ip, loss_pct, avg_ms, best_ms, worst_ms, jitter_ms) VALUES ($1, $2, $3, $4, $5, 0, 3, 3, 3, 0)',
        [uid, i + 1, ts, org, ip],
      );
    return uid;
  };
  const open = async (to: string, more: (page: any) => Promise<unknown> = async () => 0) => {
    const context = await browser.newContext({
      extraHTTPHeaders: ADMIN,
      viewport: { width: 1280, height: 900 },
      timezoneId: 'America/New_York',
    });
    await context.addInitScript(() => {
      (window as any).PULSE_EVERY = 300;
      (window as any).PULSE_IDLE = 200;
    });
    const page = await context.newPage();
    await more(page);
    await page.goto(base + to, { waitUntil: 'load' });
    await page.evaluate(() => ((window as any).__same = true));
    return { page, close: () => context.close() };
  };
  const same = (page: any) => page.evaluate(() => (window as any).__same === true);

  it('a tick box goes along with its check when the list changes its order', async () => {
    for (const name of ['Alpha', 'Bravo', 'Charlie']) await add(name, 60, {});
    const { page, close } = await open('/checks');
    await page.check(`input[name=ids][value="${check.Bravo}"]`);
    await add('Charlie', 0, { bad: true });
    await page.waitForFunction(
      () => document.querySelector('.board-list .item b a')?.textContent === 'Charlie',
    );
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll('.board-list .item')].map((e) => {
        const box = e.querySelector<HTMLInputElement>('input[name=ids]')!;
        return [e.querySelector('b a')!.textContent, box.value, box.checked];
      }),
    );
    for (const [name, id, on] of rows) {
      assert.equal(id, check[name], `the box beside ${name} is for ${name}`);
      assert.equal(on, name === 'Bravo');
    }
    assert.equal(await page.textContent('[data-bulkcount]'), '1');
    assert.equal(await same(page), true);
    await close();
  });

  it('shows a result that arrived while the page was on its way', async () => {
    const { page, close } = await open(`/checks/${check.Alpha}#runs`, (p) =>
      p.route(
        (u: URL) => u.pathname === `/checks/${check.Alpha}`,
        async (r: any) => {
          const sent = await r.fetch();
          await add('Alpha', 5, { ms: 432 });
          await r.fulfill({ response: sent });
        },
        { times: 1 },
      ),
    );
    await page.waitForFunction(() =>
      document.querySelector('[data-panel="runs"]')!.textContent!.includes('432 ms'),
    );
    await close();
  });

  it('shows new times in the viewer’s zone, and the path of the new run in picture and table', async () => {
    await add('Bravo', 30, { via: '10.0.0.2' });
    const { page, close } = await open(`/checks/${check.Bravo}#network`);
    await page.waitForSelector('.pr .pr-title');
    await add('Bravo', 0, { via: '10.0.0.77' });
    await page.waitForFunction(() =>
      [...document.querySelectorAll('[data-runpart="network"] .pr .pr-title')].some(
        (e) => e.textContent === '10.0.0.77',
      ),
    );
    assert.match(await page.textContent('[data-runpart="network"] .hoptable'), /10\.0\.0\.77/);
    const times = await page.locator('#main time[datetime]').allTextContents();
    assert.ok(times.length > 3);
    assert.deepEqual(
      times.filter((t: string) => t.includes('UTC')),
      [],
    );
    assert.equal(await same(page), true);
    await close();
  });

  it('goes along with the latest run of a browser check, until somebody works with the one it shows', async () => {
    await add('Shop', 60, {});
    const { page, close } = await open(`/checks/${check.Shop}`);
    const shown = (uid: string) =>
      page.waitForFunction(
        (u: string) => {
          const view = document.querySelector('.txview')!;
          return (
            view.getAttribute('data-uid') === u &&
            document.querySelector('[data-runpart="runbar"]')!.getAttribute('data-run') === u
          );
        },
        uid,
        { timeout: 8000 },
      );
    await page.waitForSelector('.txview-ready');
    const second = await add('Shop', 30, {});
    await shown(second);
    assert.doesNotMatch(page.url(), /run=/);
    // a press in the view: it stays with this run from now on
    await page.locator('.txview-ready').click({ position: { x: 3, y: 3 } });
    await page.waitForURL((u: URL) => u.searchParams.get('run') === second);
    const third = await add('Shop', 0, {});
    await page.waitForFunction(
      (u: string) => document.querySelector('.txview')!.getAttribute('data-next') === u,
      third,
    );
    await shown(second);
    await page.waitForTimeout(600);
    await page.locator('.txview button', { hasText: 'Latest' }).click();
    await shown(third);
    assert.match(await page.textContent('[data-runpart="runbar"]'), /Latest run/);
    assert.equal(await same(page), true);
    await close();
  });

  it('shows the network path of a run when it arrives, on its check and on its own page', async () => {
    const uid = await runCheck(ctx, 'port', { path_pending: true });
    const pages = [await open(`/checks/${check.Port}#network`), await open(`/runs/${uid}`)];
    for (const { page } of pages)
      assert.match(await page.textContent('[data-awaits]'), /still being measured/);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results/batch',
      headers: AGENT_AUTH,
      payload: {
        results: [
          {
            job_id: Number(uid.slice(4)),
            adds: { path_target: 'd.example.com', hops: [{ hop: 1, ip: '203.0.113.5', sent: 10 }] },
          },
        ],
      },
    });
    assert.equal(r.json().results[0].status, 'ok', r.body);
    for (const { page, close } of pages) {
      await page.waitForFunction(() =>
        document.querySelector('#main')!.textContent!.includes('203.0.113.5'),
      );
      assert.equal(await page.locator('[data-awaits]').count(), 0);
      await close();
    }
  });
});
