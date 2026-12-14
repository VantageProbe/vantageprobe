import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas } from './dom';

describe('network path next to a web check', () => {
  let ctx: TestCtx;
  const hop = (n: number, ip: string | null, loss: number, avg: number) => ({
    hop: n,
    ip,
    loss_pct: loss,
    sent: 5,
    last_ms: avg,
    avg_ms: avg,
    best_ms: avg,
    worst_ms: avg,
    stdev_ms: 0,
    jitter_ms: 0.4,
    jitter_max_ms: 1,
  });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Web',
      slug: 'web',
      target: 'https://web.example.com',
      cfg_network_path: 'on',
    });
    await addCheckVia(ctx, { name: 'Route', slug: 'route', type: 'traceroute', target: '8.8.8.8' });
  });
  after(async () => {
    await ctx.close();
  });

  it('stores the hops of a passing web check, keeps its status, and shows the path on its Network tab', async () => {
    assert.equal(
      (await ctx.db.query(`SELECT config->>'network_path' AS v FROM checks WHERE slug = 'web'`))
        .rows[0].v,
      'true',
    );
    const uid = await runCheck(ctx, 'web', {
      duration_ms: 300,
      data: {
        status_code: 200,
        path_target: 'web.example.com',
        hops: [
          hop(1, '10.0.0.1', 0, 1),
          hop(2, '198.51.100.7', 60, 9),
          hop(3, '203.0.113.5', 0, 14),
        ],
      },
    });
    const run = (await ctx.db.query(`SELECT status, dest_loss_pct FROM runs WHERE uid = $1`, [uid]))
      .rows[0];
    assert.equal(run.status, 'passed', 'a lossy hop on the way does not fail a web check');
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM hops WHERE run_uid = $1`, [uid])).rows[0]
        .n,
      3,
    );
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'web'`)).rows[0].id;
    const page = (await ctx.app.inject({ method: 'GET', url: `/checks/${id}`, headers: ADMIN }))
      .body;
    assertHas(page, '#network');
    assert.match(page, /198\.51\.100\.7/);
    const form = (
      await ctx.app.inject({ method: 'GET', url: `/checks/${id}/edit`, headers: ADMIN })
    ).body;
    assertHas(form, '[name="cfg_network_path"][checked]');
  });

  it('a traceroute check opens its chart on loss and shows its path in the Network section, like every other kind of check', async () => {
    await runCheck(ctx, 'route', {
      duration_ms: 20,
      data: { hops: [hop(1, '10.0.0.1', 0, 1), hop(2, '8.8.8.8', 0, 12)] },
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'route'`)).rows[0].id;
    const page = (await ctx.app.inject({ method: 'GET', url: `/checks/${id}`, headers: ADMIN }))
      .body;
    const net = page.slice(
      page.indexOf('data-panel="network"'),
      page.indexOf('data-panel="alerts"'),
    );
    assert.match(net, /<option value="net:loss"[^>]*\bselected\b/, 'the Network tab opens on loss');
    assert.match(net, /End-to-end latency|Response time/, 'the time is one choice in its picker');
    assertHas(page, '#netchart');
    assertHas(page, '#network');
    const network = page.slice(page.indexOf('id="network"'), page.indexOf('id="runs"'));
    assert.match(network, /Network path/);
    assert.match(network, /8\.8\.8\.8/);
  });
});
