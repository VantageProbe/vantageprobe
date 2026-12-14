import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/auth';
import { ADMIN, addCheckVia, form, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertText } from './dom';

describe('an alert that is deleted or turned off is gone from every page, not left firing', () => {
  let ctx: TestCtx;
  const post = (url: string, payload: Record<string, string | string[]>) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...ADMIN, ...form },
      payload: new URLSearchParams(
        Object.entries(payload).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]],
        ),
      ).toString(),
    });
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const q = async <T = any>(sql: string, args: unknown[] = []) =>
    (await ctx.db.query(sql, args)).rows as T[];
  const rule = async (name: string) => {
    await post('/alerts/rules', {
      name,
      scope: 'all',
      kind: 'consecutive_failures',
      consecutive: '1',
      enabled: 'on',
    });
    return (
      await q(`SELECT id FROM alert_rules WHERE name = $1 ORDER BY created_at DESC LIMIT 1`, [name])
    )[0].id as string;
  };

  const fail = () => runCheck(ctx, 'site', { status: 'failed', error: 'boom' });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
  });
  after(async () => {
    await ctx.close();
  });

  const firing = async (id: string) =>
    (
      await q(
        `SELECT count(*)::int AS n FROM alert_state WHERE rule_id = $1 AND state = 'firing'`,
        [id],
      )
    )[0].n;
  const events = async (id: string) =>
    (await q(`SELECT count(*)::int AS n FROM alert_events WHERE rule_id = $1`, [id]))[0].n;

  it('removes the alerts and everything the rule recorded when the rule is deleted', async () => {
    const id = await rule('Delete me');
    await fail();
    assert.equal(await firing(id), 1);
    assert.ok((await events(id)) >= 1);
    assertText((await get('/alerts')).body, 'firing now');
    const r = await post(`/alerts/rules/${id}/delete`, {});
    assert.equal(r.statusCode, 302);
    assert.equal(await firing(id), 0);
    assert.equal(await events(id), 0);
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM alert_events WHERE rule_name = 'Delete me'`))[0].n,
      0,
      'no event is left under its name either',
    );
    const page = (await get('/alerts')).body;
    assertText(page, 'Nothing is firing');
    assert.ok(!page.includes('Delete me'), 'nothing on the page mentions it');
  });

  it('also removes the events that were written before they named the rule, unless another rule has the same name', async () => {
    const a = await rule('Old name');
    await ctx.db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, org_id) VALUES ('Old name', 'site', 'local', 'firing', '[FIRING] Old name', (SELECT org_id FROM alert_rules WHERE id = $1))`,
      [a],
    );
    await post(`/alerts/rules/${a}/delete`, {});
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM alert_events WHERE rule_name = 'Old name'`))[0].n,
      0,
    );
    // two rules with one name: deleting one keeps what the other's history may be
    const x = await rule('Twin');
    const y = await rule('Twin');
    await ctx.db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, org_id) VALUES ('Twin', 'site', 'local', 'firing', '[FIRING] Twin', (SELECT org_id FROM alert_rules WHERE id = $1))`,
      [x],
    );
    await post(`/alerts/rules/${x}/delete`, {});
    assert.equal(
      (
        await q(
          `SELECT count(*)::int AS n FROM alert_events WHERE rule_name = 'Twin' AND rule_id IS NULL`,
        )
      )[0].n,
      1,
    );
    await post(`/alerts/rules/${y}/delete`, {});
  });

  it('removes them when rules are deleted in bulk, and through the API', async () => {
    const a = await rule('Bulk a');
    const b = await rule('Bulk b');
    await fail();
    assert.equal((await firing(a)) + (await firing(b)), 2);
    await post('/alerts/rules/bulk', { action: 'delete', ids: [a, b] });
    assert.equal((await firing(a)) + (await firing(b)) + (await events(a)) + (await events(b)), 0);
    const c = await rule('Via API');
    await fail();
    const org = (await q(`SELECT org_id FROM alert_rules WHERE id = $1`, [c]))[0].org_id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1,'t',$2,'admin','t')`,
      [org, sha256('cs_clean')],
    );
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/v1/org/alerts/rules/${c}`,
      headers: { authorization: 'Bearer cs_clean' },
    });
    assert.equal(del.statusCode, 204);
    assert.equal((await firing(c)) + (await events(c)), 0);
  });

  it('closes the alerts of a rule that is turned off, and says so, since nothing would ever close them', async () => {
    const id = await rule('Turn off');
    await fail();
    assert.equal(await firing(id), 1);
    await post(`/alerts/rules/${id}/toggle`, {});
    assert.equal(await firing(id), 0);
    assert.match(
      (await q(`SELECT message FROM alert_events WHERE rule_id = $1 AND state = 'ok'`, [id]))[0]
        .message,
      /RESOLVED.*the rule was turned off/,
    );
    assertText((await get('/alerts')).body, 'Nothing is firing');
    // turned on again while the problem is still there, it fires afresh
    await post(`/alerts/rules/${id}/toggle`, {});
    await fail();
    assert.equal(await firing(id), 1);
    // the same through bulk and through editing the rule
    await post('/alerts/rules/bulk', { action: 'disable', ids: [id] });
    assert.equal(await firing(id), 0);
    await post('/alerts/rules/bulk', { action: 'enable', ids: [id] });
    await fail();
    assert.equal(await firing(id), 1);
    await post(`/alerts/rules/${id}`, {
      name: 'Turn off',
      scope: 'all',
      kind: 'consecutive_failures',
      consecutive: '1',
    });
    assert.equal(await firing(id), 0, 'saved turned off');
    await post(`/alerts/rules/${id}/delete`, {});
  });

  it('removes what a check recorded when the check is deleted', async () => {
    const id = await rule('Per check');
    await fail();
    const checkId = (await q(`SELECT id FROM checks WHERE slug = 'site'`))[0].id;
    assert.ok((await events(id)) >= 1);
    await ctx.db.query(`DELETE FROM checks WHERE id = $1`, [checkId]);
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM alert_events WHERE check_id = $1`, [checkId]))[0].n,
      0,
    );
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM alert_state WHERE check_id = $1`, [checkId]))[0].n,
      0,
    );
    assertHas((await get('/alerts')).body, '.banner.ok');
  });
});
