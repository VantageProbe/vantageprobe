import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_AUTH, makeApp, type TestCtx } from './helpers';
import { queuedMs } from '../src/resultrows';
import { dueTick, newPairsTick } from '../src/scheduler';
import { browserAgents } from '../src/recording';

// An agent runs one browser test at a time: while it says it has no free browser slot it is handed other work, and the browser test waits.
describe('browser tests queue behind the one running', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('hands a browser test only when the agent has a free slot', async () => {
    const { rows: ag } = await ctx.db.query('SELECT id, org_id FROM agents LIMIT 1');
    const org = ag[0].org_id;
    const mk = async (type: string, name: string) =>
      (
        await ctx.db.query(
          `INSERT INTO checks (org_id, slug, name, type, target, interval_seconds, timeout_seconds, enabled, config)
           VALUES ($1,$2,$2,$3,'https://example.com',300,30,true,'{}') RETURNING id`,
          [org, name, type],
        )
      ).rows[0].id;
    const b = await mk('browser', 'queue-browser');
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, scheduled_for) VALUES ($1,$2, now() - interval '5 seconds')`,
      [b, ag[0].id],
    );
    const busy = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0&browser=0',
      headers: AGENT_AUTH,
    });
    assert.equal(busy.statusCode, 204, 'a busy agent is not handed a browser test');
    const free = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.equal(free.statusCode, 200);
    assert.equal(free.json().check.type, 'browser');
  });

  it('measures the wait only when there was one', () => {
    const t = new Date('2026-01-01T00:00:00Z');
    assert.equal(queuedMs(t, new Date(t.getTime() + 500)), undefined);
    assert.equal(queuedMs(t, new Date(t.getTime() + 30_000)), 30_000);
    assert.equal(queuedMs(null, t), undefined);
  });

  it('starts one browser check at a time on an agent, the one waiting longest first, and other types alongside', async () => {
    const { rows: ag } = await ctx.db.query('SELECT id, org_id FROM agents LIMIT 1');
    await ctx.db.query('DELETE FROM jobs');
    await ctx.db.query('DELETE FROM pair_last');
    await ctx.db.query('DELETE FROM checks');
    await ctx.db.query(
      'UPDATE agents SET browser = true, enabled = true, last_seen = now() WHERE id = $1',
      [ag[0].id],
    );
    const ids: string[] = [];
    for (const [name, type] of [
      ['b1', 'browser'],
      ['b2', 'browser'],
      ['b3', 'browser'],
      ['h1', 'http'],
    ]) {
      const r = await ctx.db.query(
        `INSERT INTO checks (org_id, slug, name, type, target, interval_seconds, timeout_seconds, enabled, config, all_agents)
         VALUES ($1,$2,$2,$3,'https://example.com',300,30,true,'{}',true) RETURNING id`,
        [ag[0].org_id, name, type],
      );
      ids.push(r.rows[0].id);
    }
    await newPairsTick(ctx.db, true);
    const open = async () =>
      (
        await ctx.db.query(
          `SELECT c.slug FROM jobs j JOIN checks c ON c.id = j.check_id WHERE j.agent_id = $1 AND j.status IN ('pending','leased') ORDER BY c.slug`,
          [ag[0].id],
        )
      ).rows.map((r) => r.slug);
    assert.deepEqual(await open(), ['b1', 'h1'], 'one browser check, and the http check alongside');
    await newPairsTick(ctx.db, true);
    await dueTick(ctx.db);
    assert.deepEqual(await open(), ['b1', 'h1'], 'the others wait while it holds the agent');
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now() WHERE status IN ('pending','leased')`,
    );
    await newPairsTick(ctx.db, true);
    assert.deepEqual(
      (await open()).filter((x) => x !== 'h1'),
      ['b2'],
      'the next one goes when the first is done',
    );
  });

  it('starts no browser check on an agent someone is recording on, and offers the freest agent first', async () => {
    const { rows: ag } = await ctx.db.query('SELECT id, org_id FROM agents LIMIT 1');
    await ctx.db.query('DELETE FROM jobs');
    await ctx.db.query('DELETE FROM pair_last');
    await ctx.db.query('DELETE FROM record_sessions');
    await ctx.db.query(
      `UPDATE agents SET browser = true, enabled = true, last_seen = now() WHERE id = $1`,
      [ag[0].id],
    );
    const second = (
      await ctx.db.query(
        `INSERT INTO agents (org_id, name, token_hash, site, browser, enabled, last_seen) SELECT org_id, 'second', 'x' || gen_random_uuid(), site, true, true, now() FROM agents WHERE id = $1 RETURNING id`,
        [ag[0].id],
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO record_sessions (org_id, agent_id, created_by, start_url, status) VALUES ($1, $2, 'u', 'https://example.com', 'running')`,
      [ag[0].org_id, ag[0].id],
    );
    const list = await browserAgents(ctx.db, ag[0].org_id);
    assert.equal(list[0].id, second, 'the agent nobody records on comes first');
    assert.match(list.find((a) => a.id === ag[0].id)!.note, /recording/);
    await ctx.db.query('DELETE FROM checks');
    await ctx.db.query(
      `INSERT INTO checks (org_id, slug, name, type, target, interval_seconds, timeout_seconds, enabled, config, all_agents)
       VALUES ($1,'rec-b','rec-b','browser','https://example.com',300,30,true,'{}',true)`,
      [ag[0].org_id],
    );
    await newPairsTick(ctx.db, true);
    const where = (
      await ctx.db.query(
        `SELECT agent_id FROM jobs j JOIN checks c ON c.id = j.check_id WHERE c.slug = 'rec-b'`,
      )
    ).rows.map((r) => r.agent_id);
    assert.deepEqual(where, [second], 'only the agent that is free gets the check');
    await ctx.db.query(`UPDATE record_sessions SET status = 'ended'`);
    await ctx.db.query('DELETE FROM jobs');
    await ctx.db.query('DELETE FROM pair_last');
    await newPairsTick(ctx.db, true);
    const after = (
      await ctx.db.query(
        `SELECT count(*)::int AS n FROM jobs j JOIN checks c ON c.id = j.check_id WHERE c.slug = 'rec-b'`,
      )
    ).rows[0].n;
    assert.equal(after, 2, 'once the recording ends both agents run it');
  });
});
