import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { silentTick } from '../src/agentsilence';
import { RULE_KINDS } from '../src/alertrules';
import { settled } from '../src/background';

// "Nothing is running" is its own condition. A rule for failures must not fire on it, a "no data" rule must, and it clears when an agent reports again.
describe('the no data alert rule', () => {
  let ctx: TestCtx;
  const bodies: string[] = [];
  const hook = (async (_u: string, init: { body: string }) => {
    bodies.push(init.body);
    return { ok: true, status: 200 };
  }) as never;
  const state = async (name: string) =>
    (
      await ctx.db.query(
        `SELECT s.state FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id WHERE r.name = $1`,
        [name],
      )
    ).rows.map((r) => r.state as string);
  before(async () => {
    ctx = await makeApp({}, hook);
    await addCheckVia(ctx, { name: 'Quiet', slug: 'quiet', interval_seconds: '60' });
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
    for (const [name, kind] of [
      ['down', 'consecutive_failures'],
      ['silent', 'no_data'],
    ])
      await ctx.db.query(
        `INSERT INTO alert_rules (name, kind, consecutive, channel_id, org_id) SELECT $1,$2,1,id,$3 FROM alert_channels`,
        [name, kind, org],
      );
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash, org_id, enabled, last_seen) VALUES ('a1','s1','x1',$1,true, now() - interval '1 hour')`,
      [org],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('is a known rule kind', () => assert.ok(RULE_KINDS.includes('no_data')));

  it('fires for silence, not the failure rule, and resolves when an agent reports again', async () => {
    await ctx.db.query(`UPDATE agents SET last_seen = now() - interval '1 hour' WHERE NOT system`);
    assert.equal(await silentTick({ db: ctx.db, cfg: ctx.cfg, fetch: hook }), 1);
    await settled();
    assert.deepEqual(await state('silent'), ['firing']);
    assert.ok(!(await state('down')).includes('firing'), 'silence is not a failure');
    const sent = bodies.length;
    assert.ok(sent >= 1);

    await ctx.db.query(`UPDATE agents SET last_seen = now() WHERE NOT system`);
    await runCheck(ctx, 'quiet', { duration_ms: 50 });
    assert.deepEqual(await state('silent'), ['ok']);
    assert.ok(bodies.length > sent, 'the recovery is sent too');
  });
});
