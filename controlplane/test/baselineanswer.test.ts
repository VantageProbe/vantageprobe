import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { anomalyLimit, baselineFor } from '../src/baselines';

// A known answer worked out by hand. 31 passing runs of 10, 20, ... 310 ms:
//   median = the 16th value = 160
//   distances from it: 0, then 10, 10, 20, 20 ... 150, 150, whose 16th value is 80, so the median absolute deviation = 80
//   limit at 4 spreads = 160 + 4 x 1.4826 x 80 = 634.432 (the 30% floor is 208 and the 50 ms floor is 210, both lower)
describe('the usual range of a check, against a worked answer', () => {
  let ctx: TestCtx;
  let checkId = '';
  let agentId = '';
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    agentId = (await ctx.db.query(`SELECT id FROM agents LIMIT 1`)).rows[0].id;
    const ins = (extra: string) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms, manual, maintenance)
         SELECT 'k-' || gen_random_uuid(), 'r', now() - interval '3 hours' - make_interval(mins => i * 20), $1, (SELECT org_id FROM checks WHERE id = $1), $2, 'local', 'site', ${extra}
           FROM generate_series(1, 31) i`,
        [checkId, agentId],
      );
    await ins(`'passed', i * 10, false, false`);
    // none of these may move the answer: a failure, a hand-started run, a maintenance run, and a run in the last hour
    await ins(`'failed', 5000, false, false`);
    await ins(`'passed', 5000, true, false`);
    await ins(`'passed', 5000, false, true`);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms)
       VALUES ('k-recent', 'r', now() - interval '10 minutes', $1, (SELECT org_id FROM checks WHERE id = $1), $2, 'local', 'site', 'passed', 9000)`,
      [checkId, agentId],
    );
  });
  after(async () => {
    await ctx.close();
  });
  it('gets the median, the spread and the limit', async () => {
    const b = (await baselineFor(ctx.db, checkId, agentId))!;
    assert.equal(b.n, 31);
    assert.equal(b.median, 160);
    assert.equal(b.mad, 80);
    assert.equal(b.basis, 'the last 14 days');
    assert.ok(Math.abs(anomalyLimit(b, 4) - 634.432) < 0.001, String(anomalyLimit(b, 4)));
  });
  it('keeps a limit at least 30% and 50 ms above the median when the runs barely vary', () => {
    assert.equal(anomalyLimit({ median: 100, mad: 0, n: 40, basis: 'the last 14 days' }, 4), 150);
    assert.equal(anomalyLimit({ median: 1000, mad: 0, n: 40, basis: 'the last 14 days' }, 4), 1300);
  });
});
