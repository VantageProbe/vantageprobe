import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runPage } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { assertHas } from './dom';
import { buildConfig } from '../src/checkform';

type Ctx = Awaited<ReturnType<typeof makeApp>>;
const auth = { authorization: 'Bearer syn_testtoken_local' };

async function addCheck(ctx: Ctx, fields: Record<string, string>) {
  const r = await ctx.app.inject({
    method: 'POST',
    url: '/checks',
    headers: { ...ADMIN, ...form },
    payload: enc({
      name: 'X',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '30',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
      ...fields,
    }),
  });
  assert.equal(r.statusCode, 302, r.body);
  return r.headers.location as string;
}

// jobs leased while looking for another check's job are kept, not dropped (dropping left them leased and flaky)
const leased: { job_id: number; check: { slug: string } }[] = [];
async function dispatch(ctx: Ctx, slug: string, result: Record<string, unknown>) {
  await ctx.db.query(
    `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
  );
  await scheduleTick(ctx.db);
  for (let i = 0; i < 10; i++) {
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: auth,
    });
    if (r.statusCode !== 200) break;
    leased.push(r.json());
  }
  const idx = leased.findIndex((j) => j.check.slug === slug);
  const job = idx >= 0 ? leased.splice(idx, 1)[0] : null;
  assert.ok(job, 'job for ' + slug);
  const post = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/agent/results',
    headers: auth,
    payload: {
      job_id: job.job_id,
      status: 'passed',
      started_at: new Date().toISOString(),
      duration_ms: 9000,
      ...result,
    },
  });
  assert.equal(post.statusCode, 200, post.body);
  return `job-${job.job_id}`;
}

const hop = (n: number, ip: string | null, loss: number, avg = 5) => ({
  hop: n,
  ip,
  loss_pct: loss,
  sent: 10,
  last_ms: avg,
  avg_ms: avg,
  best_ms: avg - 1,
  worst_ms: avg + 4,
  stdev_ms: 1,
});

describe('traceroute checks', () => {
  let ctx: Ctx;
  let checkUrl = '';
  before(async () => {
    ctx = await makeApp();
    checkUrl = await addCheck(ctx, {
      name: 'Path to 8.8.8.8',
      slug: 'path',
      type: 'traceroute',
      target: '8.8.8.8',
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps the name an agent found for a private router, and ignores one sent for a public address', async () => {
    const uid = await dispatch(ctx, 'path', {
      data: {
        hops: [
          { ...hop(1, '192.168.1.1', 0, 1), rdns: 'gw.office.example.' },
          { ...hop(2, '203.0.113.1', 0, 8), rdns: 'invented.example' },
          { ...hop(3, '10.0.0.9', 0, 9), rdns: '<script>x</script>' },
          hop(4, '8.8.8.8', 0, 15),
        ],
      },
    });
    const hops = (
      await ctx.db.query('SELECT hop, rdns FROM hops WHERE run_uid = $1 ORDER BY hop', [uid])
    ).rows;
    assert.equal(hops[0].rdns, 'gw.office.example');
    assert.equal(
      hops[1].rdns,
      'core1.isp-a.example',
      'a public address is named by the control plane',
    );
    assert.equal(hops[2].rdns, null, 'a name that is not a host name is dropped');
  });

  it('labels hops with ASN, owner and reverse DNS and ignores ICMP rate limiting', async () => {
    const uid = await dispatch(ctx, 'path', {
      data: {
        hops: [
          hop(1, '192.168.1.1', 0, 1),
          hop(2, '203.0.113.1', 40, 8),
          hop(3, '198.51.100.7', 0, 12),
          hop(4, '8.8.8.8', 0, 15),
        ],
      },
    });
    const run = (
      await ctx.db.query(
        'SELECT status, error, dest_loss_pct, problem_hop, path_sig FROM runs WHERE uid = $1',
        [uid],
      )
    ).rows[0];
    assert.equal(run.status, 'passed');
    assert.equal(run.dest_loss_pct, 0);
    assert.equal(run.problem_hop, null);
    assert.ok(run.path_sig);
    const hops = (
      await ctx.db.query(
        'SELECT hop, ip, asn, org, rdns, verdict FROM hops WHERE run_uid = $1 ORDER BY hop',
        [uid],
      )
    ).rows;
    assert.equal(hops[0].org, 'private');
    assert.equal(hops[1].asn, 64500);
    assert.equal(hops[1].org, 'TEST-NET-64500, ZZ');
    assert.equal(hops[1].rdns, 'core1.isp-a.example');
    assert.equal(hops[1].verdict, 'ignored');
    assert.equal(hops[2].rdns, 'edge7.transit-b.example');
    assert.equal(hops[3].asn, null, '8.8.8.8 is unknown to the fake resolver');
    // cached for next time
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM ip_info WHERE ip = '203.0.113.1'`))
        .rows[0].n,
      1,
    );
  });

  it('adds what the agent knows against its own probes to a failed path', async () => {
    const uid = await dispatch(ctx, 'path', {
      data: {
        hops: [hop(1, '192.168.1.1', 0), hop(2, null, 100), hop(3, '8.8.8.8', 80)],
        path_note: 'this agent runs in a rootless container with user-mode networking',
      },
    });
    const run = (await ctx.db.query('SELECT status, error FROM runs WHERE uid = $1', [uid]))
      .rows[0];
    assert.equal(run.status, 'failed');
    assert.match(
      run.error,
      /80% loss at the destination.*\(this agent runs in a rootless container/,
    );
  });

  it('fails the run when loss persists to the destination, and records the problem hop', async () => {
    const uid = await dispatch(ctx, 'path', {
      data: {
        hops: [
          hop(1, '192.168.1.1', 0),
          hop(2, '203.0.113.1', 40),
          hop(3, '198.51.100.7', 35),
          hop(4, '8.8.8.8', 30),
        ],
      },
    });
    const run = (
      await ctx.db.query(
        'SELECT status, error, dest_loss_pct, problem_hop FROM runs WHERE uid = $1',
        [uid],
      )
    ).rows[0];
    assert.equal(run.status, 'failed');
    assert.match(run.error, /30% loss at the destination, starting at hop 2/);
    assert.equal(run.problem_hop, 2);
    const v = (
      await ctx.db.query('SELECT verdict FROM hops WHERE run_uid = $1 ORDER BY hop', [uid])
    ).rows.map((r) => r.verdict);
    assert.deepEqual(v, ['ok', 'problem', 'problem', 'problem']);
  });

  it('fails when the destination is unreachable', async () => {
    const uid = await dispatch(ctx, 'path', {
      data: { hops: [hop(1, '192.168.1.1', 0), hop(2, null, 100)] },
    });
    const run = (await ctx.db.query('SELECT status, error FROM runs WHERE uid = $1', [uid]))
      .rows[0];
    assert.equal(run.status, 'failed');
    assert.match(run.error, /not reached/);
  });

  it('honours the per-check loss threshold', async () => {
    const url = await addCheck(ctx, {
      name: 'Strict',
      slug: 'strict',
      type: 'traceroute',
      target: '8.8.4.4',
      cfg_loss_threshold: '5',
    });
    assert.ok(url);
    const uid = await dispatch(ctx, 'strict', {
      data: { hops: [hop(1, '192.168.1.1', 0), hop(2, '8.8.4.4', 8)] },
    });
    assert.equal(
      (await ctx.db.query('SELECT status FROM runs WHERE uid = $1', [uid])).rows[0].status,
      'failed',
    );
  });

  it('detects a change of AS path and shows it on the check page', async () => {
    await dispatch(ctx, 'path', {
      data: { hops: [hop(1, '192.168.1.1', 0), hop(2, '203.0.113.1', 0), hop(3, '8.8.8.8', 0)] },
    });
    await dispatch(ctx, 'path', {
      data: { hops: [hop(1, '192.168.1.1', 0), hop(2, '198.51.100.7', 0), hop(3, '8.8.8.8', 0)] },
    });
    const page = await ctx.app.inject({ method: 'GET', url: checkUrl, headers: ADMIN });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Path changes/);
    assert.match(page.body, /different AS path/);
  });

  it('renders the path diagram and hop table, and exports evidence for an ISP ticket', async () => {
    const uid = (await ctx.db.query(`SELECT uid FROM runs WHERE problem_hop = 2 LIMIT 1`)).rows[0]
      .uid;
    const page = await runPage(ctx.app, uid);
    assert.equal(page.statusCode, 200);
    assertHas(page.body, 'svg');
    assert.match(page.body, /AS64500/);
    assert.match(page.body, /core1\.isp-a\.example/);
    assert.match(page.body, /badge bad">Problem/);
    const ev = await ctx.app.inject({
      method: 'GET',
      url: `/runs/${uid}/evidence.md`,
      headers: ADMIN,
    });
    assert.equal(ev.statusCode, 200);
    assert.match(
      String(ev.headers['content-disposition']),
      /attachment; filename="evidence-job-\d+\.md"/,
    );
    assert.match(
      ev.body,
      /\| 2 \| 203\.0\.113\.1 \| AS64500 TEST-NET-64500, ZZ \| core1\.isp-a\.example \| 40% /,
    );
    assert.match(ev.body, /Loss starts at hop 2/);
    assert.match(ev.body, /Details: http:\/\/cp\.test\/runs\/job-/);
  });

  it('says in the evidence when the path was measured, and why there is none', async () => {
    await addCheck(ctx, { name: 'Late', slug: 'late' });
    const evidence = async (result: Record<string, unknown>) => {
      const uid = await dispatch(ctx, 'late', result);
      return (await ctx.app.inject({ url: `/runs/${uid}/evidence.md`, headers: ADMIN })).body;
    };
    const path_measured_at = '2026-12-01T10:00:00.000Z';
    assert.match(
      await evidence({ data: { hops: [{ hop: 1, ip: '203.0.113.1' }], path_measured_at } }),
      /## Traceroute\n\nMeasured \(UTC\): 2026-12-01T10:00:00\.000Z\n\n\| Hop \|/,
    );
    assert.match(
      await evidence({ path_pending: true }),
      /## Traceroute\n\nThe network path of this run is still being measured\.\n/,
    );
    assert.match(
      await evidence({ data: { path_note: 'the name does not resolve' } }),
      /## Traceroute\n\nThe name does not resolve/,
    );
    assert.doesNotMatch(await evidence({}), /Traceroute/);
  });
});

