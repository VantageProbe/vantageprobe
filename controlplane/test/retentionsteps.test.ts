import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { retentionTick } from '../src/scheduler';
import { makeApp, type TestCtx } from './helpers';

describe('retention', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps cleaning when one step fails, and deletes in slices', async () => {
    const orgId = (await ctx.db.query(`SELECT id FROM orgs LIMIT 1`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_events (org_id, ts, rule_name, state, message)
       SELECT $1, now() - interval '400 days', 'r', 'firing', 'old' FROM generate_series(1, 12)`,
      [orgId],
    );
    const before = Number(
      (
        await ctx.db.query(
          `SELECT count(*) FROM alert_events WHERE ts < now() - interval '300 days'`,
        )
      ).rows[0].count,
    );
    // the sessions step fails; everything after it must still run
    const broken = new Proxy(ctx.db, {
      get(t, k, r) {
        if (k === 'query')
          return (sql: string, ...rest: unknown[]) =>
            /DELETE FROM sessions/.test(String(sql))
              ? Promise.reject(new Error('boom'))
              : (t.query as (...a: unknown[]) => unknown)(sql, ...rest);
        return Reflect.get(t, k, r);
      },
    });
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errors.push(a.join(' '));
    try {
      await retentionTick(broken, ctx.cfg);
    } finally {
      console.error = orig;
    }
    assert.ok(
      errors.some((e) => e.includes('retention (sessions)')),
      errors.join('\n'),
    );
    const left = Number(
      (
        await ctx.db.query(
          `SELECT count(*) FROM alert_events WHERE ts < now() - interval '300 days'`,
        )
      ).rows[0].count,
    );
    assert.ok(left <= before, 'later steps still ran');
    assert.ok(before > 0, 'the test rows were inserted');
    assert.equal(left, 0);
  });
});
