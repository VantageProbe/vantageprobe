import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

describe('Run now with options: any agent, and a time limit for the run', () => {
  let ctx: TestCtx;
  let checkId: string;
  let mine: string;
  let other: string;
  before(async () => {
    ctx = await makeApp();
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    mine = (await ctx.db.query('SELECT id FROM agents ORDER BY name LIMIT 1')).rows[0].id;
    other = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id, last_seen) VALUES ('far-away','paris',$1,$2, now()) RETURNING id`,
        [sha256('syn_other_agent_token'), org],
      )
    ).rows[0].id;
    // the check runs on the first agent only
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      target: 'https://shop.example.com',
      all_agents: '',
      agent_ids: mine,
      timeout_seconds: '60',
    });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug='shop'`)).rows[0].id;
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
  });
  after(async () => {
    await ctx.close();
  });
  const runNow = (payload: Record<string, string | string[]>) =>
    ctx.app.inject({
      method: 'POST',
      url: `/checks/${checkId}/run-now`,
      headers: { ...ADMIN, ...form, accept: 'application/json' },
      payload: enc(payload as Record<string, string>),
    });

  it('offers every agent of the team on the check page, the check’s own ticked and the others said to be unassigned', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}`, headers: ADMIN });
    assert.equal(r.statusCode, 200);
    assertHas(r.body, 'details.runopts form[action$="/run-now"] input[name="choose"]');
    assertHas(r.body, `input[name="agents"][value="${mine}"][checked]`);
    assertHas(r.body, `input[name="agents"][value="${other}"]:not([checked])`);
    assert.match(r.body, /far-away.*not assigned to this check/s);
    assertHas(r.body, 'input[name="timeout_seconds"][value="60"]');
  });

  it('runs on an agent the check is not assigned to, with the time limit chosen for this run only', async () => {
    const r = await runNow({ choose: '1', agents: other, timeout_seconds: '420' });
    const runs = r.json().runs as { job_id: number; agent: string }[];
    assert.deepEqual(
      runs.map((x) => x.agent),
      ['far-away'],
    );
    const job = (
      await ctx.db.query('SELECT agent_id, timeout_seconds, manual FROM jobs WHERE id = $1', [
        runs[0].job_id,
      ])
    ).rows[0];
    assert.equal(job.agent_id, other);
    assert.equal(job.timeout_seconds, 420);
    assert.equal(job.manual, true);
    // the agent is handed that limit, and the live page counts against it
    const lease = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: { authorization: 'Bearer syn_other_agent_token' },
    });
    assert.equal(lease.statusCode, 200);
    assert.equal(lease.json().check.timeout_seconds, 420);
    const status = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/live-data?jobs=${runs[0].job_id}`,
      headers: { ...ADMIN, accept: 'application/json' },
    });
    assert.equal(status.json().runs[0].timeout_s, 420);
    // the check itself keeps its own limit
    assert.equal(
      (await ctx.db.query('SELECT timeout_seconds FROM checks WHERE id = $1', [checkId])).rows[0]
        .timeout_seconds,
      60,
    );
  });

  it('a plain Run now still uses the check’s own agents and limit', async () => {
    await ctx.db.query(`UPDATE jobs SET status = 'done', finished_at = now()`);
    const r = await runNow({});
    const runs = r.json().runs as { job_id: number; agent: string }[];
    assert.equal(runs.length, 1);
    const job = (
      await ctx.db.query('SELECT agent_id, timeout_seconds FROM jobs WHERE id = $1', [
        runs[0].job_id,
      ])
    ).rows[0];
    assert.equal(job.agent_id, mine);
    assert.equal(job.timeout_seconds, null);
    const lease = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.equal(lease.json().check.timeout_seconds, 60);
  });

  it('asks for an agent when none is ticked, and ignores a limit out of range', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/checks/${checkId}/run-now`,
      headers: { ...ADMIN, ...form },
      payload: enc({ choose: '1', timeout_seconds: '30' }),
    });
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /err=Pick%20at%20least%20one%20agent/);
    await ctx.db.query(`UPDATE jobs SET status = 'done', finished_at = now()`);
    const big = await runNow({ choose: '1', agents: mine, timeout_seconds: '99999' });
    const id = big.json().runs[0].job_id;
    assert.equal(
      (await ctx.db.query('SELECT timeout_seconds FROM jobs WHERE id = $1', [id])).rows[0]
        .timeout_seconds,
      null,
    );
  });

  it('takes agents by name and a limit through the API, and refuses names that are not the team’s', async () => {
    await ctx.db.query(`UPDATE jobs SET status = 'done', finished_at = now()`);
    const tok = 'cs_runopts';
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (name, token_hash, org_id, role, created_by) VALUES ('ci', $1, $2, 'admin', 'test')`,
      [sha256(tok), org],
    );
    const api = (body: unknown) =>
      ctx.app.inject({
        method: 'POST',
        url: `/api/v1/org/checks/${checkId}/run`,
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
        payload: JSON.stringify(body),
      });
    const ok = await api({ agents: ['far-away'], timeout_seconds: 300 });
    assert.equal(ok.statusCode, 202);
    assert.deepEqual(
      ok.json().runs.map((x: { agent: string }) => x.agent),
      ['far-away'],
    );
    const bad = await api({ agents: ['nobody'] });
    assert.equal(bad.statusCode, 400);
  });
});
