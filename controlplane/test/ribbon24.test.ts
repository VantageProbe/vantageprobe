import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { ribbon24 } from '../src/views';

describe('the strip beside a check’s “24 h” figure covers 24 hours', () => {
  it('draws 48 half hours: red where any run failed, filled where runs passed, empty where nothing ran', () => {
    const slots = Array.from({ length: 48 }, () => ({ runs: 0, failed: 0 }));
    slots[47] = { runs: 3, failed: 1 };
    slots[40] = { runs: 4, failed: 0 };
    const html = String(ribbon24(slots));
    assert.equal((html.match(/<i /g) ?? []).length, 48);
    assert.equal((html.match(/<i class="f"/g) ?? []).length, 1);
    assert.equal((html.match(/<i class=""/g) ?? []).length, 1);
    assert.equal((html.match(/<i class="e"/g) ?? []).length, 46);
    assert.match(html, /aria-label="the last 24 hours, in half hours"/);
    assert.match(html, /3 runs, 1 failed, the last half hour/);
    assert.match(html, /4 runs, all passed, 3 h 30 min ago/);
  });

  describe('on the page', () => {
    let ctx: TestCtx;
    before(async () => {
      ctx = await makeApp();
      await addCheckVia(ctx, { name: 'Strip', slug: 'strip' });
      const c = (await ctx.db.query(`SELECT id, org_id FROM checks WHERE slug = 'strip'`)).rows[0];
      const agent = (
        await ctx.db.query(`SELECT id, name, site FROM agents WHERE NOT system LIMIT 1`)
      ).rows[0];
      const run = (i: number, ago: string, status: string) =>
        ctx.db.query(
          `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms)
           VALUES ($1, $1, now() - $2::interval, $3, $4, $5, $6, $7, 'strip', $8, 100)`,
          [`strip-${i}`, ago, c.id, c.org_id, agent.id, agent.name, agent.site, status],
        );
      await run(1, '10 minutes', 'failed'); // inside the last day
      await run(2, '3 hours', 'passed');
      await run(3, '8 hours', 'failed'); // a run is 48 runs back for a busy check, but 8 hours back is still today
      await run(4, '30 hours', 'failed'); // not inside the last day: not drawn
    });
    after(async () => {
      await ctx.close();
    });

    it('shows the failures of the last day and none from before it', async () => {
      const page = (await ctx.app.inject({ method: 'GET', url: '/checks', headers: ADMIN })).body;
      const strip =
        /<span class="ribbon"[^>]*aria-label="the last 24 hours, in half hours">(.*?)<\/span>/.exec(
          page,
        );
      assert.ok(strip, 'the strip says what it covers');
      const bars = strip![1].match(/<i [^>]*>/g)!;
      assert.equal(bars.length, 48);
      assert.equal(
        bars.filter((b) => b.includes('class="f"')).length,
        2,
        'the two failures inside the day, and not the one 30 hours back',
      );
      assert.equal(
        bars.filter((b) => b.includes('class=""')).length,
        1,
        'the one slot of passing runs',
      );
    });
  });
});
