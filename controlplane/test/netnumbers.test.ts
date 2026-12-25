import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { checkSeriesMulti, type Metric } from '../src/chartdata';
import { asSystem } from '../src/db';
import { parseQuery, runQuery } from '../src/explore';
import { netSeen } from '../src/netmeasures';

const hop = (n: number, ip: string, loss: number) => ({ hop: n, ip, loss_pct: loss, sent: 10 });
const proxy = (o: object) => ({ used: true, address: 'proxy.test:3128', sent: 10, ...o });

// The charts, Explore and Prometheus read what a run measured of the network in one place.
describe('the numbers of the network', () => {
  let ctx: TestCtx;
  let org: string;
  const checks: Record<string, string> = {};
  /** The numbers of a check's runs on the chart, and their average as Explore gives it. */
  const chart = async (slug: string, metric: string) => {
    const [from, to] = [new Date(Date.now() - 3600_000), new Date(Date.now() + 60_000)];
    const s = await checkSeriesMulti(ctx.db, org, checks[slug], from, to, [metric as Metric]);
    return (s.series[0]?.points ?? []).map((p) => p[1]);
  };
  const explore = async (slug: string, measure: string) => {
    const query = parseQuery({ measure, stat: 'avg', range: '1h', check: slug });
    return (await asSystem(() => runQuery(ctx.db, org, query))).total.value;
  };
  /** The gauges of a check, by what they are called after vantageprobe_check_. */
  const gauges = async (slug: string) => {
    const { body } = await ctx.app.inject({
      url: '/metrics',
      headers: { authorization: 'Bearer metrics-token-0123456789' },
    });
    const of = new RegExp(
      `^vantageprobe_check_(\\w+)\\{[^}]*check="${slug}"[^}]*\\} (\\S+)$`,
      'gm',
    );
    return Object.fromEntries(
      [...body.matchAll(of)]
        .filter(([, name]) => /^(path|packet|proxy)_/.test(name))
        .map(([, name, value]) => [name, Number(value)]),
    );
  };
  before(async () => {
    ctx = await makeApp({ metricsToken: 'metrics-token-0123456789' });
    for (const slug of ['proxied', 'direct', 'later']) {
      await addCheckVia(ctx, { name: slug, slug });
      const c = (await ctx.db.query('SELECT id, org_id FROM checks WHERE slug = $1', [slug]))
        .rows[0];
      checks[slug] = c.id;
      org = c.org_id;
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('count a loss of nothing, which older agents leave out', async () => {
    await runCheck(ctx, 'proxied', { data: { proxy: proxy({ received: 7, loss_pct: 30 }) } });
    for (let i = 0; i < 3; i++)
      await runCheck(ctx, 'proxied', {
        data: { proxy: proxy({ received: 10, avg_ms: 12, jitter_ms: 1 }) },
      });
    // one that had a proxy and did not measure it says nothing about it
    await runCheck(ctx, 'proxied', { data: { proxy: { used: true, address: 'proxy.test:3128' } } });
    await runCheck(ctx, 'proxied', { data: { proxy: { used: false, sent: 10 } } });
    assert.deepEqual((await chart('proxied', 'proxy:loss')).sort(), [0, 0, 0, 30]);
    assert.equal(await explore('proxied', 'proxy:loss'), 7.5);
    await runCheck(ctx, 'proxied', {
      data: { proxy: proxy({ received: 10, avg_ms: 12, jitter_ms: 1 }) },
    });
    assert.deepEqual(await gauges('proxied'), {
      proxy_loss_ratio: 0,
      proxy_latency_seconds: 0.012,
      proxy_jitter_seconds: 0.001,
    });
  });

  it('have the jitter of the path when the check measures none itself', async () => {
    const hops = [hop(1, '10.0.0.1', 0), hop(2, '203.0.113.9', 20)];
    await runCheck(ctx, 'direct', { data: { hops, path_jitter_ms: 6 } });
    await runCheck(ctx, 'direct', { data: { hops, path_jitter_ms: 6, jitter_ms: 2 } });
    assert.deepEqual((await chart('direct', 'net:jitter')).sort(), [2, 6]);
    assert.equal(await explore('direct', 'net:jitter'), 4);
    assert.deepEqual(await gauges('direct'), {
      packet_loss_ratio: 0.2,
      path_jitter_seconds: 0.002,
      path_hops: 2,
    });
    const { path, jitter, hops: far, proxy: via } = await netSeen(ctx.db, org, checks.direct);
    assert.deepEqual([path, jitter, far, via], [true, true, true, false]);
  });

  it('are those of the run before while the path of the newest one is still to come', async () => {
    const hops = [hop(1, '10.0.0.1', 0), hop(2, '203.0.113.9', 20)];
    const known = { hops, path_jitter_ms: 6, proxy: proxy({ received: 10, avg_ms: 12 }) };
    assert.deepEqual(await gauges('later'), {});
    await runCheck(ctx, 'later', { path_pending: true });
    assert.deepEqual(await gauges('later'), {}, 'nothing is known yet');
    await runCheck(ctx, 'later', { data: known });
    const was = {
      packet_loss_ratio: 0.2,
      path_jitter_seconds: 0.006,
      path_hops: 2,
      proxy_loss_ratio: 0,
      proxy_latency_seconds: 0.012,
    };
    assert.deepEqual(await gauges('later'), was);
    await runCheck(ctx, 'later', { path_pending: true });
    const uid = await runCheck(ctx, 'later', {
      path_pending: true,
      data: { proxy: { used: true, address: 'proxy.test:3128' }, jitter_ms: 1 },
    });
    assert.deepEqual(await gauges('later'), { ...was, path_jitter_seconds: 0.001 });
    await ctx.db.query(
      `UPDATE runs SET path_pending = NULL, dest_loss_pct = 50, extra = '{"data": {"hop_count": 9}}' WHERE uid = $1`,
      [uid],
    );
    assert.deepEqual(await gauges('later'), { packet_loss_ratio: 0.5, path_hops: 9 });
  });
});
