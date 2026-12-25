// Three days of runs for every check from every agent, with the failures, slowdowns and path changes the demo tells its story with.
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from '../db';
import { analyzePath, pathSignature, type Hop } from '../netpath';
import { providerFor } from '../providers';
import { HOURS, jitter, rnd } from './random';
import { pathFor, waterfall } from './traffic';
import { CHECKS, ISP, SITES } from './world';

/** The rows to store: runs, the hops of each path, the steps and requests of each browser run, and which browser runs failed. */
export interface History {
  runRows: any[];
  hopRows: any[];
  reqRows: any[];
  stepRows: any[];
  failedBrowser: string[];
}

/** Works out every run of the last HOURS hours, as of `now`, without touching the database. */
export function buildHistory(
  agentIds: Map<string, string>,
  checkIds: Map<string, string>,
  now: number,
): History {
  const H = 3600_000;
  const inWin = (t: number, fromH: number, toH: number) =>
    t >= now - fromH * H && t < now - toH * H;
  const runRows: any[] = [];
  const hopRows: any[] = [];
  const reqRows: any[] = [];
  const stepRows: any[] = [];
  let jobId = 1000;
  const failedBrowser: string[] = [];

  for (const c of CHECKS)
    for (const s of SITES) {
      if (s.name === 'raleigh-dc' && c.type === 'browser') continue; // this agent is offline and runs no browser check
      const step = c.every * 60_000;
      for (
        let t = now - HOURS * H + Math.floor(rnd() * step);
        t < now - 20_000;
        t += step + Math.round((rnd() - 0.5) * 20_000)
      ) {
        if (s.name === 'raleigh-dc' && t > now - 17 * 60_000) continue; // silent since going offline
        const uid = `job-${jobId++}`;
        let status = 'passed';
        let error: string | null = null;
        let dur = jitter(c.base * (c.type === 'browser' ? 1 + (s.lat - 1) * 0.2 : s.lat), 0.18);
        let hops: Hop[] | null = null;
        let slow = 1;
        let extra: any = null;
        if (c.slug === 'pricing-api' && inWin(t, 40.2, 39.9)) {
          status = 'failed';
          error = 'HTTP 503 from https://api.pricing.example.com/v2/health';
          dur = jitter(2100, 0.1);
        }
        if (c.slug === 'bgp-shop' && inWin(t, 30, 29.2)) {
          status = 'failed';
          error = 'origin changed: announced by AS64999, expected AS20940';
        }
        if (c.slug === 'sso-login' && s.name === 'singapore-hub' && rnd() < 0.012) {
          status = 'failed';
          error = 'timeout after 30000 ms';
          dur = 30000;
        }
        if (c.slug === 'shop-checkout') {
          if (s.name === 'singapore-hub' && inWin(t, 5, -1)) {
            slow = 1.55;
            dur = Math.round(dur * slow);
          }
          if (inWin(t, 22, 21.5) && s.name === 'dallas-dc') {
            status = 'failed';
            error = 'Error: Checkout button should be available';
            failedBrowser.push(uid);
          }
          if (s.name === 'chicago-hq' && inWin(t, 1.1, 0.9)) {
            status = 'failed';
            error = 'Error: Checkout button should be available';
            failedBrowser.push(uid);
          }
        }
        if (c.slug === 'shop-home' && inWin(t, 27, 23.5)) {
          // the storefront's own network path around the Dallas detour (every test type traces its path)
          const lost = s.name === 'dallas-dc' && inWin(t, 26, 24.5);
          hops = pathFor(
            s.name,
            '203.0.113.89',
            'normal',
            lost ? { hop: 5, pct: 45, destLoss: 100, persist: true } : undefined,
          );
          if (lost) {
            viaTelia(hops);
            status = 'failed';
            error = 'Timed out after 10.0 s connecting to 203.0.113.89:443';
            dur = 10000;
          }
          extra = {
            sig: pathSignature(hops),
            a: analyzePath(hops, 20),
            more: lost ? { failed_phase: 'connect', capture: lostCapture() } : null,
          };
        }
        let stepVals: Array<[string, number]> | null = null;
        let quality: Record<string, unknown> | null = null;
        // the web vitals a browser run reports for its first page, as the agent puts them on the run
        let vitals: Record<string, number> | null = null;
        if (c.type === 'browser') {
          const parts: Array<[string, number]> = [
            ['0010 Open home page', 1500],
            ['0030 Open product page', 2600],
            ['0050 Add to cart', 1900],
            ['0080 Review cart', 2400],
            ['0100 Start checkout', 3100],
            ['0120 Fill delivery form', 3300],
          ];
          const lat = 1 + (s.lat - 1) * 0.2;
          stepVals = parts.map(([n, ms]) => [
            n,
            jitter(ms * lat * (n === '0080 Review cart' ? (slow > 1 ? 3.5 : 1) : 1), 0.16),
          ]);
          dur = stepVals.reduce((a, [, v]) => a + v, 0);
          if (t > now - 6 * H) quality = demoQuality(slow > 1);
          if (status === 'passed')
            vitals = {
              lcp_ms: Math.round(jitter(1700 * lat, 0.18)),
              fcp_ms: Math.round(jitter(900 * lat, 0.15)),
              ttfb_ms: Math.round(jitter(310 * lat, 0.2)),
              cls: jitter(50, 0.4) / 1000, // jitter rounds to whole numbers, so in thousandths
            };
        } else if (c.type === 'http' && status === 'passed') {
          const f: Array<[string, number]> = [
            ['dns', 0.08],
            ['connect', 0.12],
            ['tls', 0.15],
            ['wait', 0.55],
            ['download', 0.1],
          ];
          stepVals = f.map(([n, k]) => [n, Math.max(1, jitter(dur * k, 0.25))]);
          dur = stepVals.reduce((a, [, v]) => a + v, 0);
        }
        if (c.type === 'traceroute') {
          const att = s.name === 'dallas-dc' && c.slug === 'path-shop' && inWin(t, 26, 24.5);
          const alt =
            s.name === 'raleigh-dc' && c.slug === 'path-saas' && t < now - 12 * H
              ? false
              : s.name === 'raleigh-dc' && c.slug === 'path-saas';
          hops = pathFor(
            s.name,
            c.target,
            alt ? 'alt' : 'normal',
            att
              ? { hop: 5, pct: 40, destLoss: 38, persist: true }
              : c.slug === 'path-shop' && s.name !== 'singapore-hub' && rnd() < 0.35
                ? { hop: 5, pct: 30, destLoss: 0 }
                : undefined,
          );
          if (att) viaTelia(hops);
          const a = analyzePath(hops, 20);
          status = a.failed ? 'failed' : 'passed';
          error = a.failed ? a.summary : null;
          dur = Math.round(hops[hops.length - 1].avg_ms!);
          extra = { data: { protocol: 'icmp', cycles: 10 }, sig: pathSignature(hops), a };
          if (c.slug === 'path-shop' && !att && !a.failed) {
            // eight flows over four routes: the usual transit network at hop 5 (four flows), the other one (two), a detour that changes hops 3 to 5
            // (one), and a branch that stops at hop 4 and never arrives (one)
            const hp = hops as Hop[];
            const h5 = hp[4],
              usual = h5.ip!;
            const other = '62.115.140.6';
            const detour = ['10.20.3.9', '62.115.122.31', '62.115.138.4'];
            const alt = (ip: string, flows: number, k: string) => ({
              ip,
              flows,
              loss_pct: 0,
              avg_ms: Math.round(h5.avg_ms! * (k === 'telia' ? 1.35 : 1) * 10) / 10,
              asn: ISP[k].asn,
              org: ISP[k].org,
              rdns: ISP[k].rdns || null,
            });
            (h5 as any).alts = [
              alt(usual, 4, 'lumen'),
              alt(other, 2, 'telia'),
              alt(detour[2], 1, 'telia'),
              alt('62.115.141.8', 1, 'telia'),
            ];
            const route = (flows: number, mods: Record<number, string | null>, reached = true) => ({
              flows,
              ips: hp.map((x, i) => (i in mods ? mods[i] : x.ip)),
              reached,
              loss_pct: reached ? 0 : 100,
              avg_ms: Math.round(hp[hp.length - 1].avg_ms! * 10) / 10,
            });
            const stops: Record<number, string | null> = { 4: '62.115.141.8' };
            for (let i = 5; i < hp.length; i++) stops[i] = null;
            extra.more = {
              multipath: {
                flows: 8,
                failed: 0,
                diverged: true,
                broken: 1,
                paths: [
                  route(4, {}),
                  route(2, { 4: other }),
                  route(1, { 2: detour[0], 3: detour[1], 4: detour[2] }),
                  route(1, stops, false),
                ],
              },
              mtu: {
                bytes: s.name === 'singapore-hub' ? 1400 : 1500,
                probes: s.name === 'singapore-hub' ? 11 : 2,
                silent: false,
              },
            };
          }
        }
        const started = new Date(t);
        runRows.push([
          uid,
          started.toISOString(),
          checkIds.get(c.slug),
          agentIds.get(s.name),
          jobId,
          s.name,
          s.site,
          c.slug,
          c.name,
          c.type,
          c.target,
          c.type === 'browser' ? 'chromium' : c.type,
          status,
          status,
          error,
          dur,
          extra?.sig ?? null,
          extra ? extra.a.destLossPct : null,
          extra?.a.problemHop ?? null,
          c.type === 'browser' ? 16 : null,
          status === 'failed' && c.type === 'browser' ? 1 : 0,
          status === 'failed' && c.type === 'browser' ? 3 : 0,
          extra?.more ??
            (quality || vitals
              ? { ...(quality ? { quality } : {}), ...(vitals ? { vitals } : {}) }
              : null),
        ]);
        if (hops) for (const [i, h] of hops.entries()) hopRows.push([uid, h, extra.a.verdicts[i]]);
        if (stepVals) {
          for (const [n, ms] of stepVals) stepRows.push([uid, n, ms]);
          stepRows.push([uid, 'TOTAL', dur]);
        }
        if (c.type === 'browser') {
          if (t > now - 6 * H)
            for (const [i, r] of waterfall(slow).entries()) reqRows.push([uid, i, r]);
        }
      }
    }

  return { runRows, hopRows, reqRows, stepRows, failedBrowser };
}