describe('waterfall', () => {
  it('stores request timings with providers and renders them', async () => {
    const ctx = await makeApp();
    try {
      await ctx.db.query('UPDATE agents SET browser = true');
      await addCheck(ctx, {
        name: 'Shop',
        slug: 'shop',
        type: 'browser',
        target: 'https://shop.example.com',
        cfg_spec: 'a.spec.ts',
      });
      const reqs = [
        {
          step: '0010',
          url: 'https://shop.example.com/product/1',
          method: 'GET',
          status: 200,
          resourceType: 'document',
          startMs: 0,
          dnsMs: 5,
          connectMs: 20,
          sslMs: 30,
          waitMs: 120,
          receiveMs: 40,
          totalMs: 215,
          bytes: 52000,
        },
        {
          step: '0010',
          url: 'https://d111.cloudfront.net/app.js',
          method: 'GET',
          status: 200,
          resourceType: 'script',
          startMs: 230,
          waitMs: 80,
          receiveMs: 150,
          totalMs: 230,
          bytes: 410000,
        },
        {
          step: '0010',
          url: 'https://www.googletagmanager.com/gtm.js',
          method: 'GET',
          status: 200,
          resourceType: 'script',
          startMs: 240,
          waitMs: 60,
          receiveMs: 30,
          totalMs: 90,
          bytes: 90000,
        },
      ];
      const uid = await dispatch(ctx, 'shop', {
        requests: reqs,
        steps: { '0010 Application URL': 400 },
      });
      const rows = (
        await ctx.db.query(
          'SELECT domain, provider FROM run_requests WHERE run_uid = $1 ORDER BY seq',
          [uid],
        )
      ).rows;
      assert.deepEqual(
        rows.map((r) => r.provider),
        ['Origin', 'Amazon CloudFront', 'Google'],
      );
      const page = await runPage(ctx.app, uid);
      assert.match(page.body, /Waterfall/);
      assert.match(page.body, /By provider/);
      assert.match(page.body, /Amazon CloudFront/);
      assert.match(page.body, /class="wf"/, 'the no-script fallback draws a bar for each request');
      assert.match(page.body, /By domain/);
    } finally {
      await ctx.close();
    }
  });

  it('keeps requests up to the configured cap', async () => {
    const ctx = await makeApp();
    try {
      await ctx.db.query('UPDATE agents SET browser = true');
      await addCheck(ctx, {
        name: 'Many',
        slug: 'many',
        type: 'browser',
        target: 'https://x.test',
        cfg_spec: 'a.spec.ts',
      });
      const reqs = Array.from({ length: 4000 }, (_, i) => ({
        url: `https://x.test/${i}`,
        method: 'GET',
        status: 200,
        startMs: i,
        totalMs: 1,
      }));
      const uid = await dispatch(ctx, 'many', { requests: reqs });
      assert.equal(
        (
          await ctx.db.query('SELECT count(*)::int AS n FROM run_requests WHERE run_uid = $1', [
            uid,
          ])
        ).rows[0].n,
        ctx.cfg.maxRequestsPerRun,
      );
    } finally {
      await ctx.close();
    }
  });
});

