import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { assertHas, assertText } from './dom';

describe('results explorer', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site', tags: 'prod' });
    await addCheckVia(ctx, { name: 'Other', slug: 'other' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    orgId = (await ctx.db.query(`SELECT org_id FROM checks WHERE id = $1`, [checkId])).rows[0]
      .org_id;
    const otherId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'other'`)).rows[0].id;
    const ins = (
      uid: string,
      check: string,
      slug: string,
      mins: number,
      status: string,
      ms: number,
      err: string | null,
      retry = 0,
    ) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, status, duration_ms, error, retry) VALUES ($1,$1,now() - make_interval(mins => $2),$3,$4,$5,'local',$6,$7,$8,$9)`,
        [uid, mins, check, orgId, slug, status, ms, err, retry],
      );
    for (let i = 0; i < 60; i++)
      await ins(`job-${1000 + i}`, checkId, 'site', i + 1, 'passed', 100 + i, null);
    await ins('job-2000', checkId, 'site', 5, 'failed', 3000, 'connect ECONNREFUSED 10.0.0.1');
    await ins('job-2001', checkId, 'site', 6, 'passed', 400, null, 1);
    await ins('job-2002', otherId, 'other', 7, 'failed', 50, '100% broken_pipe');
    await ins('job-2003', checkId, 'site', 60 * 24 * 3, 'passed', 90, null); // three days ago
  });
  after(async () => {
    await ctx.close();
  });

  it('defaults to the last 24 hours, with a summary, and pages by 50', async () => {
    const p = (await get('/runs')).body;
    assertText(p, '63 runs');
    assert.match(p, /Older →/);
    assert.ok(!/Newer/.test(p));
    const p2 = (await get('/runs?offset=50')).body;
    assert.match(p2, /← Newer/);
    assert.ok(!/Older →/.test(p2));
    assertHas((await get('/runs?range=7d')).body, 'b.mono', '64');
  });

  it('filters by status, error text (with wildcards escaped), tag, slow runs and flaky only', async () => {
    assertText((await get('/runs?status=failed')).body, '2 runs');
    const e = (await get('/runs?q=ECONNREFUSED')).body;
    assertText(e, '1 runs');
    assert.match(e, /ECONNREFUSED/);
    assertText((await get('/runs?q=' + encodeURIComponent('100%'))).body, '1 runs', '% is literal');
    assertText(
      (await get('/runs?q=' + encodeURIComponent('%'))).body,
      '1 runs',
      'a lone % is not a wildcard',
    );
    assertText((await get('/runs?tag=prod')).body, '62 runs');
    assertText((await get('/runs?min_ms=1000')).body, '1 runs');
    assertText((await get('/runs?flaky=on')).body, '1 runs');
    assertText((await get('/runs?check=other')).body, '1 runs');
  });

  it('exports the filtered set as CSV, safely', async () => {
    const r = await get('/runs.csv?status=failed');
    assert.match(String(r.headers['content-type']), /text\/csv/);
    const lines = r.body.trim().split('\r\n');
    assert.equal(lines[0], 'time,check,agent,site,status,retry,duration_ms,error');
    assert.equal(lines.length, 3);
    assert.match(r.body, /ECONNREFUSED/);
    await ctx.db.query(`UPDATE runs SET error = '=HYPERLINK("x")' WHERE uid = 'job-2000'`);
    assert.match((await get('/runs.csv?status=failed')).body, /"'=HYPERLINK/);
  });

  it('only shows the signed-in team’s runs', async () => {
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    assertHas((await get('/runs?range=90d')).body, 'b.mono', '64');
  });
});
