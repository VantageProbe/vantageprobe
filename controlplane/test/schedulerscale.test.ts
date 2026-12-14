import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, type TestCtx } from './helpers';
import { dueTick, newPairsTick, scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';

// The scheduler reads what is due (pair_last, check_sites.next_due) instead of walking every check against every agent and the whole job history.
describe('scheduling reads what is due', () => {
  let ctx: TestCtx;
  let org: string;
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const agent = async (name: string, site = 'hq', browser = false) =>
    (
      await q(
        `INSERT INTO agents (name, site, token_hash, browser, last_seen, org_id) VALUES ($1,$2,$3,$4,now(),$5) RETURNING id`,
        [name, site, sha256('t' + name), browser, org],
      )
    ).rows[0].id as string;
  const check = async (slug: string, o: { interval?: number; all?: boolean; type?: string } = {}) =>
    (
      await q(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, all_agents, org_id) VALUES ($1,$1,$2,'https://x.test',$3,$4,$5) RETURNING id`,
        [slug, o.type ?? 'http', o.interval ?? 60, o.all ?? false, org],
      )
    ).rows[0].id as string;
  const open = async (id: string) =>
    (
      await q(
        `SELECT a.name FROM jobs j JOIN agents a ON a.id = j.agent_id WHERE j.check_id = $1 AND j.status = 'pending' ORDER BY a.name`,
        [id],
      )
    ).rows.map((r) => r.name as string);
  const finish = (id: string, ago = '1 second') =>
    q(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '${ago}' WHERE check_id = $1`,
      [id],
    );

  before(async () => {
    ctx = await makeApp();
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    await q('DELETE FROM jobs');
  });
  after(async () => {
    await ctx.close();
  });

  it('starts a new pair once, and not again until its interval has passed', async () => {
    const c = await check('s-once', { all: true });
    const a = await agent('once-a');
    await newPairsTick(ctx.db, true);
    await dueTick(ctx.db);
    assert.deepEqual(
      (await open(c)).filter((n) => n === 'once-a'),
      ['once-a'],
    );
    await dueTick(ctx.db);
    await newPairsTick(ctx.db, true);
    await dueTick(ctx.db);
    assert.equal(
      (await open(c)).filter((n) => n === 'once-a').length,
      1,
      'no second job while one is open',
    );
    await finish(c); // finished a second ago, interval 60 s
    await dueTick(ctx.db);
    assert.equal((await open(c)).filter((n) => n === 'once-a').length, 0, 'not due yet');
    await finish(c, '2 minutes');
    await dueTick(ctx.db);
    assert.equal((await open(c)).filter((n) => n === 'once-a').length, 1, 'due again');
    assert.ok(
      (await q('SELECT 1 FROM pair_last WHERE check_id = $1 AND agent_id = $2', [c, a]))
        .rowCount === 1,
    );
  });

  it('the due time follows the job, and a shorter interval takes effect at once', async () => {
    const c = await check('s-interval', { interval: 3600 });
    const a = await agent('int-a');
    await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [c, a]);
    await scheduleTick(ctx.db);
    await finish(c, '5 minutes');
    await dueTick(ctx.db);
    assert.equal((await open(c)).length, 0, 'an hourly check that ran 5 minutes ago is not due');
    await q('UPDATE checks SET interval_seconds = 60 WHERE id = $1', [c]);
    await dueTick(ctx.db);
    assert.deepEqual(await open(c), ['int-a'], 'shortening the interval to 60 s makes it due now');
  });

  it('only walks the assignments when something changed (and when forced)', async () => {
    await newPairsTick(ctx.db, true);
    assert.equal(await newPairsTick(ctx.db), false, 'nothing changed: no walk');
    await check('s-gen', { all: true });
    assert.equal(await newPairsTick(ctx.db), true, 'a new check is noticed');
    assert.equal(await newPairsTick(ctx.db), false);
    await agent('gen-agent');
    assert.equal(await newPairsTick(ctx.db), true, 'a new agent is noticed');
    await q(`UPDATE agents SET last_seen = now() WHERE name = 'gen-agent'`);
    assert.equal(await newPairsTick(ctx.db), false, 'a heartbeat is not a change');
  });

  it('picks agents the three ways a check can, and respects browser capability and disabled checks', async () => {
    const all = await check('s-all', { all: true }),
      picked = await check('s-picked'),
      site = await check('s-sitewide');
    const web = await agent('way-web'),
      br = await agent('way-browser', 'hq', true),
      other = await agent('way-other', 'far');
    await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [picked, other]);
    await q(`INSERT INTO check_sites (check_id, site, every_agent) VALUES ($1,'hq',true)`, [site]);
    const browserCheck = await check('s-browser', { all: true, type: 'browser' }),
      off = await check('s-off', { all: true });
    await q('UPDATE checks SET enabled = false WHERE id = $1', [off]);
    await scheduleTick(ctx.db);
    assert.ok((await open(all)).includes('way-web') && (await open(all)).includes('way-other'));
    assert.deepEqual(await open(picked), ['way-other']);
    assert.ok(
      (await open(site)).includes('way-web') &&
        (await open(site)).includes('way-browser') &&
        !(await open(site)).includes('way-other'),
      'every agent at the site only',
    );
    const b = await open(browserCheck);
    assert.ok(
      b.includes('way-browser') && !b.includes('way-web'),
      'browser checks only go to browser agents',
    );
    assert.deepEqual(await open(off), [], 'a disabled check never runs');
    void web;
    void br;
  });

  it('forgets a pair that no longer applies, and starts it again if it comes back', async () => {
    const c = await check('s-prune');
    const a = await agent('prune-a');
    await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [c, a]);
    await scheduleTick(ctx.db);
    await q('DELETE FROM check_agents WHERE check_id = $1', [c]);
    await finish(c, '1 hour');
    await q(`UPDATE pair_last SET next_due = now() - interval '30 minutes' WHERE check_id = $1`, [
      c,
    ]);
    await dueTick(ctx.db);
    assert.deepEqual(
      await open(c),
      [],
      'an unassigned pair is not run even before it is forgotten',
    );
    await newPairsTick(ctx.db, true);
    assert.equal(
      (await q('SELECT 1 FROM pair_last WHERE check_id = $1', [c])).rowCount,
      0,
      'forgotten once overdue',
    );
    await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [c, a]);
    await scheduleTick(ctx.db);
    assert.deepEqual(await open(c), ['prune-a'], 'assigned again: it runs');
  });

  it('a site run is counted across the site, and the next one goes to the agent that waited longest', async () => {
    const c = await check('s-site1');
    await agent('st-a', 'sitex');
    await agent('st-b', 'sitex');
    await q(`INSERT INTO check_sites (check_id, site, every_agent) VALUES ($1,'sitex',false)`, [c]);
    await scheduleTick(ctx.db);
    const first = await open(c);
    assert.equal(first.length, 1);
    await finish(c);
    await scheduleTick(ctx.db);
    assert.equal(
      (await open(c)).length,
      0,
      'the site ran it a second ago: not due, whichever agent ran it',
    );
    await finish(c, '2 minutes');
    await scheduleTick(ctx.db);
    const second = await open(c);
    assert.equal(second.length, 1);
    assert.notEqual(second[0], first[0], 'rotates');
  });

  it('a manual run pulled forward moves the due time with it', async () => {
    const c = await check('s-pull');
    const a = await agent('pull-a');
    await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [c, a]);
    await scheduleTick(ctx.db);
    const before = (await q('SELECT next_due FROM pair_last WHERE check_id = $1', [c])).rows[0]
      .next_due as Date;
    await q(
      `UPDATE jobs SET scheduled_for = scheduled_for - interval '30 seconds' WHERE check_id = $1`,
      [c],
    );
    const after = (await q('SELECT next_due FROM pair_last WHERE check_id = $1', [c])).rows[0]
      .next_due as Date;
    assert.ok(
      before.getTime() - after.getTime() >= 29_000,
      'the trigger followed the changed scheduled_for',
    );
  });

  it('deleting a check or an agent removes its schedule state', async () => {
    const c = await check('s-del');
    const a = await agent('del-a');
    await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [c, a]);
    await scheduleTick(ctx.db);
    assert.equal((await q('SELECT 1 FROM pair_last WHERE check_id = $1', [c])).rowCount, 1);
    await q('DELETE FROM jobs WHERE check_id = $1', [c]);
    await q('DELETE FROM agents WHERE id = $1', [a]);
    assert.equal((await q('SELECT 1 FROM pair_last WHERE check_id = $1', [c])).rowCount, 0);
    await q('DELETE FROM checks WHERE id = $1', [c]);
  });

  it('first walk over a large set is one batch, and a tick over it reads only what is due', async () => {
    await q('DELETE FROM jobs');
    await q('DELETE FROM pair_last');
    const ag: string[] = [];
    for (let i = 0; i < 60; i++) ag.push(await agent(`bulk-${i}`, `bulk-site-${i % 6}`));
    const cs: string[] = [];
    for (let i = 0; i < 80; i++) cs.push(await check(`bulk-${i}`, { all: i < 20 }));
    for (let i = 20; i < 80; i++)
      for (let k = 0; k < 4; k++)
        await q('INSERT INTO check_agents (check_id, agent_id) VALUES ($1,$2)', [
          cs[i],
          ag[(i + k * 7) % 60],
        ]);
    const t = Date.now();
    await newPairsTick(ctx.db, true);
    await dueTick(ctx.db);
    assert.ok(Date.now() - t < 5000);
    const pairs = (await q('SELECT count(*)::int AS n FROM pair_last')).rows[0].n,
      jobs = (await q('SELECT count(*)::int AS n FROM jobs')).rows[0].n;
    assert.equal(pairs, jobs, 'every pair has exactly one job');
    assert.ok(pairs >= 20 * 60, 'the all-agent checks reach every agent');
    const t2 = process.hrtime.bigint();
    await dueTick(ctx.db);
    assert.ok(Number(process.hrtime.bigint() - t2) / 1e6 < 250, 'a tick with nothing due is quick');
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM jobs')).rows[0].n,
      jobs,
      'and creates nothing',
    );
  });
});