/** What the quality check of the shop's pages reports (tests/quality.ts): a hero image without alt text on every page, a pale price,
 * heavy JavaScript; slower and heavier while the cart is slow. */
function demoQuality(slow: boolean) {
  const lcp = Math.round(jitter(slow ? 3900 : 2100, 0.12));
  const tbt = Math.round(jitter(slow ? 520 : 180, 0.2));
  const page = (
    url: string,
    title: string,
    fcp: number,
    lcpMs: number,
    tbtMs: number,
    cls: number,
    score: number,
  ) => ({
    url,
    title,
    score,
    vitals: { fcpMs: fcp, lcpMs, tbtMs, cls },
    parts: [
      { measure: 'fcpMs', value: fcp, score: fcp < 934 ? 0.95 : 0.8, weight: 10 },
      {
        measure: 'lcpMs',
        value: lcpMs,
        score: lcpMs < 1200 ? 0.93 : lcpMs < 2400 ? 0.62 : 0.31,
        weight: 25,
      },
      {
        measure: 'tbtMs',
        value: tbtMs,
        score: tbtMs < 150 ? 0.92 : tbtMs < 350 ? 0.66 : 0.24,
        weight: 30,
      },
      { measure: 'cls', value: cls, score: cls < 0.1 ? 0.98 : 0.6, weight: 25 },
    ],
    checked: 412,
    truncated: false,
  });
  const home = page(
    'https://shop.example.com/',
    'Acme Shop',
    820,
    Math.round(lcp * 0.8),
    Math.round(tbt * 0.7),
    0.02,
    slow ? 61 : 81,
  );
  const cart = page(
    'https://shop.example.com/cart',
    'Your cart',
    900,
    lcp,
    tbt,
    0.12,
    slow ? 44 : 72,
  );
  const js = Math.round(jitter(slow ? 1_150_000 : 880_000, 0.03));
  const bytes = js + 1_250_000 + 140_000 + 96_000 + 61_000 + 38_000;
  const issues = [
    {
      rule: 'image-alt',
      impact: 'critical',
      help: 'An image has no text alternative (alt).',
      count: 4,
      samples: [
        '<img.hero src="/img/winter-sale.jpg">',
        '<img src="/img/badge-free-delivery.svg">',
      ],
      pages: 2,
    },
    {
      rule: 'color-contrast',
      impact: 'serious',
      help: 'Text is hard to read against its background (below 4.5:1).',
      count: 3,
      samples: ['<span.price-was> €49.00', '<p.fine-print> Prices include VAT'],
      pages: 2,
    },
    {
      rule: 'button-name',
      impact: 'critical',
      help: 'A button has no name a screen reader can say.',
      count: 1,
      samples: ['<button.icon-close type="button">'],
      pages: 1,
    },
    {
      rule: 'heading-order',
      impact: 'moderate',
      help: 'A heading level is skipped (for example h2 straight to h4).',
      count: 1,
      samples: ['<h4.summary-title> Order summary'],
      pages: 1,
    },
  ];
  const score = Math.min(home.score, cart.score);
  const budgets = [
    {
      budget: 'page_kb',
      what: 'page weight',
      value: Math.round(bytes / 1024),
      limit: 2560,
      over: bytes > 2560 * 1024,
      text: `page weight ${(bytes / 1048576).toFixed(1)} MB (budget 2.5 MB)`,
    },
    {
      budget: 'js_kb',
      what: 'JavaScript',
      value: Math.round(js / 1024),
      limit: 1000,
      over: js > 1000 * 1024,
      text: `JavaScript ${Math.round(js / 1024)} KB (budget 1000 KB)`,
    },
    {
      budget: 'perf_score',
      what: 'performance score',
      value: score,
      limit: 50,
      over: score < 50,
      text: `performance score ${score} (budget at least 50)`,
    },
  ];
  return {
    form: 'desktop',
    score,
    a11y: { issues, total: 9, serious: 8 },
    weight: {
      bytes,
      requests: 64,
      byType: {
        js: { bytes: js, requests: 17 },
        image: { bytes: 1_250_000, requests: 31 },
        css: { bytes: 140_000, requests: 4 },
        font: { bytes: 96_000, requests: 3 },
        data: { bytes: 61_000, requests: 7 },
        html: { bytes: 38_000, requests: 2 },
      },
      thirdParty: { bytes: 410_000, requests: 12, hosts: 5 },
    },
    budgets,
    over: budgets.filter((b) => b.over).map((b) => b.text),
    pages: [home, cart],
  };
}

