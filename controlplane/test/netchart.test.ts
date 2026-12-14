import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { checkSeriesMulti, parseMetrics } from '../src/chartdata';
import { netOptions, netSeen } from '../src/netmeasures';
import { assertHas, assertLacks } from './dom';

const hop = (n: number, ip: string, loss: number) => ({
  hop: n,
  ip,
  loss_pct: loss,
  sent: 10,
  avg_ms: 5 * n,
  last_ms: 5 * n,
});

describe('network measures on the Network tab chart', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  const win = () => [new Date(Date.now() - 3600_000), new Date(Date.now() + 60_000)] as const;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Site',
      slug: 'site',
      type: 'http',
      target: 'https://site.example.com',
      interval_seconds: '60',
    });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    orgId = (await ctx.db.query('SELECT org_id FROM checks')).rows[0].org_id;
    await runCheck(ctx, 'site', {
      data: {
        hops: [hop(1, '10.0.0.1', 0), hop(2, '8.8.8.8', 0)],
        jitter_ms: 2,
        proxy: { used: true, address: 'px:3128', loss_pct: 4, avg_ms: 11, jitter_ms: 1 },
      },
    });
    // a failed run still has its loss: that is the run in which it matters
    await runCheck(ctx, 'site', {
      status: 'failed',
      error: 'timed out',
      data: { hops: [hop(1, '10.0.0.1', 0), hop(2, '8.8.8.8', 60)], jitter_ms: 9, hop_count: 7 },
    });
  });
  after(async () => {
    await ctx.close();
  });

  it('accepts only the network measures it knows', () => {
    assert.deepEqual(parseMetrics(['net:loss', 'proxy:loss', 'net:bogus']), [
      'net:loss',
      'proxy:loss',
    ]);
  });

  it('draws destination loss, including the failed run, and the proxy loss only where there was a proxy', async () => {
    const [from, to] = win();
    const loss = await checkSeriesMulti(ctx.db, orgId, checkId, from, to, ['net:loss']);
    assert.equal(loss.unit, 'pct');
    assert.deepEqual(loss.series[0].points.map((p) => p[1]).sort(), [0, 60]);
    const px = await checkSeriesMulti(ctx.db, orgId, checkId, from, to, ['proxy:loss']);
    assert.deepEqual(
      px.series[0].points.map((p) => p[1]),
      [4],
    );
    const both = await checkSeriesMulti(ctx.db, orgId, checkId, from, to, [
      'net:loss',
      'proxy:loss',
    ]);
    assert.equal(both.unit, 'pct');
    assert.equal(both.series.length, 2);
  });

  it('draws jitter and hop counts in their own units', async () => {
    const [from, to] = win();
    assert.equal(
      (await checkSeriesMulti(ctx.db, orgId, checkId, from, to, ['net:jitter'])).unit,
      'ms',
    );
    assert.equal(
      (await checkSeriesMulti(ctx.db, orgId, checkId, from, to, ['net:hops'])).unit,
      'count',
    );
  });

  it('offers the proxy measures only when runs went through one, with loss first', async () => {
    const via = netOptions(await netSeen(ctx.db, orgId, checkId));
    assert.deepEqual(via.defaults, ['net:loss', 'proxy:loss']);
    assert.ok(via.options.some((o) => o.value === 'proxy:latency'));
    const none = {
      path: true,
      jitter: false,
      hops: false,
      proxy: false,
      proxyLatency: false,
      proxyJitter: false,
      tcp: false,
    };
    assert.deepEqual(netOptions(none).defaults, ['net:loss']);
    assert.ok(!netOptions(none).options.some((o) => o.value.startsWith('proxy:')));
    assert.deepEqual(netOptions({ ...none, path: false }).defaults, ['total']);
  });

  it('has the network measures in the picker of the Network tab chart, apart from the time chart of Performance', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assertHas(page, '#txmetric [value="total"][selected]');
    assertLacks(page, '#txmetric [value="net:loss"]', undefined, 'Performance keeps to the time');
    assertHas(page, '[data-panel="network"] #netmetric [value="net:loss"][selected]'); // the network opens on loss
    assertHas(page, '#netmetric [value="proxy:loss"]');
    assertHas(page, '[data-metric="netmetric"]');
    assertHas(page, '[data-metric="txmetric"]');
  });

  it('draws several measures for one place, and one measure for every place', async () => {
    const [from, to] = win();
    // a second place with the same runs, one of them failed
    const cols = (
      await ctx.db.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'runs' AND column_name NOT IN ('uid', 'agent_id') AND is_generated = 'NEVER'`,
      )
    ).rows.map((r) => `"${r.column_name}"`);
    await ctx.db.query(
      `INSERT INTO runs (uid, agent_id, ${cols.join(', ')}) SELECT uid || '-b', 'second-place', ${cols.join(', ')} FROM runs WHERE check_id = $1`,
      [checkId],
    );
    const mine = (
      await ctx.db.query(
        'SELECT agent_id FROM runs WHERE check_id = $1 AND agent_id <> $2 LIMIT 1',
        [checkId, 'second-place'],
      )
    ).rows[0].agent_id;
    const all = await checkSeriesMulti(ctx.db, orgId, checkId, from, to, [
      'net:loss',
      'proxy:loss',
    ]);
    assert.ok(all.series.length > 2, 'without a place, every line of every place');
    const one = await checkSeriesMulti(
      ctx.db,
      orgId,
      checkId,
      from,
      to,
      ['net:loss', 'proxy:loss'],
      mine,
    );
    assert.equal(one.agent, mine);
    assert.equal(one.series.length, 2, 'one line per measure, from the one place');
    assert.ok(one.series.every((s) => !s.label.includes('second-place')));
    assert.equal(one.marks.length, 1, 'only that place’s failed run is marked');
    const compare = await checkSeriesMulti(ctx.db, orgId, checkId, from, to, ['net:loss'], mine);
    assert.equal(compare.series.length, 2, 'one measure is drawn for every place, to compare them');
    assert.equal(compare.agent, undefined);
    const page = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}?agent=${mine}`,
        headers: ADMIN,
      })
    ).body;
    assertHas(page, `[data-metric="txmetric"][data-agent="${mine}"]`);
    assert.match(page, new RegExp(`Every measure from ${mine}\\.`));
  });

  it('charts the TCP counters of the check’s connection, and shows them all on the Network tab', async () => {
    await runCheck(ctx, 'site', {
      data: {
        server_banner: 'nginx',
        tcp: {
          rtt_ms: 12.5,
          rtt_var_ms: 1.5,
          min_rtt_ms: 9.8,
          retransmits: 3,
          retransmit_pct: 2.5,
          segments_out: 120,
          segments_in: 90,
          out_of_order: 1,
          duplicate_acks: 0,
          cwnd: 10,
          mss: 1448,
        },
      },
    });
    const seen = await netSeen(ctx.db, orgId, checkId);
    assert.equal(seen.tcp, true);
    const opts = netOptions(seen).options.map((o) => o.value);
    for (const m of ['tcp:retrans_pct', 'tcp:retrans', 'tcp:rtt', 'tcp:ooo'])
      assert.ok(opts.includes(m as never), m);
    assert.deepEqual(parseMetrics(['tcp:retrans_pct']), ['tcp:retrans_pct']);
    const to = new Date(Date.now() + 60_000);
    const spec = await checkSeriesMulti(
      ctx.db,
      orgId,
      checkId,
      new Date(to.getTime() - 3600_000),
      to,
      ['tcp:retrans'],
    );
    const pts = JSON.stringify(spec);
    assert.match(pts, /,3,|\[\d+,3[,\]]/, 'the run’s three resent segments are on the chart');
    const page = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN })
    ).body;
    assertHas(page, '#netmetric [value="tcp:retrans_pct"]');
    assert.match(page, /Smallest round trip seen/);
    assert.match(page, /Congestion window/);
    assert.match(
      page,
      /TCP counters \(round trip, segments sent again, out of order\) are on the <b>Network<\/b> tab/,
    );
  });

  it('serves the series over the API for the picker', async () => {
    const [from, to] = win();
    const r = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/series?from=${from.toISOString()}&to=${to.toISOString()}&metric=net:loss&metric=proxy:loss`,
      headers: ADMIN,
    });
    assert.equal(r.statusCode, 200, r.body.slice(0, 200));
    assert.equal(r.json().unit, 'pct');
  });
});
