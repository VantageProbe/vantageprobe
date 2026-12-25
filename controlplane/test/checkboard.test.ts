import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { checkBoard } from '../src/checkboard';
import { assertHas, select } from './dom';

// The checks list as a status board: which checks fail and where, since when, what runs next, problems first.
describe('the checks list as a status board', () => {
  let ctx: TestCtx;
  let org = '';
  const ids: Record<string, string> = {};
  let home = '';
  let paris = '';
  const run = (
    slug: string,
    agent: string,
    agentName: string,
    status: string,
    minsAgo: number,
    n: number,
  ) =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, test_id, org_id, check_id, agent_id, agent_uuid, status, duration_ms, ts)
       VALUES ($1, $1, 't', $2, $3, $4, $5, $6, 120, now() - make_interval(mins => $7))`,
      [`job-${880000 + n}`, org, ids[slug], agentName, agent, status, minsAgo],
    );
  before(async () => {
    ctx = await makeApp();
    for (const [name, slug] of [
      ['Shop', 'shop'],
      ['Docs', 'docs'],
      ['Old', 'old'],
      ['Fresh', 'fresh'],
    ])
      await addCheckVia(ctx, { name, slug, target: `https://${slug}.example.com` });
    for (const r of (await ctx.db.query('SELECT id, name, org_id FROM checks')).rows) {
      ids[String(r.name).toLowerCase()] = r.id;
      org = r.org_id;
    }
    const a = (await ctx.db.query('SELECT id, name FROM agents ORDER BY name LIMIT 1')).rows[0];
    home = a.id;
    paris = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id, last_seen) VALUES ('paris', 'paris', 'x-paris', $1, now()) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
    await ctx.db.query(`UPDATE checks SET enabled = false WHERE id = $1`, [ids.old]);
    // Shop: passed 30 minutes ago at home, then failed twice; Paris passes
    await run('shop', home, a.name, 'passed', 30, 1);
    await run('shop', home, a.name, 'failed', 20, 2);
    await run('shop', home, a.name, 'failed', 10, 3);
    await run('shop', paris, 'paris', 'passed', 5, 4);
    await run('docs', home, a.name, 'passed', 3, 5);
    await run('old', home, a.name, 'failed', 3, 6);
  });
  after(async () => {
    await ctx?.close();
  });

  const states = async () => {
    const checks = (
      await ctx.db.query(
        'SELECT id, enabled, false AS in_maintenance, NULL AS last_status FROM checks',
      )
    ).rows;
    return checkBoard(ctx.db, org, checks);
  };

  it('says which checks fail, in how many places, and since the first failure after the last pass', async () => {
    const b = await states();
    const shop = b.get(ids.shop)!;
    assert.equal(shop.state, 'partial');
    assert.equal(shop.failing, 1);
    assert.equal(shop.places, 2);
    assert.equal(shop.where.length, 1);
    const mins = (Date.now() - new Date(shop.since!).getTime()) / 60_000;
    assert.ok(mins > 19 && mins < 21, `failing for about 20 minutes, got ${mins}`);
    assert.equal(b.get(ids.docs)!.state, 'passing');
    assert.equal(b.get(ids.docs)!.since, null);
    assert.equal(
      b.get(ids.old)!.state,
      'paused',
      'a paused check is paused, whatever its last run',
    );
    assert.equal(b.get(ids.old)!.next_due, null);
    assert.equal(b.get(ids.fresh)!.state, 'none');
    assert.ok(b.get(ids.docs)!.next_due, 'an enabled check with an agent has a next run');
  });

  it('turns red when every place fails, and forgets a place that has not run for a long time', async () => {
    await run('shop', paris, 'paris', 'failed', 1, 7);
    assert.equal((await states()).get(ids.shop)!.state, 'failing');
    // Paris's runs are old now: only the home agent counts, and it fails
    await ctx.db.query(
      `UPDATE run_latest SET ts = now() - interval '3 hours' WHERE agent_uuid = $1`,
      [paris],
    );
    const shop = (await states()).get(ids.shop)!;
    assert.equal(shop.places, 1);
    assert.equal(shop.state, 'failing');
    await ctx.db.query(`UPDATE run_latest SET ts = now() WHERE agent_uuid = $1`, [paris]);
  });

  it('counts a scheduled run that is going', async () => {
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, status, scheduled_for, leased_at) VALUES ($1, $2, 'leased', now(), now())`,
      [ids.docs, home],
    );
    const st = (await states()).get(ids.docs)!;
    assert.equal(st.running, 1);
    assert.equal(st.running_jobs.length, 1, 'the list can open the run');
  });

  it('lists problems first with how long and where, counts each state, and filters by one', async () => {
    const page = (url: string) =>
      ctx.app.inject({ method: 'GET', url, headers: ADMIN }).then((r) => r.body);
    const all = await page('/checks');
    const order = (html: string) =>
      select(html, '.board-list > .item').map((e) => e.attrs['data-state']);
    assert.deepEqual(order(all), ['failing', 'none', 'passing', 'paused']);
    assert.match(all, /class="bstate failing"[^>]*>.*?<b>1<\/b> Failing/s);
    assert.match(all, /<b>1<\/b> Paused/);
    assertHas(all, '.bfail', /^Failing for 2\d min /);
    assertHas(all, '.bfail time[datetime][data-rel="for"]', undefined, 'it goes on counting');
    assert.match(
      all,
      /<a class="brun" href="\/checks\/[0-9a-f-]+\/live\?jobs=\d+" title="Watch this run">Running<\/a>/,
      'Docs is running now, and the word opens the run',
    );
    assert.match(all, /<time data-due="[^"]+"/, 'a countdown for a check that is not running');
    // the filter keeps the other filters, and the A–Z order puts the rows back by name
    const problems = await page('/checks?state=problems');
    assert.deepEqual(order(problems), ['failing']);
    const byName = await page('/checks?order=name');
    assert.deepEqual(
      [...byName.matchAll(/<a href="\/checks\/[^"]+">([^<]+)<\/a><span class="chip">/g)].map(
        (m) => m[1],
      ),
      ['Docs', 'Fresh', 'Old', 'Shop'],
    );
    const none = await page('/checks?state=maintenance');
    assert.match(none, /No checks in maintenance/);
    assert.match(none, /Show every check/);
  });
});