/** Dallas's route during the detour: the usual transit network at hop 5 replaced by Telia (AS1299). */
function viaTelia(hops: Hop[]): void {
  const h = hops[4];
  if (!h) return;
  h.ip = '62.115.140.6';
  h.asn = ISP.telia.asn;
  h.org = ISP.telia.org;
  h.rdns = ISP.telia.rdns;
}

/** What a packet capture of a connection that never got an answer reports (the agent's own sentence, see agent/capture.go). */
function lostCapture() {
  return {
    captured: true,
    hosts: ['203.0.113.89'],
    summary: {
      packets: 4,
      syn_sent: 4,
      syn_acks: 0,
      resets_received: 0,
      resets_sent: 0,
      retransmits: 3,
      connections_established: 0,
      verdict:
        '4 connection attempt(s) to 203.0.113.89 were sent (3 of them repeated) and nothing answered: the host is down, or a firewall or router on the way is dropping the traffic.',
    },
  };
}

/** Stores the runs in one transaction, with the details each kind of check reports. */
export async function storeHistory(
  db: Db,
  h: History,
  checkIds: Map<string, string>,
): Promise<void> {
  const { runRows, hopRows, reqRows, stepRows } = h;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const r of runRows) {
      await client.query(
        `INSERT INTO runs (uid, run_id, retry, ts, check_id, agent_uuid, job_id, agent_id, agent_site, test_id, test_name, suite, target, project, status, raw_status,
          error, duration_ms, path_sig, dest_loss_pct, problem_hop, request_count, failed_requests, http_errors, extra)
        VALUES ($1,$1,0,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23::jsonb)`,
        [
          r[0],
          r[1],
          r[2],
          r[3],
          r[4],
          r[5],
          r[6],
          r[7],
          r[8],
          r[9],
          r[10],
          r[11],
          r[12],
          r[13],
          r[14],
          r[15],
          r[16],
          r[17],
          r[18],
          r[19],
          r[20],
          r[21],
          r[22] ? JSON.stringify({ data: r[22] }) : '{}',
        ],
      );
    }
    // detail rows carry their run's team and time (the tables are partitioned on it)
    const of = new Map(
      (
        await client.query<{ uid: string; org_id: string; ts: Date }>(
          'SELECT uid, org_id, ts FROM runs WHERE uid = ANY($1)',
          [runRows.map((r) => r[0])],
        )
      ).rows.map((r) => [r.uid, r]),
    );
    for (const [uid, h, v] of hopRows) {
      await client.query(
        `INSERT INTO hops (run_uid, hop, ip, loss_pct, sent, last_ms, avg_ms, best_ms, worst_ms, stdev_ms, asn, org, rdns, verdict, alts, org_id, ts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          uid,
          h.hop,
          h.ip,
          h.loss_pct,
          h.sent,
          h.last_ms,
          h.avg_ms,
          h.best_ms,
          h.worst_ms,
          h.stdev_ms,
          h.asn ?? null,
          h.org ?? null,
          h.rdns ?? null,
          v,
          h.alts ? JSON.stringify(h.alts) : null,
          of.get(uid)?.org_id,
          of.get(uid)?.ts,
        ],
      );
    }
    for (const [uid, step, ms] of stepRows)
      await client.query(
        'INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,$2,$3,$4,$5)',
        [uid, step, Math.round(ms), of.get(uid)?.org_id, of.get(uid)?.ts],
      );
    for (const [uid, i, r] of reqRows) {
      await client.query(
        `INSERT INTO run_requests (run_uid, seq, step, url, domain, provider, method, status, resource_type, start_ms, dns_ms, connect_ms, ssl_ms, wait_ms, receive_ms, total_ms, bytes, org_id, ts)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
        [
          uid,
          i,
          r.step,
          r.url,
          new URL(r.url).hostname,
          providerFor(new URL(r.url).hostname, 'shop.example.com'),
          r.method,
          r.status,
          r.resourceType,
          r.startMs,
          r.dnsMs,
          r.connectMs,
          r.sslMs,
          r.waitMs,
          r.receiveMs,
          r.totalMs,
          r.bytes,
          of.get(uid)?.org_id,
          of.get(uid)?.ts,
        ],
      );
    }
    await client.query(
      `UPDATE runs SET extra = jsonb_build_object('data', jsonb_build_object('subject','shop.example.com','issuer','DigiCert TLS RSA SHA256 2020 CA1','san',jsonb_build_array('shop.example.com','www.shop.example.com'),
        'not_after',to_char(now() + interval '47 days','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'days_left',47,'tls_version','TLS 1.3','chain_length',3)) WHERE check_id = $1`,
      [checkIds.get('cert-shop')],
    );
    await client.query(
      `UPDATE runs SET extra = jsonb_build_object('data', jsonb_build_object('prefix','203.0.113.0/24','announced',true,
        'origins',jsonb_build_array(jsonb_build_object('asn', CASE WHEN status='failed' THEN 64999 ELSE 20940 END,'holder', CASE WHEN status='failed' THEN 'UNKNOWN-NET' ELSE 'AKAMAI-ASN1' END)),'visibility_pct',96)) WHERE check_id = $1`,
      [checkIds.get('bgp-shop')],
    );
    await client.query(
      `UPDATE runs SET extra = jsonb_build_object('data', jsonb_build_object('status_code',200,'assertions',jsonb_build_array(
        jsonb_build_object('text','status = 200','ok',true),jsonb_build_object('text','time < 800','ok',true),
        jsonb_build_object('text','header content-type contains json','ok',true),jsonb_build_object('text','json $.status = healthy','ok',true)))) WHERE check_id = $1 AND status = 'passed'`,
      [checkIds.get('pricing-api')],
    );
    await client.query(
      `UPDATE runs SET extra = jsonb_build_object('data', jsonb_build_object('record_type','A','resolvers',jsonb_build_array(
        jsonb_build_object('server','8.8.8.8','answers',jsonb_build_array('203.0.113.89'),'ms',31),jsonb_build_object('server','1.1.1.1','answers',jsonb_build_array('203.0.113.89'),'ms',19),
        jsonb_build_object('server','9.9.9.9','answers',jsonb_build_array('203.0.113.89'),'ms',27)))) WHERE check_id = $1`,
      [checkIds.get('shop-dns')],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** Real failure evidence (video, trace, screenshots, Playwright report) captured from an actual Chrome run, attached to the failed browser runs. */
export async function attachEvidence(
  db: Db,
  failedBrowser: string[],
  artifactDir: string,
  assetsDir: string,
): Promise<void> {
  if (fs.existsSync(assetsDir)) {
    for (const uid of failedBrowser) {
      fs.cpSync(assetsDir, path.join(artifactDir, uid), { recursive: true });
      await db.query('UPDATE runs SET report_path = $2 WHERE uid = $1', [
        uid,
        `${uid}/html/index.html`,
      ]);
    }
  }
}
