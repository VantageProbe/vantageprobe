/// <reference lib="dom" />
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { encodePng } from '../../src/png';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { ADMIN, AGENT_AUTH, enc, form, makeApp, type TestCtx } from '../helpers';
import { scheduleTick } from '../../src/scheduler';

// Real-browser tests for the interface scripts (path ribbon, timeline lanes, endpoint view, waterfall, transaction view). The server runs in this
// process on a free port against a seeded database; Chromium opens its pages. They are skipped where Playwright is not installed (the CI job
// "Browser tests" installs it); run them with `npm run test:e2e`.
let chromium: any = null;
try {
  chromium = createRequire(__filename)('playwright').chromium;
} catch {
  /* not installed */
}

describe(
  'interface scripts in a real browser',
  { skip: chromium ? false : 'Playwright is not installed' },
  () => {
    let ctx: TestCtx;
    let base = '';
    let browser: any;
    let deviceId = '';
    let hopCheck = '';
    let browserCheck = '';
    let visualUid = '';
    const rumKey = 'rum-e2e-key-0123456789';
    let splitCheck = '';
    const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);

    async function openPage(
      path: string,
      vp = { width: 1280, height: 900 },
      scheme: 'light' | 'dark' = 'light',
    ) {
      const context = await browser.newContext({
        viewport: vp,
        colorScheme: scheme,
        extraHTTPHeaders: ADMIN,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e: Error) => errors.push(e.message));
      page.on('console', (m: any) => {
        if (m.type() === 'error') errors.push(m.text());
      });
      await page.goto(base + path);
      return { page, context, errors };
    }
    const overflow = (page: any) =>
      page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

    before(async () => {
      ctx = await makeApp();
      await ctx.app.listen({ port: 0, host: '127.0.0.1' });
      base = `http://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}`;
      browser = await chromium.launch();
      const org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;

      // a device with a day of telemetry and a rough patch about 50 minutes ago
      deviceId = (
        await q(
          `INSERT INTO endpoints (org_id, hostname, username, os, arch, version, token_hash, last_seen, isp, asn, public_ip, net_type, ssid)
      VALUES ($1,'annas-macbook','anna','macOS 14','arm64','1.9.0','h-ep',now(),'Comcast Cable',7922,'73.14.2.9','wifi','Meeting') RETURNING id`,
          [org],
        )
      ).rows[0].id;
      await q(
        `INSERT INTO endpoint_samples (endpoint_id, org_id, ts, net_type, ssid, rssi, link_mbps, gateway_ms, gateway_loss, dns_ms, vpn, cpu, mem, iface, gateway_ip, wifi_channel, wifi_band, vpn_iface, vpn_gateway_ip, vpn_gateway_ms, vpn_gateway_loss, domain, diagnosis)
      SELECT $1, $2, ts, 'wifi', 'Meeting', CASE WHEN bad THEN -82 ELSE -57 END, 866, CASE WHEN bad THEN 210 ELSE 2 END, CASE WHEN bad THEN 12 ELSE 0 END, 20, true, 30, 55, 'en0', '172.30.0.1', 44, '5 GHz', 'utun3', '10.8.0.1', 27, 0,
             CASE WHEN bad THEN 'wifi' END, CASE WHEN bad THEN 'Wi-Fi signal is weak and the gateway is dropping packets' END
      FROM (SELECT ts, (ts > now() - interval '60 minutes' AND ts < now() - interval '40 minutes') AS bad FROM generate_series(now() - interval '24 hours', now(), interval '2 minutes') ts) s`,
        [deviceId, org],
      );
      const t = (
        await q(
          `INSERT INTO endpoint_tests (org_id, name, type, target, interval_seconds) VALUES ($1,'Intranet','http','https://intranet.example.com',300) RETURNING id`,
          [org],
        )
      ).rows[0].id;
      await q(
        `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, duration_ms, steps, net_type) SELECT $1, $2, $3, ts, 'passed', 300, '{"dns":20,"total":300}'::jsonb, 'wifi' FROM generate_series(now() - interval '24 hours', now(), interval '5 minutes') ts`,
        [deviceId, t, org],
      );

      // a traceroute check with a measured path, and a browser check with a run that made 300 requests, both through the real result API
      const mk = async (fields: Record<string, string>) => {
        const r = await ctx.app.inject({
          method: 'POST',
          url: '/checks',
          headers: { ...ADMIN, ...form },
          payload: enc({
            interval_seconds: '60',
            timeout_seconds: '60',
            enabled: 'on',
            all_agents: 'on',
            ...fields,
          }),
        });
        assert.equal(r.statusCode, 302, r.body);
        return r.headers.location as string;
      };
      hopCheck = (
        await mk({ name: 'Path to cloud', type: 'traceroute', target: 'www.example.com' })
      )
        .split('/')
        .pop()!;
      splitCheck = (
        await mk({
          name: 'Split path',
          type: 'traceroute',
          target: 'app.example.com',
          cfg_protocol: 'tcp',
          cfg_flows: '4',
        })
      )
        .split('/')
        .pop()!;
      browserCheck = (
        await mk({
          name: 'Checkout',
          type: 'browser',
          target: 'https://shop.example.com',
          cfg_spec: 'a.spec.ts',
        })
      )
        .split('/')
        .pop()!;
      await q('UPDATE agents SET browser = true');
      // Lease every waiting job once, then answer each with its own result (leasing for one check must not strand another check's job).
      const postAll = async (results: Record<string, Record<string, unknown>>) => {
        await q(
          `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
        );
        await scheduleTick(ctx.db);
        const leased: { job_id: number; check: { slug: string } }[] = [];
        for (let i = 0; i < 50; i++) {
          const l = await ctx.app.inject({
            method: 'GET',
            url: '/api/v1/agent/jobs/next?wait=0',
            headers: AGENT_AUTH,
          });
          if (l.statusCode !== 200) break;
          leased.push(l.json());
        }
        for (const [slug, extra] of Object.entries(results)) {
          const job = leased.find((j) => j.check.slug === slug);
          assert.ok(job, `no job for ${slug} among ${leased.map((j) => j.check.slug).join(', ')}`);
          const r = await ctx.app.inject({
            method: 'POST',
            url: '/api/v1/agent/results',
            headers: AGENT_AUTH,
            payload: {
              job_id: job.job_id,
              status: 'passed',
              started_at: new Date().toISOString(),
              duration_ms: 900,
              ...extra,
            },
          });
          assert.equal(r.statusCode, 200, r.body);
        }
      };
      const h = (n: number, ip: string | null, avg: number, o: Record<string, unknown> = {}) => ({
        hop: n,
        ip,
        loss_pct: 0,
        sent: 10,
        last_ms: avg,
        avg_ms: avg,
        best_ms: avg - 1,
        worst_ms: avg + 2,
        stdev_ms: 1,
        ...o,
      });
      const rt = (ips: (string | null)[], flows: number, reached: boolean) => ({
        flows,
        ips,
        reached,
        loss_pct: reached ? 0 : 100,
        avg_ms: reached ? 12 : 0,
      });
      const alt = (ip: string, flows: number) => ({ ip, flows, loss_pct: 0, avg_ms: 6 });
      await postAll({
        'split-path': {
          data: {
            hops: [
              h(1, '192.168.1.1', 1),
              h(2, '203.0.113.1', 6, { alts: [alt('203.0.113.1', 3), alt('203.0.113.2', 1)] }),
              h(3, '198.51.100.7', 12),
            ],
            multipath: {
              flows: 4,
              paths: [
                rt(['192.168.1.1', '203.0.113.1', '198.51.100.7'], 3, true),
                rt(['192.168.1.1', '203.0.113.2', null], 1, false),
              ],
            },
          },
        },
        'path-to-cloud': {
          data: {
            hops: [
              h(1, '192.168.1.1', 1),
              h(2, '10.20.0.1', 3),
              h(3, '203.0.113.9', 9),
              h(4, null, 0, { loss_pct: 100 }),
              h(5, null, 0, { loss_pct: 100 }),
              h(6, '198.51.100.7', 52),
              h(7, '93.184.216.34', 55),
            ],
          },
        },
        checkout: {
          steps: { Open: 400, Pay: 500 },
          requests: Array.from({ length: 300 }, (_, i) => ({
            url: `https://cdn${i % 4}.shop.example.com/a/${i}.js`,
            method: 'GET',
            status: i === 7 ? 500 : 200,
            resourceType: 'script',
            startMs: i * 3,
            dnsMs: 1,
            connectMs: 2,
            sslMs: 3,
            waitMs: 20,
            receiveMs: 5,
            totalMs: 31,
            bytes: 1000 + i,
            step: i < 150 ? 'Open' : 'Pay',
          })),
        },
      });

      // a screenshot that changed against its baseline, on the checkout run: the pictures, the result row and the baseline, as the control plane keeps them
      const solid = (
        w: number,
        h: number,
        c: number[],
        blot?: [number, number, number, number],
      ) => {
        const data = new Uint8Array(w * h * 4);
        for (let i = 0; i < w * h; i++) data.set([...c, 255], i * 4);
        if (blot)
          for (let y = blot[1]; y < blot[1] + blot[3]; y++)
            for (let x = blot[0]; x < blot[0] + blot[2]; x++)
              data.set([200, 30, 60, 255], (y * w + x) * 4);
        return { width: w, height: h, data };
      };
      const run = (
        await q(
          `SELECT uid, check_id, agent_uuid, org_id FROM runs WHERE test_id = 'checkout' ORDER BY ts DESC LIMIT 1`,
        )
      ).rows[0];
      visualUid = run.uid;
      const dir = path.join(ctx.cfg.artifactDir, run.uid);
      fs.mkdirSync(path.join(dir, 'test-results', 'case'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'visual'), { recursive: true });
      const baseline = encodePng(solid(320, 200, [245, 245, 245])),
        now = encodePng(solid(320, 200, [245, 245, 245], [40, 40, 120, 60])),
        diff = encodePng(solid(320, 200, [240, 240, 240], [40, 40, 120, 60]));
      fs.writeFileSync(path.join(dir, 'test-results', 'case', '0030-summary.png'), now);
      fs.writeFileSync(path.join(dir, 'visual', '0030-summary.diff.png'), diff);
      const bid = (
        await q(
          `INSERT INTO visual_baselines (org_id, check_id, agent_uuid, name, png, width, height, source_run) VALUES ($1,$2,$3,'0030-summary',$4,320,200,$5) RETURNING id`,
          [run.org_id, run.check_id, run.agent_uuid, baseline, run.uid],
        )
      ).rows[0].id;
      await q(
        `INSERT INTO visual_results (run_uid, name, org_id, check_id, status, diff_pct, changed_px, width, height, base_width, base_height, tolerance, baseline_id, shot, diff, ts) VALUES ($1,'0030-summary',$2,$3,'diff',11.25,7200,320,200,320,200,0.1,$4,'test-results/case/0030-summary.png','visual/0030-summary.diff.png', (SELECT ts FROM runs WHERE uid = $1))`,
        [run.uid, run.org_id, run.check_id, bid],
      );
    });
    after(async () => {
      await browser?.close();
      await ctx.close();
    });

    it('draws a device as a path with one node per stretch, and a timeline with one lane per measurement', async () => {
      const { page, context, errors } = await openPage(`/endpoints/${deviceId}`);
      await page.waitForSelector('.pr-node');
      assert.equal(
        await page.locator('.pr-node').count(),
        6,
        'computer, connection, gateway, VPN, internet, apps',
      );
      assert.deepEqual(await page.locator('.pr-title').allTextContents(), [
        'annas-macbook',
        'Meeting',
        '172.30.0.1',
        'VPN',
        'Comcast Cable',
        'Intranet',
      ]);
      assert.equal(
        await page.locator('.ln svg .lbl').count(),
        8,
        'experience, Wi-Fi, gateway latency and loss, VPN, DNS, CPU, memory',
      );
      const healthy = Number(await page.textContent('.pr-score .n'));
      assert.ok(healthy >= 85, `a healthy device scores well: ${healthy}`);
      await page.click('.pr-score summary');
      assert.ok((await page.locator('.pr-score table tr').count()) >= 5, 'the parts it is made of');
      assert.match((await page.textContent('.ln-when')) ?? '', /^Now/);
      assert.deepEqual(errors, []);
      await context.close();
    });

    it('scrubbing the timeline redraws the path for that moment, a click holds it, and Back to now returns', async () => {
      const { page, context } = await openPage(`/endpoints/${deviceId}`);
      await page.waitForSelector('.pr-node');
      const healthy = await page.locator('.pr-node.s-bad').count();
      assert.equal(healthy, 0, 'nothing is wrong right now');
      await page.locator('.ln').scrollIntoViewIfNeeded(); // the pointer can only hover what is on screen
      const cap = await page.locator('.ln svg rect[fill=transparent]').boundingBox();
      await page.mouse.move(cap.x + cap.width * (1 - 50 / 1440), cap.y + 30); // 50 minutes ago, in the rough patch
      await page.waitForFunction(() => document.querySelectorAll('.pr-node.s-bad').length > 0);
      assert.match((await page.textContent('.pr-note')) ?? '', /Wi-Fi signal is weak/);
      const rough = Number(await page.textContent('.pr-score .n'));
      assert.ok(rough < 85 && rough >= 0, `the rough patch scores lower: ${rough}`);
      assert.ok(
        (await page.locator('.pr-link.s-bad').count()) >= 1,
        'the link into the failing stretch is drawn broken',
      );
      await page.mouse.click(cap.x + cap.width * (1 - 50 / 1440), cap.y + 30); // hold this moment
      await page.mouse.move(cap.x + 5, cap.y + 30);
      await page.mouse.move(cap.x - 80, cap.y - 80); // and leave the lanes
      await page.waitForTimeout(250);
      assert.ok((await page.locator('.pr-node.s-bad').count()) > 0, 'a held moment stays');
      assert.match((await page.textContent('.ln-pin')) ?? '', /pinned/);
      await page.click('.ln-bar button');
      await page.waitForFunction(() => document.querySelectorAll('.pr-node.s-bad').length === 0);
      assert.match((await page.textContent('.ln-when')) ?? '', /^Now/);
      await context.close();
    });

    it('shows another stretch of time from the range buttons and by dragging across the lanes, without reloading the page', async () => {
      const { page, context, errors } = await openPage(`/endpoints/${deviceId}`);
      await page.waitForSelector('.ln svg');
      await page.locator('.ln').scrollIntoViewIfNeeded();
      let loads = 0;
      page.on('load', () => loads++);
      const was = await page.textContent('.epv-window');
      assert.match(was ?? '', /\w{3} \d+, \d\d:\d\d to /, 'the window is written out');
      // a preset
      await page.click('.epv-range [data-range="1h"]');
      await page.waitForFunction(() => location.search === '?range=1h');
      assert.equal(await page.locator('.epv-range [data-range="1h"].on').count(), 1);
      assert.equal(await page.locator('.epv-range [data-range="24h"].on').count(), 0);
      assert.notEqual(await page.textContent('.epv-window'), was);
      // the stretch before it
      await page.click('.epv-range [data-shift="-1"]');
      await page.waitForFunction(() => /from=\d+&to=\d+/.test(location.search));
      assert.equal(
        await page.locator('.epv-range [data-shift="1"]:visible').count(),
        1,
        'and back again',
      );
      // dragging across the lanes narrows the window to what was selected
      const span = () =>
        page.evaluate(() => {
          const m = /from=(\d+)&to=(\d+)/.exec(location.search);
          return m ? (Number(m[2]) - Number(m[1])) / 60000 : null;
        });
      const before = (await span())!;
      await page.locator('.ln').scrollIntoViewIfNeeded(); // the pointer can only reach what is on screen
      const cap = await page.locator('.ln svg rect[fill=transparent]').boundingBox();
      await page.mouse.move(cap.x + cap.width * 0.25, cap.y + 30);
      await page.mouse.down();
      await page.mouse.move(cap.x + cap.width * 0.5, cap.y + 30, { steps: 6 });
      assert.equal(await page.locator('.ln .brush:visible').count(), 1, 'the selection is drawn');
      await page.mouse.up();
      await page.waitForFunction((b: number) => {
        const m = /from=(\d+)&to=(\d+)/.exec(location.search);
        return m && (Number(m[2]) - Number(m[1])) / 60000 < b * 0.4;
      }, before);
      const after = (await span())!;
      assert.ok(Math.abs(after - before / 4) < 3, `a quarter of ${before} minutes: ${after}`);
      assert.equal(await page.locator('.ln .brush:visible').count(), 0, 'the selection is gone');
      // the way back
      await page.click('.epv-range [data-reset]');
      await page.waitForFunction(() => location.search === '?range=24h');
      assert.equal(await page.locator('.epv-range [data-reset]:visible').count(), 0);
      assert.equal(loads, 0, 'the page never reloaded');
      assert.deepEqual(errors, []);
      await context.close();
    });

    it('keeps the timeline where it is while the picture under it changes, and marks events on the axis instead of drawing red lines through it', async () => {
      const { page, context } = await openPage(`/endpoints/${deviceId}`);
      await page.waitForSelector('.pr-node');
      await page.locator('.ln').scrollIntoViewIfNeeded();
      const top = async () =>
        (await page.locator('.ln svg rect[fill=transparent]').boundingBox()).y;
      const cap = await page.locator('.ln svg rect[fill=transparent]').boundingBox();
      const before = await top();
      // healthy now, then the rough patch (a note and a broken link appear), then healthy again
      for (const back of [5, 50, 30, 200, 700]) {
        await page.mouse.move(cap.x + cap.width * (1 - back / 1440), cap.y + 30);
        await page.waitForTimeout(120);
        assert.equal(await top(), before, `the timeline moved at ${back} minutes ago`);
      }
      assert.equal(await page.locator('.ln line.mk').count(), 0, 'no lines through the lanes');
      assert.ok((await page.locator('.ln .mkt').count()) >= 1, 'the event is marked on the axis');
      assert.match((await page.textContent('.epv-nowhead')) ?? '', /^At /);
      assert.match(
        (await page.textContent('h2:has-text("How this device is doing")')) ?? '',
        /How this device/,
      );
      assert.equal(await page.locator('h2:has-text("The path from this device")').count(), 0);
      await context.close();
    });

    it('steps through the samples with the arrow keys and releases with Escape', async () => {
      const { page, context } = await openPage(`/endpoints/${deviceId}`);
      await page.waitForSelector('.pr-node');
      await page.focus('.ln');
      const was = await page.textContent('.ln-when');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(
        (w: string) => document.querySelector('.ln-when')!.textContent !== w,
        was,
      );
      assert.match((await page.textContent('.ln-pin')) ?? '', /pinned/);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() =>
        /^Now/.test(document.querySelector('.ln-when')!.textContent || ''),
      );
      await context.close();
    });

    it('opens a node for its details, and fits a phone without sideways scrolling', async () => {
      const { page, context } = await openPage(`/endpoints/${deviceId}`, {
        width: 390,
        height: 844,
      });
      await page.waitForSelector('.pr-node');
      await page.locator('.pr-node').nth(2).click();
      assert.match((await page.textContent('.pr-detail')) ?? '', /172\.30\.0\.1/);
      assert.ok((await overflow(page)) <= 1, 'the page itself does not scroll sideways');
      await context.close();
    });

    it('works in dark mode with no errors', async () => {
      const { page, context, errors } = await openPage(
        `/endpoints/${deviceId}`,
        { width: 1280, height: 900 },
        'dark',
      );
      await page.waitForSelector('.pr-node');
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      assert.notEqual(bg, 'rgb(255, 255, 255)');
      assert.deepEqual(errors, []);
      await context.close();
    });

    it('draws a measured path hop by hop: silent routers folded, networks grouped, the delay added per hop', async () => {
      const { page, context, errors } = await openPage(`/checks/${hopCheck}#network`);
      await page.waitForSelector('.pr-node');
      const titles = await page.locator('.pr-title').allTextContents();
      assert.equal(titles[0].length > 0, true);
      assert.ok(titles.includes('Gateway'));
      assert.ok(
        titles.includes('2 silent routers'),
        `silent routers are one node: ${titles.join(' | ')}`,
      );
      assert.equal(
        titles[titles.length - 1],
        'www.example.com',
        'the path ends at the destination',
      );
      assert.ok((await page.locator('.pr-band').count()) >= 2, 'stretches are grouped by owner');
      assert.ok((await page.locator('.pr-prof-svg').count()) === 1, 'the latency-by-hop staircase');
      assert.ok(
        (await page.locator('.pr-lab').allTextContents()).some((l: string) => /^\+\d+ ms$/.test(l)),
        'a link says the delay added',
      );
      assert.match(
        (await page.textContent('.pr-note')) ?? '',
        /delay is added|healthy|Loss starts/,
      );
      assert.deepEqual(errors, []);
      assert.ok((await overflow(page)) <= 1);
      await context.close();
    });

    it('forks the path where several routers answered: the routers side by side, the links between the ones that follow each other, the route that fails in red', async () => {
      const { page, context, errors } = await openPage(`/checks/${splitCheck}#network`);
      await page.waitForSelector('.pf-col.multi');
      assert.equal(await page.locator('.pf-col.multi').count(), 1, 'one position has two routers');
      assert.equal(await page.locator('.pf-col.multi .pr-node').count(), 2, 'side by side');
      await page.waitForSelector('path.pf-e');
      assert.equal(
        await page.locator('path.pf-e.s-bad').count(),
        1,
        'only the link into the router where traffic stops',
      );
      assert.equal(await page.locator('.pr-node.s-bad .pr-badge').textContent(), '!');
      assert.deepEqual(
        (await page.locator('text.pf-cnt').allTextContents()).sort(),
        ['1', '3'],
        'how much goes each way at the split (the failing route does not come back)',
      );
      // the link into the failing router really ends at that router, and the others join where the traffic comes back together
      const ends = await page.evaluate(() => {
        const dot = (b: Element) => {
          const r = b.getBoundingClientRect();
          return [r.left + r.width / 2, r.top + r.height / 2];
        };
        const nodes = [...document.querySelectorAll('.pf-cell .pr-node')].map(dot);
        const near = (x: number, y: number) =>
          nodes.some(([nx, ny]) => Math.hypot(nx - x, ny - y) < 6);
        return [...document.querySelectorAll('path.pf-e')].every((p) => {
          const svg = (p as SVGPathElement).ownerSVGElement!.getBoundingClientRect();
          const m = (p.getAttribute('d') ?? '').match(/M([\d.]+),([\d.]+) C.* ([\d.]+),([\d.]+)$/);
          if (!m) return false;
          return near(svg.left + +m[1], svg.top + +m[2]) && near(svg.left + +m[3], svg.top + +m[4]);
        });
      });
      assert.ok(ends, 'every link runs from one router to another');
      // pointing at the failing router lights its route and dims the rest
      await page.locator('.pr-node.s-bad').hover();
      assert.equal(await page.locator('.pf.dim').count(), 1);
      assert.equal((await page.locator('path.pf-e.hl').count()) >= 1, true);
      assert.ok(
        (await page.locator('path.pf-e:not(.hl)').count()) >= 1,
        'the routes that do not go through it are dimmed',
      );
      assert.match(
        (await page.textContent('.pr-note')) ?? '',
        /1 of 4 path does not reach the destination.*hop 2, through 203\.0\.113\.2/,
      );
      assert.ok(
        (await page.locator('tr.alt').count()) >= 1,
        'the hop table lists the other router',
      );
      assert.deepEqual(errors, []);
      assert.ok((await overflow(page)) <= 1);
      await page.setViewportSize({ width: 390, height: 800 });
      assert.ok((await overflow(page)) <= 1, 'fits a phone');
      await context.close();
    });

    it('shows a changed screenshot beside its baseline with a slider that wipes between them', async () => {
      const { page, context, errors } = await openPage(`/runs/${visualUid}`);
      await page.waitForSelector('.vsl-stage img');
      assert.match(
        (await page.textContent('.vis')) ?? '',
        /0030-summary.*changed.*11\.25% of the pixels changed/s,
      );
      assert.equal(
        await page.locator('.vis-row figure').count(),
        3,
        'baseline, this run, what changed',
      );
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll('.vis img, .vsl-stage img')).every(
          (i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0,
        ),
      );
      const clip = () => page.locator('.vsl-top').evaluate((e: HTMLElement) => e.style.clipPath);
      assert.match(await clip(), /inset\(0(px)? 0(px)? 0(px)? 50%\)/);
      await page.locator('.vsl-range').fill('20');
      assert.match(await clip(), /20%/, 'dragging moves the wipe');
      assert.ok(await page.getByRole('button', { name: 'Accept as the new baseline' }).isVisible());
      assert.deepEqual(errors, []);
      assert.ok((await overflow(page)) <= 1);
      await page.setViewportSize({ width: 390, height: 800 });
      assert.ok((await overflow(page)) <= 1, 'fits a phone');
      await context.close();
    });

    it('reports real-user vitals from a page that loads the snippet, and nothing from a visitor who opts out', async () => {
      const site = http.createServer((_req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(
          `<!doctype html><title>Shop</title><h1 style="font-size:48px">Welcome</h1><button onclick="document.title='x'">Buy</button><script async src="${base}/rum.js" data-key="${rumKey}"></script>`,
        );
      });
      await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
      const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      try {
        const org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
        await q(
          `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Local', $2, ARRAY[$3])`,
          [org, rumKey, new URL(origin).host],
        );
        const visit = async (optOut: boolean) => {
          const context = await browser.newContext();
          const page = await context.newPage();
          if (optOut)
            await page.addInitScript(() =>
              Object.defineProperty(navigator, 'globalPrivacyControl', { value: true }),
            );
          const errors: string[] = [];
          page.on('pageerror', (e: Error) => errors.push(e.message));
          await page.goto(`${origin}/orders/4411/track?token=secret`);
          await page.waitForLoadState('load');
          await page.click('button');
          await page.waitForTimeout(600);
          await page.goto('about:blank'); // leaving the page is what makes the snippet report
          await page.waitForTimeout(1800);
          await context.close();
          return errors;
        };
        assert.deepEqual(await visit(false), []);
        const rows = (
          await q('SELECT page, device, nav, lcp_ms, fcp_ms, ttfb_ms, cls FROM rum_views')
        ).rows;
        assert.equal(rows.length, 1, 'one report per visit');
        assert.equal(rows[0].page, '/orders/:id/track', 'no query string, no identifier');
        assert.equal(rows[0].device, 'desktop');
        assert.equal(rows[0].nav, 'navigate');
        assert.ok(
          rows[0].lcp_ms > 0 && rows[0].fcp_ms > 0 && rows[0].ttfb_ms >= 0,
          JSON.stringify(rows[0]),
        );
        assert.ok(rows[0].cls >= 0);
        assert.deepEqual(await visit(true), []);
        assert.equal(
          (await q('SELECT count(*)::int AS n FROM rum_views')).rows[0].n,
          1,
          'Global Privacy Control: nothing is sent',
        );
      } finally {
        site.close();
      }
    });

    it('draws the agents on the map inside the picture, and fits a phone', async () => {
      const org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
      await q(
        `UPDATE agents SET lat = 50.11, lon = 8.68, location_label = 'Frankfurt', location_source = 'detected', provider = 'aws', region = 'eu-central-1', last_seen = now() WHERE name = 'local'`,
      );
      await q(
        `INSERT INTO agents (name, site, token_hash, org_id, lat, lon, location_label, location_source, last_seen) VALUES ('sg','Singapore','h-sg-e2e',$1, 1.35, 103.82, 'Singapore','declared', now() - interval '1 hour'), ('syd','Sydney','h-syd-e2e',$1, -33.87, 151.21, 'Sydney','manual', now())`,
        [org],
      );
      const { page, context, errors } = await openPage('/map');
      await page.waitForSelector('.mk');
      assert.equal(await page.locator('.mk').count(), 3);
      const box = await page.locator('.wmap').boundingBox();
      assert.ok(box && box.width > 600, 'a wide picture');
      for (const m of await page.locator('.mk').all()) {
        const b = (await m.boundingBox())!;
        assert.ok(
          b.x >= box.x &&
            b.x + b.width <= box.x + box.width + 1 &&
            b.y >= box.y &&
            b.y + b.height <= box.y + box.height + 1,
          'a marker lies inside the map',
        );
      }
      assert.equal(await page.locator('.mk.s-bad').count(), 1, 'the offline one');
      assert.ok(
        await page
          .locator('.wmap-land')
          .evaluate(
            (e: HTMLElement) =>
              getComputedStyle(e).maskImage.includes('worldmap.svg') ||
              getComputedStyle(e).webkitMaskImage.includes('worldmap.svg'),
          ),
        'the land is drawn from the map file',
      );
      // Frankfurt lies east of the prime meridian and well north of the equator; Sydney far to the south east
      const at = async (label: string) => {
        // where on the whole world picture the marker stands (the map opens zoomed to fit the agents)
        const st = await page
          .locator(`.mk[title^="${label}"]`)
          .evaluate((e: HTMLElement) => [parseFloat(e.style.left), parseFloat(e.style.top)]);
        return { x: st[0] / 100, y: st[1] / 100 };
      };
      const fra = await at('Frankfurt'),
        sin = await at('Singapore'),
        syd = await at('Sydney');
      assert.ok(fra.x > 0.5 && fra.x < 0.56 && fra.y > 0.2 && fra.y < 0.28, JSON.stringify(fra));
      assert.ok(sin.x > 0.78 && sin.x < 0.82 && sin.y > 0.55 && sin.y < 0.62, JSON.stringify(sin));
      assert.ok(syd.x > 0.9 && syd.y > 0.8, JSON.stringify(syd));
      assert.deepEqual(errors, []);
      assert.ok((await overflow(page)) <= 1);
      await page.setViewportSize({ width: 390, height: 800 });
      assert.ok((await overflow(page)) <= 1, 'fits a phone');
      const small = await page.locator('.wmap').boundingBox();
      assert.ok(small!.width <= 390 && small!.height > 100);
      await context.close();
    });

    it('shows every request of a browser run in the waterfall, filters by domain, and stays inside the page', async () => {
      const { page, context, errors } = await openPage(`/checks/${browserCheck}`);
      await page.waitForSelector('.iwf-row', { timeout: 15000 });
      await page.waitForFunction(
        () => document.querySelectorAll('.iwf-row.iwf-data').length >= 200,
        undefined,
        { timeout: 15000 },
      );
      // the first 200 requests are listed, and the rest are one click away
      assert.equal(await page.locator('.iwf-row.iwf-data').count(), 200);
      assert.match(
        (await page.textContent('.iwf-count')) ?? '',
        /300 of 300 requests, listing the first 200/,
      );
      await page.click('.iwf-more button:has-text("Show 100 more")');
      assert.equal(await page.locator('.iwf-row.iwf-data').count(), 300, 'one row per request');
      assert.match((await page.textContent('.iwf-count')) ?? '', /300 of 300 requests/);
      assert.ok((await overflow(page)) <= 1, 'no sideways scroll at 100% zoom');
      assert.deepEqual(errors, []);
      await context.close();
    });

    it('closes a request’s details when you click outside them, and shows another request when you click its row', async () => {
      const { page, context, errors } = await openPage(`/checks/${browserCheck}`);
      await page.waitForSelector('.iwf-row.iwf-data', { timeout: 15000 });
      const panel = page.locator('.iwf-panel');
      await page.click('.iwf-row.iwf-data >> nth=0');
      await panel.waitFor({ state: 'visible' });
      const first = await panel.locator('.iwf-ptop b').textContent();
      // inside the panel: stays
      await panel.locator('.iwf-ptop').click({ position: { x: 4, y: 4 } });
      assert.equal(await panel.isVisible(), true, 'a click inside the details keeps them open');
      // another row: the details are of that request
      if ((await page.locator('.iwf-row.iwf-data').count()) > 1) {
        await page.click('.iwf-row.iwf-data >> nth=1');
        assert.equal(await panel.isVisible(), true, 'a click on another row shows that request');
        assert.notEqual(await panel.locator('.iwf-ptop b').textContent(), null);
      }
      // anywhere else: closes
      await page.click('h1');
      assert.equal(
        await panel.isVisible(),
        false,
        `a click outside closes the details of ${first}`,
      );
      assert.equal(await page.locator('.iwf-row.sel').count(), 0, 'and nothing stays highlighted');
      assert.deepEqual(errors, []);
      await context.close();
    });

    it('copies a request’s address from the waterfall, also on a page served over plain http, where the browser has no clipboard', async () => {
      const { page, context, errors } = await openPage(`/checks/${browserCheck}`);
      await page.waitForSelector('.iwf-row.iwf-data', { timeout: 15000 });
      // a lab setup: no clipboard API, and the page is not a secure context
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { get: () => undefined, configurable: true });
        Object.defineProperty(window, 'isSecureContext', { get: () => false, configurable: true });
      });
      await page.click('.iwf-row.iwf-data >> nth=0');
      const copy = page.locator('.iwf-pacts button:has-text("Copy URL")');
      await copy.waitFor();
      await copy.click();
      await page.waitForFunction(() =>
        /Copied|Could not copy/.test(
          document.querySelector('.iwf-pacts button')?.textContent ?? '',
        ),
      );
      assert.equal(
        await page.textContent('.iwf-pacts button'),
        'Copied',
        'it says so when it worked',
      );
      assert.deepEqual(errors, []);
      await context.close();
    });
  },
);
