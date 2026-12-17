import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { evaluateAlerts } from '../src/alerts';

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
    const c = (await ctx.db.query(`SELECT id, slug FROM checks`)).rows[0];
    const a = (await ctx.db.query(`SELECT id, name FROM agents WHERE NOT system LIMIT 1`)).rows[0];
    const counting = new Proxy(ctx.db, {
      get(t, k) {
        if (k !== 'query') return Reflect.get(t, k);
        return (sql: string, ...rest: unknown[]) => {
          if (/percentile_cont/.test(sql)) reads++;
          return (t.query as (...a: unknown[]) => unknown)(sql, ...rest);
        };
      },
    });
    const run = () =>
      evaluateAlerts(
        counting,
        ctx.cfg,
        { checkId: c.id, checkSlug: c.slug, agentId: a.id, agentName: a.name, runUid: 'x' },
        (async () => ({ ok: true, status: 200 })) as never,
      );
    await run();
    const first = reads;
    assert.ok(first > 0);
    await run();
    assert.equal(reads, first, 'the second result used the cached figure');
  });
});
