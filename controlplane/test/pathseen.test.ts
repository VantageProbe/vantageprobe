import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks, assertText, select } from './dom';

const hop = (n: number, ip: string) => ({
  hop: n,
  ip,
  loss_pct: 0,
  sent: 10,
  last_ms: 5,
  avg_ms: 5,
  best_ms: 4,
  worst_ms: 9,
  stdev_ms: 1,
});

describe('a path that took different routes in different runs', () => {
  let ctx: TestCtx;
  let id: string;
  let last: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });

  before(async () => {
    ctx = await makeApp();
    id = (
      await addCheckVia(ctx, {
        name: 'Route',
        slug: 'route',
        type: 'traceroute',
        target: '8.8.8.8',
      })
    )
      .split('/')
      .pop()!;
  });
  after(async () => {
    await ctx.close();
  });

  it('shows a single run without a comparison, and says when and from where it was measured', async () => {
    last = await runCheck(ctx, 'route', {
      data: { hops: [hop(1, '192.168.1.1'), hop(2, '198.51.100.1'), hop(3, '8.8.8.8')] },
    });
    const page = (await get(`/checks/${id}`)).body;
    assertHas(page, '[data-runpart="runbar"]', /Latest run[\s\S]*UTC/);
    assertLacks(
      page,
      'p.path-when',
      undefined,
      'the run bar already says when and from where, so the cards do not',
    );
    assertLacks(page, '.routes', undefined, 'one run says nothing about how the route varies');
    assertHas(page, 'p.routes-wait', /once this has been measured a second time/);
  });

  it('lists every router that answered at a position, with how often, as one hop with several nodes', async () => {
    await runCheck(ctx, 'route', {
      data: { hops: [hop(1, '192.168.1.1'), hop(2, '198.51.100.2'), hop(3, '8.8.8.8')] },
    });
    last = await runCheck(ctx, 'route', {
      data: { hops: [hop(1, '192.168.1.1'), hop(2, '198.51.100.1'), hop(3, '8.8.8.8')] },
    });
    const page = (await get(`/checks/${id}`)).body;
    assertHas(page, '.routes-h', 'Routes seen over the last 3 runs');
    const rows = select(page, '.routes table.rt tbody tr');
    assert.equal(rows.length, 3, 'one row for each position');
    assert.deepEqual(
      rows.map((r) => r.attrs.class ?? ''),
      ['', 'varies', ''],
      'only the position that varies is marked',
    );
    const second = rows[1].text;
    assert.match(second, /198\.51\.100\.1.*2 of 3 runs/);
    assert.match(second, /198\.51\.100\.2.*1 of 3 runs/);
    assert.ok(
      second.indexOf('198.51.100.1') < second.indexOf('198.51.100.2'),
      'the router seen most is first',
    );
    // the two routers are both in a private range, so the traffic crossed the same networks: different routes inside them, not a change of path
    assertText(page, 'The traffic crossed the same networks in every run');
    assertText(page, '2 different routes');
    assertText(page, '1 position on the way answered from more than one router');
    assertText(page, 'Why can one hop show more than one address?');
    assertHas(
      page,
      '.routes details.adv[open]',
      undefined,
      'the explanation is open when something varies',
    );
  });

  it('draws the position that varies as one hop with several nodes in the graph, each with how often it answered', async () => {
    const page = (await get(`/checks/${id}`)).body;
    const specs = select(page, '.pr[data-spec]').map((e) =>
      JSON.parse(e.attrs['data-spec'].replace(/&quot;/g, '"').replace(/&amp;/g, '&')),
    );
    const nodes = specs.flatMap(
      (s: {
        nodes: {
          title: string;
          branches?: { title: string; sub: string; share: string; text: string }[];
        }[];
      }) => s.nodes,
    );
    const varying = nodes.filter((n) => n.branches?.length);
    assert.equal(varying.length, 1, 'only the position that varies has several nodes');
    assert.equal(varying[0].title, '2 routers');
    assert.deepEqual(
      varying[0].branches!.map((b) => [b.title, b.share]),
      [
        ['198.51.100.1', '2 of 3'],
        ['198.51.100.2', '1 of 3'],
      ],
    );
    assert.match(varying[0].branches![0].text, /last answered/);
  });

  it("says when the path was measured from inside a container, whose first hops are not the host's", async () => {
    const agent = (
      await ctx.db.query(`SELECT agent_id FROM runs WHERE check_id = $1 LIMIT 1`, [id])
    ).rows[0].agent_id;
    const setNet = (n: string) =>
      ctx.db.query(
        `UPDATE agents SET health = jsonb_build_object('network', $2::text) WHERE name = $1`,
        [agent, n],
      );
    await setNet('container');
    let page = (await get(`/checks/${id}`)).body;
    assertHas(
      page,
      'details.path-netns summary',
      /runs in a container, so the first hops are Docker’s/,
    );
    assert.equal(
      page.split('path-netns').length - 1,
      1,
      'said once on the page, not on every path card',
    );
    assertText(page, 'TRACE_NETNS=host');
    assertText(page, '--network host');
    assertHas((await get(`/runs/${last}`)).body, 'details.path-netns');
    for (const n of ['host', 'container+host-trace']) {
      await setNet(n);
      page = (await get(`/checks/${id}`)).body;
      assertLacks(page, 'details.path-netns', undefined, `no note for ${n}`);
    }
  });

  it('is also on the page of a single run', async () => {
    const page = (await get(`/runs/${last}`)).body;
    assertHas(page, '.routes table.rt');
    assertHas(page, 'p.path-when');
  });

  it('keeps the explanation shut when nothing varies, and counts only this check and agent', async () => {
    const other = (
      await addCheckVia(ctx, {
        name: 'Steady',
        slug: 'steady',
        type: 'traceroute',
        target: '1.1.1.1',
      })
    )
      .split('/')
      .pop()!;
    await runCheck(ctx, 'steady', {
      data: { hops: [hop(1, '192.168.1.1'), hop(2, '203.0.113.7')] },
    });
    await runCheck(ctx, 'steady', {
      data: { hops: [hop(1, '192.168.1.1'), hop(2, '203.0.113.7')] },
    });
    const page = (await get(`/checks/${other}`)).body;
    assertHas(page, '.routes-h', 'Routes seen over the last 2 runs');
    assertLacks(page, '.routes tr.varies');
    assertLacks(page, '.routes details.adv[open]');
    assertText(page, 'The route did not change.');
    assert.ok(!page.includes('198.51.100'), 'another check’s routers are not mixed in');
  });

  it('does the same for the path to the proxy, which a run keeps in its result', async () => {
    const proxyHop = (n: number, ip: string) => ({
      hop: n,
      ip,
      loss_pct: 0,
      avg_ms: 2,
      best_ms: 1,
      worst_ms: 4,
      jitter_ms: 0.5,
    });
    const result = (second: string) => ({
      data: {
        proxy: {
          used: true,
          address: '10.9.0.3:3128',
          sent: 10,
          received: 10,
          loss_pct: 0,
          avg_ms: 2,
          min_ms: 1,
          max_ms: 4,
          jitter_ms: 0.5,
          hops: [proxyHop(1, '10.9.0.1'), proxyHop(2, second)],
        },
      },
    });
    const web = (
      await addCheckVia(ctx, {
        name: 'Proxied',
        slug: 'proxied',
        type: 'http',
        target: 'https://example.com',
      })
    )
      .split('/')
      .pop()!;
    await runCheck(ctx, 'proxied', result('10.9.1.1'));
    await runCheck(ctx, 'proxied', result('10.9.1.2'));
    await runCheck(ctx, 'proxied', result('10.9.1.1'));
    const page = (await get(`/checks/${web}`)).body;
    // the proxy is about where traffic goes: it is in the Network section, which exists for it, and not in the summary
    assertHas(page, '#network');
    assertHas(page, '#network h2', 'Path to the proxy');
    assertLacks(page, '#overview h2', 'Path to the proxy');
    assertHas(page, 'h2', 'Path to the proxy');
    assertLacks(page, 'p.path-when', undefined, 'the run bar already says when and from where');
    const rows = select(page, '.routes table.rt tbody tr');
    assert.deepEqual(
      rows.map((r) => r.attrs.class ?? ''),
      ['', 'varies'],
    );
    assert.match(rows[1].text, /10\.9\.1\.1.*2 of 3 runs/);
    assert.match(rows[1].text, /10\.9\.1\.2.*1 of 3 runs/);
    assertText(page, 'This is the path from the agent to the proxy only');
  });
});
