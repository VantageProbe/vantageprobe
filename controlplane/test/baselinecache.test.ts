import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, lookAtRules, makeApp, type TestCtx } from './helpers';

// Working out a check's usual duration reads two weeks of runs. With the cache on, a second result inside the window does not read them again.
describe('the usual-duration cache', () => {
  let ctx: TestCtx;
  let reads = 0;
  before(async () => {
    ctx = await makeApp({ baselineCacheSeconds: 300 });
    await addCheckVia(ctx, { name: 'Cached', slug: 'cached' });
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, threshold, consecutive, org_id) VALUES ('slow','duration_anomaly',4,1,$1)`,
      [org],
    );
  });
  after(async () => {
    await ctx.close();
  });
  it('reads the history once for two results', async () => {
    const c = (await ctx.db.query(`SELECT id FROM checks`)).rows[0];
    const a = (await ctx.db.query(`SELECT id FROM agents WHERE NOT system LIMIT 1`)).rows[0];
    const counting = new Proxy(ctx.db, {
      get(t, k) {
        if (k !== 'query') return Reflect.get(t, k);
        return (sql: string, ...rest: unknown[]) => {
          if (/percentile_cont/.test(sql)) reads++;
          return (t.query as (...a: unknown[]) => unknown)(sql, ...rest);
        };
      },
    });
    const result = () => lookAtRules({ db: counting, cfg: ctx.cfg }, c.id, a.id);
    await result();
    const first = reads;
    assert.ok(first > 0);
    await result();
    assert.equal(reads, first, 'the second result used the cached figure');
  });
});
