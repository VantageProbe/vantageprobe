import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';

// run_latest holds the newest result of each (check, agent), kept by triggers on runs so no writer can forget it.
describe('run_latest', () => {
  let ctx: TestCtx;
  let org: string;
  let check: string;
  let a1: string;
  let a2: string;
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const run = (uid: string, agent: string, ago: string, status = 'passed', extra = '') =>
    q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms, error) VALUES ($1,$1, now() - interval '${ago}', $2,$3,$4,(SELECT name FROM agents WHERE id=$4),'hq','t',$5,100,$6)`,
      [uid, check, org, agent, status, extra || null],
    );
  const latest = async (agent: string) =>
    (await q('SELECT * FROM run_latest WHERE check_id = $1 AND agent_uuid = $2', [check, agent]))
      .rows[0];

  before(async () => {
    ctx = await makeApp();
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    check = (
      await q(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('rl','RL','http','https://x.test',60,$1) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    a1 = (
      await q(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('rl-a','hq',$1,$2) RETURNING id`,
        [sha256('rl-a'), org],
      )
    ).rows[0].id;
    a2 = (
      await q(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('rl-b','hq',$1,$2) RETURNING id`,
        [sha256('rl-b'), org],
      )
    ).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('follows inserts: the newest run wins, an older one arriving late does not replace it', async () => {
    await run('rl-1', a1, '10 minutes');
    assert.equal((await latest(a1)).uid, 'rl-1');
    await run('rl-2', a1, '5 minutes', 'failed', 'boom');
    const l = await latest(a1);
    assert.deepEqual([l.uid, l.status, l.error, l.agent_name], ['rl-2', 'failed', 'boom', 'rl-a']);
    await run('rl-0', a1, '20 minutes');
    assert.equal((await latest(a1)).uid, 'rl-2', 'an older result does not move it back');
    assert.equal(
      (
        await q(
          'SELECT count(*)::int AS n FROM run_latest WHERE check_id = $1 AND agent_uuid = $2',
          [check, a1],
        )
      ).rows[0].n,
      1,
    );
  });

  it('keeps one row per agent, and a batch insert lands the newest of each', async () => {
    await q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, duration_ms)
             SELECT 'rl-b' || g, 'rl-b' || g, now() - (g || ' minutes')::interval, $1, $2, $3, 'rl-b', 'hq', 't', 'passed', 100 FROM generate_series(1, 50) g`,
      [check, org, a2],
    );
    const l = await latest(a2);
    assert.equal(l.uid, 'rl-b1');
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM run_latest WHERE check_id = $1', [check])).rows[0].n,
      2,
    );
  });

  it('a corrected result is corrected here too, but only for the latest run', async () => {
    await q(`UPDATE runs SET status = 'failed', error = 'late' WHERE uid = 'rl-b1'`);
    assert.deepEqual([(await latest(a2)).status, (await latest(a2)).error], ['failed', 'late']);
    await q(`UPDATE runs SET status = 'failed' WHERE uid = 'rl-b9'`);
    assert.equal((await latest(a2)).uid, 'rl-b1');
    assert.equal((await latest(a2)).status, 'failed');
  });

  it('records maintenance, and goes away with its check or agent', async () => {
    const a3 = (
      await q(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('rl-c','hq',$1,$2) RETURNING id`,
        [sha256('rl-c'), org],
      )
    ).rows[0].id;
    await q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status, maintenance) VALUES ('rl-m','rl-m',now(),$1,$2,$3,'rl-c','hq','t','failed',true)`,
      [check, org, a3],
    );
    assert.equal((await latest(a3)).maintenance, true);
    await q('DELETE FROM agents WHERE id = $1', [a3]);
    assert.equal(await latest(a3), undefined);
    const c2 = (
      await q(
        `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('rl2','RL2','http','https://x.test',60,$1) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    await q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, agent_site, test_id, status) VALUES ('rl-x','rl-x',now(),$1,$2,$3,'rl-a','hq','t','passed')`,
      [c2, org, a1],
    );
    await q('DELETE FROM checks WHERE id = $1', [c2]);
    assert.equal((await q('SELECT 1 FROM run_latest WHERE check_id = $1', [c2])).rowCount, 0);
  });

  it('the overview and the check page read it', async () => {
    const home = await ctx.app.inject({ method: 'GET', url: '/', headers: ADMIN });
    assert.equal(home.statusCode, 200);
    assert.match(home.body, /RL/);
    const page = await ctx.app.inject({ method: 'GET', url: `/checks/${check}`, headers: ADMIN });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /rl-a/);
    assert.match(page.body, /rl-b/);
  });

  it('is team-scoped like every table with an org_id', async () => {
    const r = await q(`SELECT relrowsecurity FROM pg_class WHERE relname = 'run_latest'`);
    assert.equal(r.rows[0].relrowsecurity, true);
    assert.equal(
      (
        await q(
          `SELECT count(*)::int AS n FROM pg_policies WHERE tablename = 'run_latest' AND policyname = 'team_isolation'`,
        )
      ).rows[0].n,
      1,
    );
  });
});
