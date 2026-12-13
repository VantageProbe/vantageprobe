import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';
import { nameFromHost } from '../src/agentnames';
import { bootstrap } from '../src/server';

describe("agents take their server's name", () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const post = (url: string, payload: Record<string, string>, headers = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const beat = (token: string, hostname: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: { authorization: `Bearer ${token}` },
      payload: { version: '1', hostname, browser: false },
    });
  const agentByToken = async (tok: string) =>
    (
      await ctx.db.query(
        `SELECT * FROM agents WHERE token_hash = encode(sha256($1::bytea), 'hex')`,
        [tok],
      )
    ).rows[0];

  it("turns a server's name into a valid agent name", () => {
    assert.equal(nameFromHost('dallas-dc-01.corp.example.com'), 'dallas-dc-01.corp.example.com');
    assert.equal(nameFromHost("Ann's MacBook Pro"), 'Ann-s-MacBook-Pro');
    assert.equal(nameFromHost('  --weird host!  '), 'weird-host');
    assert.equal(nameFromHost('???'), 'agent');
  });

  it('an agent added without a name is named after its server when it first reports in, and keeps that name', async () => {
    const r = await post('/agents', { name: '', site: 'Dallas DC' });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /named after its server/);
    const tok = /syn_[A-Za-z0-9_-]+/.exec(r.body)![0];
    assert.doesNotMatch(r.body, /AGENT_NAME=/, 'the command does not force a name');
    let a = await agentByToken(tok);
    assert.equal(a.name_auto, true);
    assert.match(a.name, /^pending-/);
    assert.equal((await beat(tok, 'dallas-dc-01')).statusCode, 200);
    a = await agentByToken(tok);
    assert.equal(a.name, 'dallas-dc-01');
    assert.equal(a.name_auto, false);
    assert.equal(a.site, 'Dallas DC');
    await beat(tok, 'something-else');
    assert.equal((await agentByToken(tok)).name, 'dallas-dc-01', 'only the first report names it');
  });

  it('two servers with the same name do not collide', async () => {
    const t1 = /syn_[A-Za-z0-9_-]+/.exec((await post('/agents', { name: '', site: '' })).body)![0];
    const t2 = /syn_[A-Za-z0-9_-]+/.exec((await post('/agents', { name: '', site: '' })).body)![0];
    await beat(t1, 'edge');
    await beat(t2, 'edge');
    assert.deepEqual(
      [(await agentByToken(t1)).name, (await agentByToken(t2)).name],
      ['edge', 'edge-2'],
    );
  });

  it('several agents on one server: a requested name wins, and the rest are told apart', async () => {
    const tok = async () =>
      /syn_[A-Za-z0-9_-]+/.exec((await post('/agents', { name: '', site: '' })).body)![0];
    const [a, b, c, d] = [await tok(), await tok(), await tok(), await tok()];
    const hint = (t: string, hostname: string, name: string) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/agent/heartbeat',
        headers: { authorization: `Bearer ${t}` },
        payload: { version: '1', hostname, name, browser: false },
      });
    await hint(a, 'vm-9', 'vm-9-eu');
    await hint(b, 'vm-9', 'vm-9-us');
    await hint(c, 'vm-9', 'vm-9');
    await hint(d, 'vm-9', 'vm-9');
    const names = [];
    for (const t of [a, b, c, d]) names.push((await agentByToken(t)).name);
    assert.deepEqual(names, ['vm-9-eu', 'vm-9-us', 'vm-9', 'vm-9-2']);
  });

  it('name and site are edited from the Agents page, and past results follow so one agent stays one line', async () => {
    const t = /syn_[A-Za-z0-9_-]+/.exec(
      (await post('/agents', { name: 'old-name', site: 'Old site' })).body,
    )![0];
    const a = await agentByToken(t);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, org_id, agent_uuid, agent_id, agent_site, test_id, status) VALUES ('job-7001','job-7001',now(),$1,$2,'old-name','Old site','x','passed')`,
      [a.org_id, a.id],
    );
    const ok = await post(`/agents/${a.id}/edit`, { name: 'new-name', site: 'Peoria' });
    assert.equal(ok.statusCode, 302);
    assert.deepEqual(
      (await ctx.db.query(`SELECT name, site FROM agents WHERE id = $1`, [a.id])).rows[0],
      { name: 'new-name', site: 'Peoria' },
    );
    assert.deepEqual(
      (await ctx.db.query(`SELECT agent_id, agent_site FROM runs WHERE uid = 'job-7001'`)).rows[0],
      { agent_id: 'new-name', agent_site: 'Peoria' },
    );
    assert.equal(
      (await post(`/agents/${a.id}/edit`, { name: 'bad name!', site: '' })).statusCode,
      400,
    );
    assert.equal(
      (await post(`/agents/${a.id}/edit`, { name: 'edge', site: '' })).statusCode,
      400,
      'another agent has it',
    );
    assert.equal(
      (await post(`/agents/${a.id}/edit`, { name: '', site: 'Peoria' })).statusCode,
      400,
      'no server name known yet',
    );
    await beat(t, 'peoria-gw'); // named already: the heartbeat records the host but does not rename
    assert.equal(
      (await post(`/agents/${a.id}/edit`, { name: '', site: 'Peoria' })).statusCode,
      302,
    );
    assert.equal(
      (await ctx.db.query(`SELECT name FROM agents WHERE id = $1`, [a.id])).rows[0].name,
      'peoria-gw',
      "a blank name means the server's name",
    );
  });

  it('viewers cannot edit agents, and the page shows the edit form to admins only', async () => {
    const id = (await ctx.db.query(`SELECT id FROM agents LIMIT 1`)).rows[0].id;
    assert.equal(
      (await post(`/agents/${id}/edit`, { name: 'x', site: '' }, VIEWER)).statusCode,
      403,
    );
    const panel = (headers: Record<string, string>) =>
      ctx.app.inject({ method: 'GET', url: `/agents/${id}/panel`, headers });
    assert.match((await panel(ADMIN)).body, /Edit name and group/);
    assert.doesNotMatch((await panel(VIEWER)).body, /Edit name and group/);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/agents/not-an-id/panel', headers: ADMIN }))
        .statusCode,
      404,
    );
  });

  it('a bootstrap agent without a name is named after its server too', async () => {
    const cfg = {
      ...ctx.cfg,
      bootstrapAgentToken: 'syn_bootstrap_unnamed_0123456789abcdef',
      bootstrapAgentName: '',
      bootstrapAgentSite: 'hq',
      seedDefaultCheck: false,
    };
    await bootstrap(ctx.db, cfg);
    await bootstrap(ctx.db, cfg); // twice: no duplicate
    const a = await agentByToken(cfg.bootstrapAgentToken);
    assert.equal(a.name_auto, true);
    assert.match(a.name, /^agent-/);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM agents WHERE name LIKE 'agent-%'`))
        .rows[0].n,
      1,
    );
    await beat(cfg.bootstrapAgentToken, 'lab-server');
    assert.equal((await agentByToken(cfg.bootstrapAgentToken)).name, 'lab-server');
  });
});
