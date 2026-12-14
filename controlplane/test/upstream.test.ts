import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { networkIncidents } from '../src/insights';
import { pickUpstream, type AgentPath } from '../src/upstream';

const path = (...asns: number[]): AgentPath => ({
  asns,
  orgs: new Map(asns.map((a) => [a, `Net ${a}`])),
});

describe('picking the network to blame', () => {
  it('names the network every failing path crosses and no working path does', () => {
    const u = pickUpstream(
      [path(64500, 64510, 64520), path(64501, 64510, 64520)],
      [path(64502, 64520), path(64503, 64520)],
    )!;
    assert.deepEqual(
      [u.asn, u.kind, u.confidence, u.failingOn, u.failing, u.healthyOn, u.healthy],
      [64510, 'transit', 'likely', 2, 2, 0, 2],
    );
    assert.equal(
      u.summary,
      'All 2 failing paths cross Net 64510 (AS64510); none of the 2 working paths do',
    );
  });

  it('says nothing when the working paths cross it too, or when there is nothing in common', () => {
    assert.equal(
      pickUpstream([path(1, 7), path(2, 7)], [path(3, 7)]),
      null,
      'AS7 is on every path, so it does not explain the difference',
    );
    assert.equal(pickUpstream([path(1, 2), path(3, 4)], [path(5, 6)]), null);
    assert.equal(
      pickUpstream([path(1, 2)], [path(5, 6)]),
      null,
      'one failing path is not a pattern',
    );
    assert.equal(pickUpstream([], []), null);
  });

  it('wants every failing path up to four, then four in five, so one odd path does not hide the cause', () => {
    const four = [path(1, 9), path(2, 9), path(3, 9), path(4, 8)];
    assert.equal(pickUpstream(four, [path(5, 6)]), null, 'one of four paths misses AS9');
    const ten = [...Array.from({ length: 9 }, (_, i) => path(100 + i, 9)), path(200, 8)];
    const u = pickUpstream(ten, [path(5, 6), path(7, 6)])!;
    assert.deepEqual([u.asn, u.failingOn, u.failing], [9, 9, 10]);
    assert.match(u.summary, /^9 of 10 failing paths cross/);
  });

  it('prefers the network nearest the agents when several fit, and words one working path properly', () => {
    const u = pickUpstream([path(1, 20, 21), path(2, 20, 21)], [path(3, 30)])!;
    assert.equal(u.asn, 20);
    assert.match(u.summary, /; the working path does not$/);
  });

  it('with nothing working, names the destination network when every path ends there, else a network every path needs', () => {
    const d = pickUpstream([path(1, 64510, 64999), path(2, 64520, 64999)], [])!;
    assert.deepEqual([d.asn, d.kind, d.confidence], [64999, 'destination', 'possible']);
    assert.match(d.summary, /the destination's own network/);
    const t = pickUpstream([path(1, 64510, 64991), path(2, 64510, 64992)], [])!;
    assert.deepEqual([t.asn, t.kind, t.confidence], [64510, 'transit', 'possible']);
    assert.match(t.summary, /may be the cause or only the way there/);
    assert.equal(pickUpstream([path(1, 2), path(3, 4)], []), null);
  });
});

describe('the verdict on an incident', () => {
  let ctx: TestCtx;
  let org: string;
  const agents: Record<string, string> = {};
  let checkId = '';
  let n = 9000;
  const mins = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const run = async (agent: string, minsAgo: number, failed: boolean, asns: [number, string][]) => {
    const uid = `job-${n++}`;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status) VALUES ($1,$1,$2,$3,$4,$5,$6,$6,'x',$7)`,
      [uid, mins(minsAgo), checkId, org, agents[agent], agent, failed ? 'failed' : 'passed'],
    );
    await ctx.db.query(
      `INSERT INTO hops (run_uid, hop, ip, asn, org, loss_pct, sent, org_id, ts) VALUES ($1,1,'192.168.1.1',NULL,'private',0,10, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
      [uid],
    );
    for (const [i, [asn, name]] of asns.entries())
      await ctx.db.query(
        `INSERT INTO hops (run_uid, hop, ip, asn, org, loss_pct, sent, org_id, ts) VALUES ($1,$2,$3,$4,$5,0,10, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [uid, i + 2, `198.51.100.${i + 10}`, asn, name],
      );
  };
  const series = async (agent: string, pattern: string, asns: [number, string][]) => {
    for (let i = 0; i < pattern.length; i++) await run(agent, 40 - i * 5, pattern[i] === 'x', asns);
  };

  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Shop path',
      slug: 'shop-path',
      type: 'traceroute',
      target: 'shop.example.com',
    });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'shop-path'`)).rows[0].id;
    for (const name of ['north', 'south', 'east', 'west'])
      agents[name] = (
        await ctx.db.query(
          `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1,$1,$2,$3) RETURNING id`,
          [name, `h-${name}`, org],
        )
      ).rows[0].id;
    const dest: [number, string] = [64999, 'Shop Hosting'];
    // north and south fail from minute 25 and cross Transit A; east and west keep working through Transit B
    await series('north', 'ooxxxxx', [[64500, 'Transit A'], dest]);
    await series('south', 'ooxxxxx', [[64500, 'Transit A'], dest]);
    await series('east', 'ooooooo', [[64502, 'Transit B'], dest]);
    await series('west', 'ooooooo', [[64502, 'Transit B'], dest]);
  });
  after(async () => {
    await ctx.close();
  });

  it('puts the likely upstream network on the incident and in its sentence', async () => {
    const inc = (await networkIncidents(ctx.db, org, 24)).filter((i) => i.check === 'Shop path');
    assert.equal(inc.length, 1);
    const u = inc[0].upstream!;
    assert.deepEqual(
      [u.asn, u.org, u.confidence, u.failingOn, u.failing, u.healthyOn, u.healthy],
      [64500, 'Transit A', 'likely', 2, 2, 0, 2],
    );
    assert.match(
      inc[0].summary,
      /All 2 failing paths cross Transit A \(AS64500\); none of the 2 working paths do/,
    );
    assert.equal(inc[0].scope, 'some sites');
    const page = await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN });
    assert.match(page.body, /Likely upstream/);
    assert.match(page.body, /Transit A \(AS64500\): 2 of 2 failing paths, 0 of 2 working/);
  });

  it('has no verdict when the failing agents recorded no path', async () => {
    await addCheckVia(ctx, {
      name: 'Plain',
      slug: 'plain',
      type: 'http',
      target: 'https://x.example.com',
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'plain'`)).rows[0].id;
    for (const a of ['north', 'south'])
      for (let i = 0; i < 4; i++)
        await ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status) VALUES ($1,$1,$2,$3,$4,$5,$6,$6,'x','failed')`,
          [`job-${n++}`, mins(30 - i * 5), id, org, agents[a], a],
        );
    const inc = (await networkIncidents(ctx.db, org, 24)).filter((i) => i.check === 'Plain');
    assert.equal(inc.length, 1);
    assert.equal(inc[0].upstream, null);
  });
});
