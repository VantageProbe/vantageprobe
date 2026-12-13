import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';

// The Checks page and GET /checks compute rates for every check in one pass over the last week, not one subquery per number
// and check. These pin what the numbers mean so that a rewrite for speed cannot change them.
describe('rates on the checks list', () => {
  let ctx: TestCtx;
  let checkId: string, org: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Rated', slug: 'rated' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'rated'`)).rows[0].id;
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 'r', $2, 'viewer', 't')`,
      [org, sha256('cs_rates')],
    );
    const add = (uid: string, status: string, ageH: number, retry = 0, maint = false) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, status, retry, maintenance) VALUES ($1,$1,now() - make_interval(hours => $2),$3,$4,'x',$5,$6,$7)`,
        [uid, ageH, checkId, org, status, retry, maint],
      );
    await add('r1', 'passed', 1);
    await add('r2', 'passed', 2, 1); // passed only after a retry: flaky
    await add('r3', 'passed', 3);
    await add('r4', 'failed', 4);
    await add('r5', 'failed', 5, 0, true); // in a maintenance window: held out of the 24 h availability
    await add('r6', 'passed', 100); // 4 days ago: in the week, not in the day
    await add('r7', 'failed', 24 * 10); // older than a week: in neither
  });
  after(async () => {
    await ctx.close();
  });

  it('GET /checks: 24 h availability leaves out maintenance runs and anything older than a day', async () => {
    const rows = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/org/checks',
        headers: { authorization: 'Bearer cs_rates' },
      })
    ).json();
    const c = rows.checks.find((x: { slug: string }) => x.slug === 'rated');
    assert.equal(c.availability_24h, 75, '3 of 4 runs passed (the maintenance one is not counted)');
  });

  it('the Checks page counts every run of the last day, maintenance included, and nothing older', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Rated/);
    assert.equal(
      /class="num">([^<]*)<small>24 h/.exec(r.body)?.[1],
      '60.0%',
      '3 of the 5 runs in the last day',
    );
  });

  it('a check with no runs in the last week shows a dash, not a rate', async () => {
    await addCheckVia(ctx, { name: 'Quiet', slug: 'quiet' });
    const r = await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN });
    assert.match(r.body, /class="num">–<small>24 h<\/small>/);
  });
});
