import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { evaluateAlerts, type FetchLike } from '../src/alerts';
import { sha256 } from '../src/auth';

describe('alert rules that need several locations to agree', () => {
  let ctx: TestCtx;
  let checkId = '';
  let orgId = '';
  const hits: Array<{
    state: string;
    message: string;
    agent: string;
    locations: string;
    failing: string;
    total: string;
  }> = [];
  const agents: Array<{ id: string; name: string }> = [];
  let n = 0;
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  const fetchFn: FetchLike = async (_u, init) => {
    const b = JSON.parse(init.body);
    hits.push({
      state: b.state,
      message: b.message,
      agent: b.agent,
      locations: '',
      failing: '',
      total: '',
    });
    return { ok: true, status: 200 };
  };
  const report = async (a: { id: string; name: string }, status: 'passed' | 'failed') => {
    const uid = `q-${++n}`;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, test_id, status, duration_ms) VALUES ($1,$1,now(),$2,$3,$4,'site',$5,100)`,
      [uid, checkId, a.id, a.name, status],
    );
    return evaluateAlerts(
      ctx.db,
      ctx.cfg,
      { checkId, checkSlug: 'site', agentId: a.id, agentName: a.name, runUid: uid },
      fetchFn,
    );
  };
  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' });
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    checkId = c.id;
    orgId = c.org_id;
    for (const name of ['dallas', 'raleigh', 'singapore']) {
      const r = await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, enabled, org_id) VALUES ($1, $1, $2, true, $3) RETURNING id, name`,
        [name, sha256(name), orgId],
      );
      agents.push(r.rows[0]);
    }
    const ch = (
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook', 'webhook', 'https://h.test/x', $1) RETURNING id`,
        [orgId],
      )
    ).rows[0].id;
    const r = await post('/alerts/rules', {
      name: 'Site down in two places',
      check_id: checkId,
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: ch,
      min_agents: '2',
    });
    assert.equal(r.statusCode, 302, r.body);
  });
  after(async () => {
    await ctx.close();
  });

  it('stays quiet while only one location sees the problem', async () => {
    for (const a of agents) await report(a, 'passed');
    await report(agents[0], 'failed');
    assert.equal(hits.length, 0);
  });

  it('fires once, as one alert for the check, when enough locations agree, and says which', async () => {
    await report(agents[1], 'failed');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].state, 'firing');
    assert.match(
      hits[0].message,
      /^\[FIRING\] Site down in two places: Site from 2 of 3 locations \((?:dallas, raleigh|raleigh, dallas)\) \(1 consecutive failure\(s\), seen by at least 2 locations\)/,
    );
    const st = (
      await ctx.db.query(
        `SELECT s.state, a.system FROM alert_state s JOIN agents a ON a.id = s.agent_id WHERE s.check_id = $1`,
        [checkId],
      )
    ).rows;
    assert.equal(st.length, 1, 'one state row for the check');
    assert.equal(st[0].state, 'firing');
    assert.equal(st[0].system, true);
    const page = (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body;
    assert.match(page, /several locations/);
    assert.match(page, /seen by at least 2 locations/);
    assert.ok(!/heartbeat@/.test(page));
  });

  it('does not repeat itself when a third location joins, or when one recovers but two still fail', async () => {
    await report(agents[2], 'failed');
    assert.equal(hits.length, 1);
    await report(agents[0], 'passed');
    assert.equal(hits.length, 1, 'raleigh and singapore still fail');
  });

  it('resolves once, when fewer than the required number still see it', async () => {
    await report(agents[1], 'passed');
    assert.equal(hits.length, 2);
    assert.equal(hits[1].state, 'ok');
    assert.match(hits[1].message, /^\[RESOLVED\].* from 1 of 3 location/);
    assert.equal(
      (await ctx.db.query(`SELECT state FROM alert_state WHERE check_id = $1`, [checkId])).rows[0]
        .state,
      'ok',
    );
  });

  it('puts the count and the places in the fields of a template', async () => {
    const ch = (await ctx.db.query(`SELECT id FROM alert_channels`)).rows[0].id;
    await post('/alerts/rules', {
      name: 'templated',
      check_id: checkId,
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: ch,
      min_agents: '1',
      message_template: '{{locations_failing}}/{{locations_total}} down: {{locations}}',
    });
    hits.length = 0;
    await report(agents[0], 'passed');
    await report(agents[1], 'passed'); // everything healthy; the earlier rule stays resolved
    await ctx.db.query(`DELETE FROM alert_state`);
    hits.length = 0;
    await report(agents[2], 'failed');
    const t = hits.find((h) => /down:/.test(h.message));
    assert.ok(t, JSON.stringify(hits));
    assert.equal(t!.message, '1/3 down: singapore');
  });

  it('refuses a nonsense number, takes the setting through the API, and reads it back', async () => {
    assert.match(
      (
        await post('/alerts/rules', {
          name: 'x',
          kind: 'consecutive_failures',
          threshold: '0',
          consecutive: '1',
          min_agents: '0',
        })
      ).body,
      /whole number of locations/,
    );
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1, 't', $2, 'admin', 'x')`,
      [orgId, sha256('cs_q')],
    );
    const h = { authorization: 'Bearer cs_q', 'content-type': 'application/json' };
    const c = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/alerts/rules',
      headers: h,
      payload: JSON.stringify({
        name: 'api quorum',
        kind: 'consecutive_failures',
        consecutive: 2,
        min_agents: 3,
      }),
    });
    assert.equal(c.statusCode, 201, c.body);
    const got = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/alerts/rules/${c.json().id}`,
        headers: h,
      })
    ).json();
    assert.equal(got.min_agents, 3);
  });
});
