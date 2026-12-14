import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compareGroups, routeOf, routesDiffer } from '../src/sitecompare';
import { ADMIN, makeApp, type TestCtx } from './helpers';

const hop = (
  org: string | null,
  ms: number,
  ip: string | null = '203.0.113.1',
  asn: number | null = null,
) => ({
  ip,
  org,
  asn,
  avg_ms: ms,
});

describe('the route a trace took', () => {
  it('is the networks crossed, each once in a row, with the time to the last that answered', () => {
    const r = routeOf([
      hop(null, 1, '192.168.1.1'),
      hop('Corp ISP', 5),
      hop('Corp ISP', 6),
      hop(null, 0, null),
      hop(null, 9, '198.51.100.9', 15169),
      hop('Example CDN', 12),
    ]);
    assert.deepEqual(r.networks, ['Corp ISP', 'AS15169', 'Example CDN']);
    assert.equal(r.ms, 12);
    assert.deepEqual(routeOf(null), { networks: [], ms: null });
  });
});

describe('comparing groups', () => {
  const uae = [hop('UAE Telecom', 8), hop('Transit X', 90), hop('Example CDN', 140)];
  const uk = [hop('UK ISP', 4), hop('Example CDN', 14)];
  it('puts each group beside the route most of its devices take', () => {
    const g = compareGroups([
      { group: 'Dubai', hops: uae },
      { group: 'Dubai', hops: uae },
      { group: 'Dubai', hops: uk },
      { group: 'London', hops: uk },
      { group: null, hops: uk },
      { group: 'Empty', hops: [hop(null, 1, '10.0.0.1')] },
    ]);
    assert.deepEqual(
      g.map((x) => [x.group, x.devices]),
      [
        ['Dubai', 3],
        ['London', 1],
        ['No group', 1],
      ],
      'a group with nothing known about its route is left out',
    );
    assert.deepEqual(g[0].routes[0].networks, ['UAE Telecom', 'Transit X', 'Example CDN']);
    assert.equal(g[0].routes[0].devices, 2);
    assert.equal(g[0].routes.length, 2, 'the odd one out is kept, not averaged away');
    assert.equal(routesDiffer(g), true);
    assert.equal(
      routesDiffer(
        compareGroups([
          { group: 'A', hops: uk },
          { group: 'B', hops: uk },
        ]),
      ),
      false,
    );
  });
});

describe('the app page', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  it('shows how each group reaches the app, and says nothing when they all go the same way', async () => {
    const org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    const t = (
      await ctx.db.query(
        `INSERT INTO endpoint_tests (org_id, name, type, target) VALUES ($1, 'Intranet', 'http', 'https://intranet.example.com') RETURNING id`,
        [org],
      )
    ).rows[0].id;
    const device = async (host: string, group: string, hops: unknown) => {
      const e = (
        await ctx.db.query(
          `INSERT INTO endpoints (org_id, hostname, token_hash, group_name) VALUES ($1, $2, $3, $4) RETURNING id`,
          [org, host, host.padEnd(64, 'x'), group],
        )
      ).rows[0].id;
      await ctx.db.query(
        `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, duration_ms, hops) VALUES ($1, $2, $3, now(), 'passed', 100, $4)`,
        [e, t, org, JSON.stringify(hops)],
      );
    };
    const same = [hop('Corp ISP', 5), hop('Example CDN', 12)];
    await device('a', 'London', same);
    await device('b', 'Leeds', same);
    let body = (await ctx.app.inject({ url: `/endpoints/tests/${t}`, headers: ADMIN })).body;
    assert.doesNotMatch(body, /do not all go the same way/);
    await device('c', 'Dubai', [
      hop('UAE Telecom', 8),
      hop('Transit X', 90),
      hop('Example CDN', 140),
    ]);
    body = (await ctx.app.inject({ url: `/endpoints/tests/${t}`, headers: ADMIN })).body;
    assert.match(body, /How each group reaches it/);
    assert.match(body, /UAE Telecom → Transit X → Example CDN/);
    assert.match(body, /do not all go the same way/);
  });
});
