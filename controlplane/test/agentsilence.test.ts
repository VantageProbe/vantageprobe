import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, fakeDns, makeApp, type TestCtx } from './helpers';
import { silentTick } from '../src/agentsilence';
import { currentStates, slaReport } from '../src/sla';

describe('checks whose agents stopped reporting', () => {
  let ctx: TestCtx;
  let id = '';
  const deps = () => ({ db: ctx.db, cfg: ctx.cfg, dns: fakeDns });
  const silentRuns = async () =>
    (
      await ctx.db.query(
        `SELECT status, error FROM runs WHERE check_id = $1 AND suite = 'agent-silent'`,
        [id],
      )
    ).rows;
  const seen = (sql: string) =>
    ctx.db.query(`UPDATE agents SET last_seen = ${sql} WHERE NOT system`);
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Silent', interval_seconds: '60' });
    id = (await ctx.db.query(`SELECT id FROM checks WHERE name = 'Silent'`)).rows[0].id;
    const org = (await ctx.db.query(`SELECT org_id FROM checks WHERE id = $1`, [id])).rows[0]
      .org_id;
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash, org_id, enabled) VALUES ('a1','s1','x1',$1,true), ('a2','s1','x2',$1,true)`,
      [org],
    );
  });
  after(async () => {
    await ctx.app.close();
    await ctx.db.end();
  });

  it('leaves agents that were never seen, and recent ones, alone', async () => {
    assert.equal(await silentTick(deps()), 0);
    await seen(`now() - interval '2 minutes'`);
    assert.equal(await silentTick(deps()), 0);
  });

  it('does nothing while one agent is still reporting', async () => {
    await ctx.db.query(`UPDATE agents SET last_seen = now() - interval '1 hour' WHERE name = 'a1'`);
    await ctx.db.query(`UPDATE agents SET last_seen = now() WHERE name = 'a2'`);
    assert.equal(await silentTick(deps()), 0);
  });

  it('records one failed run once every agent has been quiet too long, and not again inside the interval', async () => {
    await seen(`now() - interval '1 hour'`);
    assert.equal(await silentTick(deps()), 1);
    const r = await silentRuns();
    assert.equal(r.length, 1);
    assert.equal(r[0].status, 'failed');
    assert.match(r[0].error, /No agent has reported for 60 minutes/);
    assert.equal(await silentTick(deps()), 0, 'once per interval');
  });

  it('does not charge the target: no downtime in the availability report, and the status reads unknown, not down', async () => {
    const org = (await ctx.db.query(`SELECT org_id FROM checks WHERE id = $1`, [id])).rows[0]
      .org_id;
    const from = new Date(Date.now() - 86400_000);
    const to = new Date(Date.now() + 60_000);
    const row = (await slaReport(ctx.db, org, from, to, { checkIds: [id] }))[0];
    assert.equal(row.total, 0, 'the silent run is not counted as a run of the target');
    assert.equal((await currentStates(ctx.db, org, [id])).get(id), 'unknown');
  });
});