describe('traceroute over several flows', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp();
    await addCheck(ctx, {
      name: 'Multi',
      slug: 'multi',
      type: 'traceroute',
      target: 'app.example.com',
      cfg_protocol: 'tcp',
      cfg_flows: '4',
      cfg_broken_set: '1',
      cfg_fail_on_broken_path: 'on',
    });
    await addCheck(ctx, {
      name: 'Multi lenient',
      slug: 'multi-lenient',
      type: 'traceroute',
      target: 'app.example.com',
      cfg_protocol: 'tcp',
      cfg_flows: '4',
      cfg_broken_set: '1',
    });
  });
  after(async () => {
    await ctx.close();
  });

  const alts = (...a: [string, number, number?][]) =>
    a.map(([ip, flows, loss]) => ({ ip, flows, loss_pct: loss ?? 0, avg_ms: 6 }));
  const hopsWithBranch = () => [
    { ...hop(1, '192.168.1.1', 0, 1) },
    { ...hop(2, '203.0.113.1', 0, 6), alts: alts(['203.0.113.1', 3], ['203.0.113.2', 1]) },
    { ...hop(3, '198.51.100.7', 0, 12) },
  ];
  const route = (ips: (string | null)[], flows: number, reached: boolean) => ({
    flows,
    ips,
    reached,
    loss_pct: reached ? 0 : 100,
    avg_ms: reached ? 12 : 0,
  });
  const broken = {
    flows: 4,
    failed: 0,
    diverged: true,
    broken: 1,
    paths: [
      route(['192.168.1.1', '203.0.113.1', '198.51.100.7'], 3, true),
      route(['192.168.1.1', '203.0.113.2', null], 1, false),
    ],
  };

  it('keeps the routers of a split hop, names the one that fails, and fails the check', async () => {
    const uid = await dispatch(ctx, 'multi', {
      data: { hops: hopsWithBranch(), multipath: broken },
    });
    const run = (await ctx.db.query('SELECT status, error, extra FROM runs WHERE uid = $1', [uid]))
      .rows[0];
    assert.equal(run.status, 'failed');
    assert.match(
      run.error,
      /1 of 4 paths? does not reach the destination.*hop 2, through 203\.0\.113\.2/,
    );
    assert.equal(run.extra.data.multipath.broken, 1);
    const stored = (
      await ctx.db.query('SELECT hop, alts FROM hops WHERE run_uid = $1 ORDER BY hop', [uid])
    ).rows;
    assert.equal(stored[0].alts, null);
    assert.equal(stored[2].alts, null);
    assert.deepEqual(
      stored[1].alts.map((a: { ip: string; flows: number }) => [a.ip, a.flows]),
      [
        ['203.0.113.1', 3],
        ['203.0.113.2', 1],
      ],
    );
    assert.ok('org' in stored[1].alts[0], 'each router is looked up like any hop');
    const page = await runPage(ctx.app, uid);
    assert.match(page.body, /branches/);
    assert.match(page.body, /×2|!/);
    assert.match(page.body, /answered on 1 flow/);
  });

  it('does not trust the agent about which flows failed, and can be told not to fail the run', async () => {
    const lying = { ...broken, broken: 0, diverged: false }; // the routes still say one flow never arrived
    const uid = await dispatch(ctx, 'multi', {
      data: { hops: hopsWithBranch(), multipath: lying },
    });
    assert.equal(
      (await ctx.db.query('SELECT status FROM runs WHERE uid = $1', [uid])).rows[0].status,
      'failed',
    );
    const lenient = await dispatch(ctx, 'multi-lenient', {
      data: { hops: hopsWithBranch(), multipath: broken },
    });
    const r = (await ctx.db.query('SELECT status, extra FROM runs WHERE uid = $1', [lenient]))
      .rows[0];
    assert.equal(r.status, 'passed');
    assert.equal(r.extra.data.multipath.broken, 1, 'still recorded and drawn');
  });

  it('passes when every route arrives, and cleans up what an agent sends', async () => {
    const fine = {
      flows: 4,
      paths: [
        route(['192.168.1.1', '203.0.113.1', '198.51.100.7'], 3, true),
        route(['192.168.1.1', '203.0.113.2', '198.51.100.7'], 1, true),
      ],
    };
    const hops = hopsWithBranch();
    (hops[1] as { alts: unknown }).alts = [
      ...alts(['203.0.113.1', 3], ['203.0.113.2', 1]),
      { ip: 12345, flows: 'x' },
      { ip: 'x'.repeat(200), flows: 1 },
      ...Array.from({ length: 40 }, (_, i) => ({
        ip: `203.0.113.${i + 10}`,
        flows: 1,
        loss_pct: 0,
        avg_ms: 1,
      })),
    ];
    const uid = await dispatch(ctx, 'multi', { data: { hops, multipath: fine } });
    const run = (await ctx.db.query('SELECT status, extra FROM runs WHERE uid = $1', [uid]))
      .rows[0];
    assert.equal(run.status, 'passed');
    assert.equal(run.extra.data.multipath.diverged, true);
    const a = (await ctx.db.query('SELECT alts FROM hops WHERE run_uid = $1 AND hop = 2', [uid]))
      .rows[0].alts;
    assert.ok(
      a.length <= 16 &&
        a.every((x: { ip: string }) => typeof x.ip === 'string' && x.ip.length <= 64),
    );
  });

  it('refuses several flows over icmp and out-of-range counts', async () => {
    const post = (f: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url: '/checks',
        headers: { ...ADMIN, ...form },
        payload: enc({
          name: 'Bad',
          type: 'traceroute',
          target: 'x.example.com',
          interval_seconds: '60',
          timeout_seconds: '60',
          enabled: 'on',
          all_agents: 'on',
          ...f,
        }),
      });
    const icmp = await post({ cfg_protocol: 'icmp', cfg_flows: '4' });
    assert.equal(icmp.statusCode, 400);
    assert.match(icmp.body, /tcp or udp/);
    assert.equal((await post({ cfg_protocol: 'tcp', cfg_flows: '40' })).statusCode, 400);
    assert.equal((await post({ cfg_protocol: 'tcp', cfg_flows: '2.5' })).statusCode, 400);
    assert.equal((await post({ cfg_protocol: 'icmp', cfg_flows: '1' })).statusCode, 302);
  });

  it('keeps a path MTU reading, asks for one from the form, and cleans what an agent sends', async () => {
    const loc = await addCheck(ctx, {
      name: 'Mtu',
      slug: 'mtu',
      type: 'traceroute',
      target: 'app.example.com',
      cfg_protocol: 'tcp',
      cfg_flows: '1',
      cfg_mtu: 'on',
      cfg_broken_set: '1',
      cfg_fail_on_broken_path: 'on',
    });
    const cfg = (await ctx.db.query(`SELECT config FROM checks WHERE slug = 'mtu'`)).rows[0].config;
    assert.equal(cfg.mtu, true);
    assert.equal(cfg.flows, 1, 'one flow is kept: it is how a single flow is asked for');
    const uid = await dispatch(ctx, 'mtu', {
      data: { hops: hopsWithBranch(), mtu: { bytes: 1400, probes: 11, silent: true, hint: 7 } },
    });
    const run = (await ctx.db.query('SELECT status, extra FROM runs WHERE uid = $1', [uid]))
      .rows[0];
    assert.equal(run.status, 'passed', 'a smaller MTU does not fail the run by itself');
    assert.deepEqual(run.extra.data.mtu, { bytes: 1400, probes: 11, silent: true });
    const page = await runPage(ctx.app, uid);
    assert.match(page.body, /path MTU, larger packets dropped silently/);
    assert.match(page.body, /dropped without a reply/);
    const junk = await dispatch(ctx, 'mtu', {
      data: { hops: hopsWithBranch(), mtu: { bytes: 'huge' } },
    });
    assert.equal(
      (await ctx.db.query('SELECT extra FROM runs WHERE uid = $1', [junk])).rows[0].extra.data
        .mtu ?? null,
      null,
    );
    assert.ok(loc.startsWith('/checks/'));
  });
});

