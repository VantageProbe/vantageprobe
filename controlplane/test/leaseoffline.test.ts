/**
 * A job leased to an agent that has stopped checking in is freed after a short wait, not after its whole timeout plus a minute.
 * A job leased to an agent that is still checking in is left alone, and a late result for a freed job is still accepted.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp } from './helpers';
import { expireTick, scheduleTick } from '../src/scheduler';

type Ctx = Awaited<ReturnType<typeof makeApp>>;
const auth = { authorization: 'Bearer syn_testtoken_local' };

describe('leases of agents that went offline', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Gone',
        slug: 'gone',
        type: 'http',
        target: 'https://example.com',
        interval_seconds: '30',
        timeout_seconds: '20',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    assert.equal(r.statusCode, 302);
  });
  after(() => ctx.close());

  async function leaseOne() {
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '1 hour' WHERE status IN ('pending','leased','done','expired')`,
    );
    await scheduleTick(ctx.db);
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: auth,
    });
    assert.equal(r.statusCode, 200);
    return r.json().job_id as number;
  }
  const status = async (id: number) =>
    (await ctx.db.query<{ status: string }>('SELECT status FROM jobs WHERE id = $1', [id])).rows[0]
      .status;

  it('frees the job once the agent has been silent for 90 s', async () => {
    const id = await leaseOne();
    await ctx.db.query(`UPDATE jobs SET leased_at = now() - interval '2 minutes' WHERE id = $1`, [
      id,
    ]);
    await ctx.db.query(
      `UPDATE agents SET last_seen = now() - interval '3 minutes' WHERE id = (SELECT agent_id FROM jobs WHERE id = $1)`,
      [id],
    );
    await expireTick(ctx.db);
    assert.equal(await status(id), 'expired');
  });

  it('leaves the job alone while the agent is checking in', async () => {
    const id = await leaseOne();
    await ctx.db.query(`UPDATE jobs SET leased_at = now() - interval '2 minutes' WHERE id = $1`, [
      id,
    ]);
    await ctx.db.query(
      `UPDATE agents SET last_seen = now() WHERE id = (SELECT agent_id FROM jobs WHERE id = $1)`,
      [id],
    );
    await expireTick(ctx.db);
    assert.equal(await status(id), 'leased');
  });

  it('leaves a freshly leased job alone even if the agent was quiet before it', async () => {
    const id = await leaseOne();
    await ctx.db.query(
      `UPDATE agents SET last_seen = now() - interval '3 minutes' WHERE id = (SELECT agent_id FROM jobs WHERE id = $1)`,
      [id],
    );
    await expireTick(ctx.db);
    assert.equal(await status(id), 'leased');
  });
});
