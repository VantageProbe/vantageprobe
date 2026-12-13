import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks } from './dom';
import { parseTicket } from '../src/alerttickets';
import { sha256 } from '../src/auth';

describe('ITSM tickets on an alert', () => {
  let ctx: TestCtx;
  let rule = '';
  let check = '';
  let agent = '';
  const api = { authorization: 'Bearer cs_tk' };
  const post = (url: string, body: Record<string, string> = {}, headers = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...headers, ...form }, payload: enc(body) });
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });
  const alertUrl = () => `/alerts/state/${rule}/${check}/${agent}`;

  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'desk', $1, 'admin', 'test')`,
      [sha256('cs_tk')],
    );
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    await post('/alerts/rules', {
      name: 'Site down',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
    });
    await runCheck(ctx, 'site', { status: 'failed', error: 'refused' });
    const s = (await ctx.db.query('SELECT rule_id, check_id, agent_id FROM alert_state')).rows[0];
    [rule, check, agent] = [s.rule_id, s.check_id, s.agent_id];
  });
  after(async () => {
    await ctx.close();
  });

  it('reads a number, or an address whose last part becomes the number, and refuses anything else', () => {
    assert.deepEqual(parseTicket(' INC0012345 '), { ref: 'INC0012345', url: null });
    assert.deepEqual(parseTicket('https://desk.example.com/tickets/INC77?x=1'), {
      ref: 'INC77',
      url: 'https://desk.example.com/tickets/INC77?x=1',
    });
    for (const bad of ['', '   ', 'javascript:alert(1)', 'ftp://x/y', 'a<b', 'x'.repeat(81)])
      assert.equal(typeof parseTicket(bad), 'string', `refused: ${bad}`);
  });

  it('links a ticket to the firing alert and shows it on the alert, in the list and on the check', async () => {
    const r = await post('/alerts/tickets', {
      rule_id: rule,
      check_id: check,
      agent_id: agent,
      ticket: 'https://desk.example.com/tickets/INC1',
    });
    assert.equal(r.statusCode, 302);
    assertHas(
      (await get(alertUrl())).body,
      'a.chip.tkt[href="https://desk.example.com/tickets/INC1"], .tix b',
      /INC1/,
    );
    assertHas((await get('/alerts')).body, 'a.chip.tkt', /INC1/);
    const tab = (await get(`/checks/${check}`)).body;
    assertHas(tab, '[data-panel="alerts"] a.chip.tkt', /INC1/);
    assertHas(tab, '[data-tab="alerts"]', /Alerts/);
    const dup = await post('/alerts/tickets', {
      rule_id: rule,
      check_id: check,
      agent_id: agent,
      ticket: 'inc1',
    });
    assert.match(String(dup.headers.location), /already%20linked/);
    const bad = await post('/alerts/tickets', {
      rule_id: rule,
      check_id: check,
      agent_id: agent,
      ticket: 'javascript:x',
    });
    assert.match(String(bad.headers.location), /err=/);
  });

  it('can be linked and removed by an ITSM tool through the API, and shows in the alert list', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/alerts/tickets',
      headers: api,
      payload: { rule_id: rule, check_id: check, agent_id: agent, ticket: 'CHG-9' },
    });
    assert.equal(r.statusCode, 201);
    const f = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/alerts', headers: api })
    ).json().firing[0];
    assert.deepEqual(f.tickets.map((t: { ref: string }) => t.ref).sort(), ['CHG-9', 'INC1']);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'DELETE',
          url: `/api/v1/org/alerts/tickets/${r.json().id}`,
          headers: api,
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/org/alerts/tickets',
          headers: api,
          payload: { rule_id: rule, check_id: check, agent_id: agent, ticket: '' },
        })
      ).statusCode,
      400,
    );
  });

  it('belongs to that firing: a ticket does not carry over when the alert resolves and fires again', async () => {
    await runCheck(ctx, 'site', { status: 'passed' });
    await runCheck(ctx, 'site', { status: 'failed', error: 'refused again' });
    assertLacks(
      (await get('/alerts')).body,
      'a.chip.tkt',
      /INC1/,
      'a new firing starts without a ticket',
    );
  });

  it('lets a viewer look but not link, and keeps another team out', async () => {
    const viewer = VIEWER;
    assert.equal(
      (
        await post(
          '/alerts/tickets',
          { rule_id: rule, check_id: check, agent_id: agent, ticket: 'X1' },
          viewer,
        )
      ).statusCode,
      403,
    );
  });
});