describe('what a traceroute check reports and what it may not exceed', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp();
    await addCheck(ctx, {
      name: 'Short only',
      slug: 'short-only',
      type: 'traceroute',
      target: '8.8.8.8',
      cfg_fail_hops_over: '3',
    });
    await addCheck(ctx, {
      name: 'Fast only',
      slug: 'fast-only',
      type: 'traceroute',
      target: '8.8.8.8',
      cfg_fail_latency_over_ms: '10',
    });
    await addCheck(ctx, { name: 'Open', slug: 'open', type: 'traceroute', target: '8.8.8.8' });
    await addCheck(ctx, {
      name: 'No names',
      slug: 'no-names',
      type: 'traceroute',
      target: '8.8.8.8',
      cfg_rdns_set: '1',
    });
  });
  after(async () => {
    await ctx.close();
  });
  const path = (last: number, avg = 5) => [
    hop(1, '192.168.1.1', 0, 1),
    hop(2, '203.0.113.1', 0, 8),
    hop(3, '198.51.100.7', 0, 12),
    hop(last, '8.8.8.8', 0, avg),
  ];
  const row = async (uid: string) =>
    (await ctx.db.query('SELECT status, error, extra FROM runs WHERE uid = $1', [uid])).rows[0];

  it('records whether the destination was reached, at which hop, and what its name resolved to', async () => {
    const reached = await row(
      await dispatch(ctx, 'open', { data: { hops: path(4), resolved_ip: '8.8.8.8' } }),
    );
    assert.equal(reached.status, 'passed');
    assert.equal(reached.extra.data.destination_reached, true);
    assert.equal(reached.extra.data.hop_count, 4);
    assert.equal(reached.extra.data.resolved_ip, '8.8.8.8');
    const lost = await row(
      await dispatch(ctx, 'open', {
        data: { hops: [hop(1, '192.168.1.1', 0), hop(2, null, 100)] },
      }),
    );
    assert.equal(lost.status, 'failed');
    assert.equal(lost.extra.data.destination_reached, false);
    assert.equal(lost.extra.data.hop_count, undefined);
  });

  it('fails a path longer than the limit and says so, and passes one within it', async () => {
    const long = await row(await dispatch(ctx, 'short-only', { data: { hops: path(4) } }));
    assert.equal(long.status, 'failed');
    assert.equal(long.error, 'the path is 4 hops, more than the 3 allowed');
    const ok = await row(
      await dispatch(ctx, 'short-only', {
        data: { hops: [hop(1, '192.168.1.1', 0), hop(2, '203.0.113.1', 0), hop(3, '8.8.8.8', 0)] },
      }),
    );
    assert.equal(ok.status, 'passed');
  });

  it('fails a destination that answers slower than the limit', async () => {
    const slow = await row(await dispatch(ctx, 'fast-only', { data: { hops: path(4, 25) } }));
    assert.equal(slow.status, 'failed');
    assert.match(slow.error, /answers in 25 ms on average, over the 10 ms allowed/);
    assert.equal(
      (await row(await dispatch(ctx, 'fast-only', { data: { hops: path(4, 6) } }))).status,
      'passed',
    );
  });

  it('keeps the country each router is registered in, and leaves the names out when asked to', async () => {
    const uid = await dispatch(ctx, 'open', { data: { hops: path(4) } });
    const hops = (
      await ctx.db.query('SELECT hop, country, rdns FROM hops WHERE run_uid = $1 ORDER BY hop', [
        uid,
      ])
    ).rows;
    assert.equal(hops[1].country, 'ZZ');
    assert.equal(hops[1].rdns, 'core1.isp-a.example');
    assert.equal(hops[3].country, null, 'an address nobody has information about');
    const bare = await dispatch(ctx, 'no-names', { data: { hops: path(4) } });
    const rows = (
      await ctx.db.query('SELECT hop, asn, rdns FROM hops WHERE run_uid = $1 ORDER BY hop', [bare])
    ).rows;
    assert.equal(rows[1].asn, 64500, 'the network is still named');
    assert.deepEqual(
      rows.map((r) => r.rdns),
      [null, null, null, null],
      'no router has a name, even one found before for another check',
    );
    assert.equal(
      (await ctx.db.query(`SELECT config->>'rdns' AS v FROM checks WHERE slug = 'no-names'`))
        .rows[0].v,
      'false',
    );
  });

  it('draws the country of a router in its detail, by name', async () => {
    const uid = await dispatch(ctx, 'open', { data: { hops: path(4) } });
    const page = (await runPage(ctx.app, uid)).body;
    assert.match(page, /Country/);
  });
});

