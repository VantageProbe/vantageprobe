import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { expireTick, scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

describe('site targeting: one agent per site, with failover', () => {
  let ctx: TestCtx;
  let checkId: string;
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  const resetJobs = () =>
    ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '5 minutes'`,
    );
  const jobAgents = async () =>
    (
      await ctx.db.query(
        `SELECT a.name FROM jobs j JOIN agents a ON a.id = j.agent_id WHERE j.status = 'pending' ORDER BY a.name`,
      )
    ).rows.map((r) => r.name);
  const online = (name: string, on = true) =>
    ctx.db.query(
      `UPDATE agents SET last_seen = ${on ? 'now()' : "now() - interval '10 minutes'"} WHERE name = $1`,
      [name],
    );

  before(async () => {
    ctx = await makeApp();
    for (const n of ['hq-b', 'hq-c'])
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, browser) VALUES ($1,'hq',$2,true)`,
        [n, sha256('tok-' + n)],
      );
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash) VALUES ('dallas-a','Dallas',$1)`,
      [sha256('tok-d')],
    );
    for (const a of ['local', 'hq-b', 'hq-c', 'dallas-a']) await online(a);
    const r = await post('/checks', {
      name: 'Site check',
      type: 'http',
      target: 'https://x.test',
      interval_seconds: '60',
      timeout_seconds: '30',
      enabled: 'on',
      scope: 'pick',
      site_mode__hq: 'one',
    });
    assert.equal(r.statusCode, 302);
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site-check'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('stores the site choice and not "every agent"', async () => {
    const c = (await ctx.db.query('SELECT all_agents FROM checks WHERE id = $1', [checkId]))
      .rows[0];
    assert.equal(c.all_agents, false);
    assert.deepEqual(
      (
        await ctx.db.query('SELECT site, every_agent FROM check_sites WHERE check_id = $1', [
          checkId,
        ])
      ).rows,
      [{ site: 'hq', every_agent: false }],
    );
    assertHas(
      (await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}/edit`, headers: ADMIN }))
        .body,
      'option[value="one"][selected]',
    );
  });

  it('queues exactly one run for the site, none for other sites', async () => {
    await scheduleTick(ctx.db);
    assert.equal((await jobAgents()).length, 1);
    await scheduleTick(ctx.db);
    assert.equal((await jobAgents()).length, 1, 'no second job while one is open');
  });

  it('rotates through the agents at the site', async () => {
    const seen = new Set<string>(await jobAgents());
    for (let i = 0; i < 2; i++) {
      await resetJobs();
      await scheduleTick(ctx.db);
      for (const a of await jobAgents()) seen.add(a);
    }
    assert.deepEqual([...seen].sort(), ['hq-b', 'hq-c', 'local']);
  });

  it('skips an offline agent so another takes over', async () => {
    await resetJobs();
    await online('hq-b', false);
    await online('hq-c', false);
    await scheduleTick(ctx.db);
    assert.deepEqual(await jobAgents(), ['local']);
    await resetJobs();
    await online('local', false);
    await online('hq-c');
    await scheduleTick(ctx.db);
    assert.deepEqual(await jobAgents(), ['hq-c']);
  });

  it('frees a queued run when its agent drops off, then hands it to another', async () => {
    await resetJobs();
    await online('hq-c');
    await scheduleTick(ctx.db);
    assert.deepEqual(await jobAgents(), ['hq-c']);
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '2 minutes' WHERE status = 'pending'`,
    );
    await online('hq-c', false);
    await online('hq-b');
    await expireTick(ctx.db);
    assert.deepEqual(await jobAgents(), []);
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '5 minutes' WHERE status = 'expired'`,
    );
    await scheduleTick(ctx.db);
    assert.deepEqual(await jobAgents(), ['hq-b']);
  });

  it('Run now sends one run to the site, not all of it', async () => {
    await resetJobs();
    await online('local');
    await online('hq-b');
    await online('hq-c');
    await post(`/checks/${checkId}/run-now`, {});
    assert.equal((await jobAgents()).length, 1);
  });

  it('runs on every agent at the site when asked', async () => {
    await resetJobs();
    await ctx.db.query(`UPDATE check_sites SET every_agent = true WHERE check_id = $1`, [checkId]);
    await scheduleTick(ctx.db);
    assert.deepEqual(await jobAgents(), ['hq-b', 'hq-c', 'local']);
  });

  it('only sends browser checks to agents that can run a browser', async () => {
    await ctx.db.query(`UPDATE check_sites SET every_agent = false WHERE check_id = $1`, [checkId]);
    await ctx.db.query(`UPDATE checks SET type = 'browser' WHERE id = $1`, [checkId]);
    await ctx.db.query(`UPDATE agents SET browser = false WHERE name = 'local'`);
    for (let i = 0; i < 6; i++) {
      await resetJobs();
      await scheduleTick(ctx.db);
      assert.ok(!(await jobAgents()).includes('local'));
    }
  });
});
