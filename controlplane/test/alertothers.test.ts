import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, lookAtRules, makeApp, type TestCtx } from './helpers';
import type { FetchLike } from '../src/destinations';
import { sha256 } from '../src/auth';

// An alert for one location says how the others are doing, so "Paris is failing" is not read as "the check is down".
describe('an alert for one location names the state of the others', () => {
  let ctx: TestCtx;
  let checkId = '';
  const messages: string[] = [];
  const agents: Array<{ id: string; name: string }> = [];
  let n = 0;
  const fetchFn: FetchLike = async (_u, init) => {
    messages.push(JSON.parse(init.body).message);
    return { ok: true, status: 200 };
  };
  const report = async (a: { id: string; name: string }, status: 'passed' | 'failed') => {
    const uid = `o-${++n}`;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, test_id, status, duration_ms) VALUES ($1,$1,now(),$2,$3,$4,'site',$5,100)`,
      [uid, checkId, a.id, a.name, status],
    );
    await lookAtRules({ db: ctx.db, cfg: ctx.cfg, fetch: fetchFn }, checkId, a.id);
  };
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' });
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    for (const name of ['paris', 'tokyo', 'lima']) {
      agents.push(
        (
          await ctx.db.query(
            `INSERT INTO agents (name, site, token_hash, enabled, org_id) VALUES ($1, $1, $2, true, $3) RETURNING id, name`,
            [name, sha256(name), c.org_id],
          )
        ).rows[0],
      );
    }
    const ch = (
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook', 'webhook', 'https://h.test/x', $1) RETURNING id`,
        [c.org_id],
      )
    ).rows[0].id;
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/alerts/rules',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Failing',
        check_id: checkId,
        kind: 'consecutive_failures',
        threshold: '0',
        consecutive: '1',
        channel_id: ch,
      }),
    });
    assert.equal(r.statusCode, 302, r.body);
  });
  after(async () => {
    await ctx.close();
  });

  it('says the other locations are passing', async () => {
    for (const a of agents) await report(a, 'passed');
    await report(agents[0], 'failed');
    assert.equal(messages.length, 1);
    assert.match(
      messages[0],
      /^\[FIRING\] Failing: Site from paris: failed\. The other 2 locations are passing\. https:/,
    );
  });

  it('says when another location is failing too', async () => {
    await report(agents[1], 'failed');
    assert.equal(messages.length, 2);
    assert.match(
      messages[1],
      /^\[FIRING\] Failing: Site from tokyo: failed\. 1 of the other 2 locations is failing too\. https:/,
    );
  });
});
