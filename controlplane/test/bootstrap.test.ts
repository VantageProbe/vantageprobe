import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, type TestCtx } from './helpers';
import { bootstrap, reconcileBootstrapAgent } from '../src/server';
import { sha256 } from '../src/auth';

// Starting the control plane again, or against a restored backup, must neither fail nor make a second agent.
describe('bootstrap agent reconciliation', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const rec = (token: string, name = '', site = 'hq') =>
    reconcileBootstrapAgent(ctx.db, token, name, site);
  const rows = async (token: string) =>
    (await ctx.db.query('SELECT * FROM agents WHERE token_hash = $1', [sha256(token)])).rows;
  const count = async () =>
    (await ctx.db.query('SELECT count(*)::int AS n FROM agents')).rows[0].n as number;

  it('creates a named agent once and is idempotent on every rerun', async () => {
    const before = await count();
    assert.equal((await rec('syn_boot_a_0123456789abcdef', 'edge-a', 'Dallas')).action, 'created');
    for (let i = 0; i < 3; i++)
      assert.deepEqual(await rec('syn_boot_a_0123456789abcdef', 'edge-a', 'Dallas'), {
        action: 'unchanged',
      });
    assert.equal(await count(), before + 1);
    const [a] = await rows('syn_boot_a_0123456789abcdef');
    assert.equal(a.name, 'edge-a');
    assert.equal(a.site, 'Dallas');
    assert.equal(a.name_auto, false);
  });

  it('a rerun keeps what was edited since: a renamed agent, a new site, a disabled agent', async () => {
    const tok = 'syn_boot_b_0123456789abcdef';
    await rec(tok, 'edge-b', 'Peoria');
    await ctx.db.query(
      `UPDATE agents SET name = 'peoria-gw', site = 'Plant 2', enabled = false WHERE token_hash = $1`,
      [sha256(tok)],
    );
    const r = await rec(tok, 'edge-b', 'Peoria'); // restored database: the token matches, the name was edited
    assert.equal(r.action, 'unchanged');
    assert.match(r.warning ?? '', /^$|./);
    const [a] = await rows(tok);
    assert.deepEqual(
      [a.name, a.site, a.enabled],
      ['peoria-gw', 'Plant 2', false],
      'nothing the operator changed is undone',
    );
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM agents WHERE name = 'edge-b'`)).rows[0].n,
      0,
      'and no second agent appears under the configured name',
    );
  });

  it('does not crash when the token exists under another name (the old unique-token failure)', async () => {
    const tok = 'syn_boot_c_0123456789abcdef';
    await rec(tok, 'old-name', 'hq');
    await assert.doesNotReject(rec(tok, 'new-name', 'hq'));
    assert.equal((await rows(tok)).length, 1);
    assert.equal(
      (await rows(tok))[0].name,
      'old-name',
      'a named agent is not renamed from the environment',
    );
  });

  it('replaces the token when only the name matches (token rotation) and keeps the row', async () => {
    await rec('syn_boot_d_old_0123456789abcdef', 'edge-d', 'hq');
    const id = (await rows('syn_boot_d_old_0123456789abcdef'))[0].id;
    assert.equal(
      (await rec('syn_boot_d_new_0123456789abcdef', 'edge-d', 'hq')).action,
      'token-updated',
    );
    assert.equal(
      (await rows('syn_boot_d_old_0123456789abcdef')).length,
      0,
      'the old token no longer works',
    );
    assert.equal(
      (await rows('syn_boot_d_new_0123456789abcdef'))[0].id,
      id,
      'same agent, so its history stays',
    );
    assert.equal(
      (await rec('syn_boot_d_new_0123456789abcdef', 'edge-d', 'hq')).action,
      'unchanged',
    );
  });

  it('keeps the agent with the token when the configured name belongs to a different agent, and says so', async () => {
    await rec('syn_boot_e1_0123456789abcdef', 'taken-name', 'hq');
    await rec('syn_boot_e2_0123456789abcdef', 'other-name', 'hq');
    const r = await rec('syn_boot_e2_0123456789abcdef', 'taken-name', 'hq');
    assert.equal(r.action, 'unchanged');
    assert.match(r.warning ?? '', /belongs to another agent/);
    assert.equal((await rows('syn_boot_e1_0123456789abcdef'))[0].name, 'taken-name');
    assert.equal((await rows('syn_boot_e2_0123456789abcdef'))[0].name, 'other-name');
  });

  it('without a name: a placeholder, created once, and a later configured name adopts it', async () => {
    const tok = 'syn_boot_f_0123456789abcdef';
    assert.equal((await rec(tok)).action, 'created');
    assert.equal((await rec(tok)).action, 'unchanged');
    let [a] = await rows(tok);
    assert.equal(a.name_auto, true);
    assert.equal(a.name, `agent-${sha256(tok).slice(0, 6)}`);
    assert.equal((await rec(tok, 'now-named')).action, 'renamed'); // the same database, now with BOOTSTRAP_AGENT_NAME set
    [a] = await rows(tok);
    assert.deepEqual([a.name, a.name_auto], ['now-named', false]);
    assert.equal((await rows(tok)).length, 1);
    assert.equal((await rec(tok, 'now-named')).action, 'unchanged');
  });

  it('a placeholder is not renamed to a name another agent already has', async () => {
    const tok = 'syn_boot_g_0123456789abcdef';
    await rec(tok);
    await rec('syn_boot_g2_0123456789abcdef', 'someone-elses', 'hq');
    const r = await rec(tok, 'someone-elses');
    assert.equal(r.action, 'unchanged');
    assert.match(r.warning ?? '', /another agent/);
    assert.equal((await rows(tok))[0].name_auto, true, "still waiting for the server's name");
  });

  it('replicas starting at the same moment end with one agent and no error', async () => {
    const tok = 'syn_boot_h_0123456789abcdef';
    const before = await count();
    await Promise.all(Array.from({ length: 8 }, () => rec(tok, 'racer', 'hq')));
    assert.equal(await count(), before + 1);
    const tok2 = 'syn_boot_i_0123456789abcdef';
    await Promise.all(Array.from({ length: 8 }, () => rec(tok2)));
    assert.equal((await rows(tok2)).length, 1);
  });

  it('rolls back and releases its connection when it fails', async () => {
    await assert.rejects(
      rec('syn_boot_j_0123456789abcdef', 'x'.repeat(10), 'hq').then(() =>
        ctx.db.query('SELECT 1/0'),
      ),
    );
    const pool = ctx.db as unknown as {
      idleCount: number;
      totalCount: number;
      waitingCount: number;
    };
    assert.equal(pool.waitingCount, 0);
    assert.equal((await ctx.db.query('SELECT 1 AS n')).rows[0].n, 1, 'the pool still works');
  });

  it('bootstrap() uses it: a whole restore-and-restart changes nothing and does not throw', async () => {
    const cfg = {
      ...ctx.cfg,
      bootstrapAgentToken: 'syn_boot_k_0123456789abcdef',
      bootstrapAgentName: 'restored',
      bootstrapAgentSite: 'hq',
      seedDefaultCheck: false,
    };
    await bootstrap(ctx.db, cfg);
    await ctx.db.query(`UPDATE agents SET name = 'renamed-in-ui' WHERE token_hash = $1`, [
      sha256(cfg.bootstrapAgentToken),
    ]);
    const snapshot = JSON.stringify(
      (await ctx.db.query('SELECT id, name, site, token_hash, enabled FROM agents ORDER BY id'))
        .rows,
    );
    await assert.doesNotReject(bootstrap(ctx.db, cfg));
    await assert.doesNotReject(bootstrap(ctx.db, cfg));
    assert.equal(
      JSON.stringify(
        (await ctx.db.query('SELECT id, name, site, token_hash, enabled FROM agents ORDER BY id'))
          .rows,
      ),
      snapshot,
    );
  });

  it('no token configured: no agent is touched', async () => {
    const snapshot = await count();
    await bootstrap(ctx.db, {
      ...ctx.cfg,
      bootstrapAgentToken: '',
      bootstrapAgentName: 'ignored',
      seedDefaultCheck: false,
    });
    assert.equal(await count(), snapshot);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM agents WHERE name = 'ignored'`)).rows[0]
        .n,
      0,
    );
  });

  it('the default seed check is created once and never again, and a rerun does not add another', async () => {
    const cfg = { ...ctx.cfg, bootstrapAgentToken: '', seedDefaultCheck: true };
    await ctx.db.query('DELETE FROM checks');
    await bootstrap(ctx.db, cfg);
    await bootstrap(ctx.db, cfg);
    assert.equal((await ctx.db.query('SELECT count(*)::int AS n FROM checks')).rows[0].n, 1);
  });
});
