import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { windowAvailability } from '../src/sla';
import { FAST, SLOW, shortWindow } from '../src/slo';

describe('availability over a window', () => {
  let ctx: TestCtx;
  let orgId: string;
  let checkId: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Site',
      slug: 'site',
      type: 'http',
      target: 'https://site.example.com',
      interval_seconds: '60',
    });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    const run = async (n: number, status: string, daysAgo: number) => {
      for (let i = 0; i < n; i++)
        await ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, org_id) VALUES ($1, $1, now() - make_interval(days => $2, mins => $3), $4, 't', $5, $6)`,
          [`u-${daysAgo}-${status}-${i}`, daysAgo, i, checkId, status, orgId],
        );
    };
    await run(1, 'failed', 1); // a quiet day with one run, and it failed
    await run(9, 'passed', 0); // a busy day with nine, all passed
  });
  after(async () => {
    await ctx.close();
  });

  it('is passed runs over all runs, so a busy day outweighs a quiet one', async () => {
    const a = await windowAvailability(ctx.db, orgId, [checkId], 90);
    assert.equal(
      a.get(checkId),
      90,
      'nine of ten runs passed; the average of the two days (0% and 100%) would say 50%',
    );
  });
});

describe('SLO alert windows (Google SRE workbook, multiwindow multi-burn-rate)', () => {
  it('uses the book’s pairs: 14.4 over 1 h and 5 min, 6 over 6 h and 30 min', () => {
    assert.deepEqual(FAST, { long: 60, short: 5, burn: 14.4 });
    assert.deepEqual(SLOW, { long: 360, short: 30, burn: 6 });
    assert.equal(FAST.short, FAST.long / 12);
    assert.equal(SLOW.short, SLOW.long / 12);
  });
  it('stretches a short window to hold three runs of the slowest check, never shortens it', () => {
    assert.equal(shortWindow(FAST, 60), 5);
    assert.equal(shortWindow(FAST, 300), 15);
    assert.equal(shortWindow(SLOW, 300), 30);
    assert.equal(shortWindow(SLOW, 900), 45);
  });
});