describe('the traceroute form', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const get = async (url: string) =>
    (await ctx.app.inject({ method: 'GET', url, headers: ADMIN })).body;
  const selected = (html: string) =>
    /<select name="cfg_protocol">.*?<\/select>/s
      .exec(html)?.[0]
      .match(/<option value="(\w+)" selected/)?.[1];

  it('starts a new check on TCP, which gets through where pings and UDP do not, and keeps ICMP on a check made before that', async () => {
    assert.equal(selected(await get('/checks/new')), 'tcp');
    const url = await addCheck(ctx, {
      name: 'Old',
      slug: 'old',
      type: 'traceroute',
      target: '8.8.8.8',
    });
    const id = url.split('/').pop();
    // saved without a protocol (as every check was before the form had a list): editing it must not change what it does
    await ctx.db.query(`UPDATE checks SET config = config - 'protocol' WHERE id = $1`, [id]);
    assert.equal(selected(await get(`/checks/${id}/edit`)), 'icmp');
  });

  it('takes SCTP and a stop-at hop, and refuses limits out of range', async () => {
    const ok = await addCheck(ctx, {
      name: 'Sctp',
      slug: 'sctp',
      type: 'traceroute',
      target: '10.0.0.9',
      cfg_protocol: 'sctp',
      cfg_port: '33434',
      cfg_max_ttl: '20',
      cfg_fail_hops_over: '12',
      cfg_fail_latency_over_ms: '150',
    });
    assert.ok(ok);
    const cfg = (await ctx.db.query(`SELECT config FROM checks WHERE slug = 'sctp'`)).rows[0]
      .config;
    assert.equal(cfg.protocol, 'sctp');
    assert.equal(cfg.max_ttl, 20);
    assert.equal(cfg.fail_hops_over, 12);
    assert.equal(cfg.fail_latency_over_ms, 150);
    for (const bad of [
      { cfg_max_ttl: '2' },
      { cfg_max_ttl: '99' },
      { cfg_fail_hops_over: '0' },
      { cfg_fail_latency_over_ms: '1.5' },
      { cfg_protocol: 'carrier-pigeon' },
    ] as Record<string, string>[]) {
      const r = await ctx.app.inject({
        method: 'POST',
        url: '/checks',
        headers: { ...ADMIN, ...form },
        payload: enc({
          name: 'Bad',
          slug: 'bad',
          type: 'traceroute',
          target: '8.8.8.8',
          interval_seconds: '30',
          timeout_seconds: '60',
          enabled: 'on',
          all_agents: 'on',
          ...bad,
        }),
      });
      assert.equal(r.statusCode, 400, JSON.stringify(bad));
    }
  });
});

describe('the flows of a traceroute check as the form sends them', () => {
  it('leaves flows out when the field is blank, so the agent uses its default of three over tcp', () => {
    assert.equal('flows' in buildConfig('traceroute', { cfg_protocol: 'tcp' }), false);
    assert.equal(
      'flows' in buildConfig('traceroute', { cfg_protocol: 'tcp', cfg_flows: '' }),
      false,
    );
  });

  it('keeps a number that was typed, one included, since one is the way to ask for a single flow', () => {
    assert.equal(buildConfig('traceroute', { cfg_protocol: 'tcp', cfg_flows: '1' }).flows, 1);
    assert.equal(buildConfig('traceroute', { cfg_protocol: 'udp', cfg_flows: '5' }).flows, 5);
  });
});
