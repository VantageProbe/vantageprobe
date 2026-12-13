import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { networkIncidents } from '../src/insights';

describe('incidents', () => {
  let ctx: TestCtx;
  let org: string;
  const agents: Record<string, string> = {};
  const checks: Record<string, string> = {};
  const mins = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  let n = 5000;
  const run = (
    check: string,
    agent: string,
    minsAgo: number,
    status: 'passed' | 'failed',
    hop: number | null = null,
  ) =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, problem_hop) VALUES ($1,$1,$2,$3,$4,$5,$6,$7,'x',$8,$9)`,
      [
        `job-${n++}`,
        mins(minsAgo),
        checks[check],
        org,
        agents[agent],
        agent,
        agent === 'dallas' || agent === 'dallas2' ? 'Dallas' : agent,
        status,
        hop,
      ],
    );
  const series = async (
    check: string,
    agent: string,
    fromMinsAgo: number,
    pattern: string,
    step = 5,
  ) => {
    for (let i = 0; i < pattern.length; i++)
      await run(
        check,
        agent,
        fromMinsAgo - i * step,
        pattern[i] === 'x' ? 'failed' : 'passed',
        pattern[i] === 'x' ? 4 : null,
      );
  };
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
    await addCheckVia(ctx, { name: 'Search', slug: 'search' });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    for (const s of ['checkout', 'search'])
      checks[s] = (await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [s])).rows[0].id;
    for (const [name, site] of [
      ['dallas', 'Dallas'],
      ['peoria', 'Peoria'],
      ['raleigh', 'Raleigh'],
      ['dallas2', 'Dallas'],
    ]) {
      agents[name] = (
        await ctx.db.query(
          `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1,$2,$3,$4) RETURNING id`,
          [name, site, `h-${name}`, org],
        )
      ).rows[0].id;
    }
    // Checkout: dallas and peoria fail together for 20 minutes (and recover), raleigh is fine; the path stops at hop 4 in AS64500
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, org_id, test_id, status) SELECT 'job-warm', 'w', now(), $1, 'x', 'passed' WHERE false`,
      [org],
    );
    await series('checkout', 'dallas', 120, 'ooooooxxxxxoooooooo'.split('').join(''));
    await series('checkout', 'peoria', 120, 'ooooooooxxxxooooooo');
    await series('checkout', 'raleigh', 120, 'ooooooooooooooooooo');
    // Search: every site fails and it is still down
    for (const a of ['dallas', 'peoria', 'raleigh']) await series('search', a, 30, 'ooxxxxx');
    // a single failure is a blip, not an incident
    await series('search', 'dallas2', 60, 'oooxooo');
    const failing = (
      await ctx.db.query(`SELECT uid FROM runs WHERE status = 'failed' AND check_id = $1`, [
        checks.checkout,
      ])
    ).rows.map((r) => r.uid);
    for (const uid of failing)
      await ctx.db.query(
        `INSERT INTO hops (run_uid, hop, ip, asn, org, loss_pct, sent, org_id, ts) VALUES ($1, 4, '198.51.100.4', 64500, 'Transit Corp', 100, 10, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [uid],
      );
  });
  after(async () => {
    await ctx.close();
  });

  it('does not call an incident ongoing when nothing has run for a long time, and leaves paused checks out', async () => {
    await addCheckVia(ctx, { name: 'Old', slug: 'old' });
    checks.old = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'old'`)).rows[0].id;
    await series('old', 'dallas', 180, 'ooxxxx'); // failing, and the last run was 2.5 hours ago
    let inc = (await networkIncidents(ctx.db, org, 24)).filter((i) => i.check === 'Old');
    assert.equal(inc.length, 1);
    assert.equal(inc[0].end instanceof Date, true, 'a check that stopped reporting is not ongoing');
    assert.equal(inc[0].group, 'service');
    await ctx.db.query(`UPDATE checks SET enabled = false WHERE id = $1`, [checks.old]);
    inc = (await networkIncidents(ctx.db, org, 24)).filter((i) => i.check === 'Old');
    assert.equal(inc.length, 0, 'a paused check has no incidents');
    await ctx.db.query(`DELETE FROM runs WHERE check_id = $1`, [checks.old]);
  });

  it('merges overlapping outages from several agents into one incident, with scope and a suspect', async () => {
    const inc = await networkIncidents(ctx.db, org, 24);
    const checkout = inc.filter((i) => i.check === 'Checkout');
    assert.equal(checkout.length, 1, 'two agents overlapping make one incident');
    const c = checkout[0];
    assert.deepEqual(c.sites.sort(), ['Dallas', 'peoria']);
    assert.equal(c.scope, 'some sites');
    assert.equal(c.end instanceof Date, true, 'it recovered');
    assert.deepEqual([c.suspect?.org, c.suspect?.asn, c.suspect?.hop], ['Transit Corp', 64500, 4]);
    assert.match(
      c.summary,
      /unreachable from 2 of \d vantage points \(.*\) but reachable from the rest/,
    );
    assert.match(c.summary, /Transit Corp \(AS64500\)/);
  });

  it('calls an incident ongoing while it lasts, everywhere when every site fails, and ignores a single failed run', async () => {
    const inc = await networkIncidents(ctx.db, org, 24);
    const search = inc.filter((i) => i.check === 'Search');
    assert.equal(search.length, 1, 'the lone failed run from the fourth agent is not an incident');
    assert.equal(search[0].end, null);
    assert.equal(search[0].scope, 'everywhere');
    assert.match(search[0].summary, /every site/);
    assert.ok(!search[0].agents.includes('dallas2'));
  });

  it('respects the time window and maintenance', async () => {
    const recent = await networkIncidents(ctx.db, org, 1);
    assert.equal(
      recent.filter((i) => i.check === 'Checkout').length,
      0,
      'the checkout incident ended more than an hour ago',
    );
    assert.equal(recent.filter((i) => i.check === 'Search').length, 1);
    await ctx.db.query(`UPDATE runs SET maintenance = true WHERE check_id = $1`, [checks.search]);
    assert.equal(
      (await networkIncidents(ctx.db, org, 24)).filter((i) => i.check === 'Search').length,
      0,
      'runs in maintenance windows are left out',
    );
    await ctx.db.query(`UPDATE runs SET maintenance = false WHERE check_id = $1`, [checks.search]);
  });

  it('shows incidents on the page, and nothing when all is well', async () => {
    const body = (await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN })).body;
    assert.match(body, /Checkout/);
    assert.match(body, /ongoing/);
    assert.match(body, /Transit Corp/);
    assert.match(body, /1 incident ongoing/);
    await ctx.db.query(`DELETE FROM runs`);
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN })).body,
      /Nothing is failing across your vantage points/,
    );
  });

  it('dates an incident from its first failed run to the first run that passed again, and counts only scheduled runs', async () => {
    await addCheckVia(ctx, { name: 'Exact', slug: 'exact' });
    checks.exact = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'exact'`)).rows[0].id;
    // every 5 minutes, 100 minutes back: passed, passed, failed x4 (at 90, 85, 80, 75 minutes ago), passed at 70
    await series('exact', 'dallas', 100, 'ooxxxxo');
    // a hand-started run and a maintenance run that failed, in the middle of the outage, and a failed one before it: none of them count
    for (const flag of ['manual', 'maintenance'])
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, ${flag})
         VALUES ($1,$1,$2,$3,$4,$5,'dallas','Dallas','x','failed',true)`,
        [`job-noise-${flag}`, mins(82), checks.exact, org, agents.dallas],
      );
    const inc = (await networkIncidents(ctx.db, org, 24)).filter((i) => i.check === 'Exact');
    assert.equal(inc.length, 1);
    const near = (d: Date | null, minsAgo: number) =>
      assert.ok(d && Math.abs(Date.now() - d.getTime() - minsAgo * 60_000) < 5_000, String(d));
    near(inc[0].start, 90);
    near(inc[0].end, 70);
    assert.equal(inc[0].failedRuns, 4);
  });

  it('finds an internet provider where most devices fail a test while others are fine', async () => {
    await ctx.db.query(
      `INSERT INTO endpoint_tests (org_id, name, type, target) VALUES ($1, 'Intranet', 'http', 'https://x.test/')`,
      [org],
    );
    const test = (await ctx.db.query('SELECT id FROM endpoint_tests')).rows[0].id;
    for (const [i, isp, ok] of [
      [1, 'Comcast', false],
      [2, 'Comcast', false],
      [3, 'Comcast', true],
      [4, 'Fiberco', true],
      [5, 'Fiberco', true],
    ] as [number, string, boolean][]) {
      const ep = (
        await ctx.db.query(
          `INSERT INTO endpoints (org_id, hostname, token_hash) VALUES ($1, $2, $3) RETURNING id`,
          [org, `d${i}`, `t${i}`],
        )
      ).rows[0].id;
      await ctx.db.query(
        `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, asn, isp) VALUES ($1,$2,$3,now(),$4,$5,$6)`,
        [ep, test, org, ok ? 'passed' : 'failed', isp === 'Comcast' ? 7922 : 64501, isp],
      );
    }
    const body = (await ctx.app.inject({ method: 'GET', url: '/insights', headers: ADMIN })).body;
    assert.match(body, /Provider problem: Comcast/);
    assert.match(body, /2 of 3 devices on Comcast \(AS7922\) fail &quot;Intranet&quot;/);
    assert.match(body, /2 devices on other providers are fine/);
    assert.ok(!/Provider problem: Fiberco/.test(body));
  });
});
