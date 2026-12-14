import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  AGENT_AUTH,
  addCheckVia,
  enc,
  form,
  makeApp,
  type TestCtx,
} from './helpers';
import { scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { diffSnapshots, type Snapshot } from '../src/versions';
import { substituteVars, varRefs } from '../src/variables';

describe('variables and environments', () => {
  let ctx: TestCtx;
  let api: Record<string, string>;
  let stagingId: string;
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
    accept?: string,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form, ...(accept ? { accept } : {}) },
      payload: enc(payload),
    });
  const held: any[] = []; // jobs leased while looking for another check's
  const lease = async (slug: string) => {
    const at = held.findIndex((j) => j.check.slug === slug);
    if (at >= 0) return held.splice(at, 1)[0];
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
    );
    await ctx.db.query(`UPDATE jobs SET status = 'done' WHERE status = 'leased'`);
    await scheduleTick(ctx.db);
    for (let i = 0; i < 20; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      held.push(r.json());
    }
    const i = held.findIndex((j) => j.check.slug === slug);
    if (i >= 0) return held.splice(i, 1)[0];
    throw new Error('no job for ' + slug);
  };
  const base = {
    name: 'Home',
    type: 'http',
    interval_seconds: '60',
    timeout_seconds: '60',
    enabled: 'on',
    all_agents: 'on',
  };
  before(async () => {
    ctx = await makeApp();
    const t = 'cs_var_admin';
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'vars', $1, 'admin', 'test')`,
      [sha256(t)],
    );
    api = { authorization: `Bearer ${t}` };
  });
  after(async () => {
    await ctx.close();
  });

  it('finds and substitutes references anywhere in a target or config', () => {
    assert.deepEqual(
      [
        ...varRefs('{{var.baseUrl}}/x', {
          steps: [{ url: '{{ var.api }}', h: { a: '{{var.baseUrl}}' } }],
        }),
      ].sort(),
      ['api', 'baseUrl'],
    );
    const out = substituteVars(
      { u: '{{var.a}}/{{var.b}}', n: [1, '{{var.a}}'] },
      new Map([['a', 'X']]),
    ) as any;
    assert.deepEqual(out, { u: 'X/', n: [1, 'X'] });
  });

  it('sets defaults, requires a default before an override, and validates names and values', async () => {
    assert.equal((await post('/variables/env', { name: 'staging' })).statusCode, 200);
    stagingId = (await ctx.db.query(`SELECT id FROM environments WHERE name = 'staging'`)).rows[0]
      .id;
    assert.match(
      (await post('/variables/env', { name: 'Staging' })).body,
      /already an environment/,
    );
    assert.match(
      (
        await post('/variables/set', {
          name: 'baseUrl',
          env_id: stagingId,
          value: 'https://stg.test',
        })
      ).body,
      /default value first/,
    );
    assert.equal(
      (await post('/variables/set', { name: 'baseUrl', value: 'https://prod.test' })).statusCode,
      200,
    );
    assert.equal(
      (
        await post(
          '/variables/set',
          { name: 'baseUrl', env_id: stagingId, value: 'https://stg.test' },
          ADMIN,
          'application/json',
        )
      ).json().ok,
      true,
    );
    assert.equal(
      (await post('/variables/set', { name: '9bad', value: 'x' }, ADMIN, 'application/json'))
        .statusCode,
      400,
    );
    assert.match(
      (
        await post(
          '/variables/set',
          { name: 'tok', value: '{{secret.NOPE}}' },
          ADMIN,
          'application/json',
        )
      ).json().error,
      /Unknown secret: NOPE/,
    );
    assert.equal(
      (await post('/variables/set', { name: 'baseUrl', value: 'x' }, VIEWER)).statusCode,
      403,
    );
    const page = (await ctx.app.inject({ method: 'GET', url: '/variables', headers: ADMIN })).body;
    assert.match(page, /https:\/\/prod\.test/);
    assert.match(page, /https:\/\/stg\.test/);
  });

  it('rejects checks that reference a variable that does not exist', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: { name: 'bad', type: 'http', target: '{{var.nope}}/x', interval_seconds: 60 },
    });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /Unknown variable: nope/);
    const e = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: {
        name: 'bad2',
        type: 'http',
        target: 'https://a.test',
        interval_seconds: 60,
        environment: 'ghost',
      },
    });
    assert.equal(e.statusCode, 400);
    assert.match(e.json().error, /Unknown environment "ghost"/);
  });

  it('an agent gets the default, or the environment override, and the stored check keeps the placeholder', async () => {
    await addCheckVia(ctx, {
      ...base,
      name: 'Prod home',
      slug: 'prod-home',
      target: '{{var.baseUrl}}/home',
    });
    const s = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: {
        name: 'Stg home',
        slug: 'stg-home',
        type: 'http',
        target: '{{var.baseUrl}}/home',
        interval_seconds: 60,
        environment: 'staging',
      },
    });
    assert.equal(s.statusCode, 201);
    assert.equal((await lease('prod-home')).check.target, 'https://prod.test/home');
    assert.equal((await lease('stg-home')).check.target, 'https://stg.test/home');
    assert.equal(
      (await ctx.db.query(`SELECT target FROM checks WHERE slug = 'stg-home'`)).rows[0].target,
      '{{var.baseUrl}}/home',
    );
    const one = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/checks/${s.json().id}`,
        headers: api,
      })
    ).json();
    assert.equal(one.environment, 'staging');
  });

  it('browser checks receive VANTAGEPROBE_VAR_* and VANTAGEPROBE_ENV', async () => {
    await post('/variables/set', { name: 'apiBase', value: 'https://api.test' });
    await addCheckVia(ctx, {
      ...base,
      name: 'Flow',
      slug: 'flow',
      type: 'browser',
      target: 'https://x.test',
      cfg_spec: 'x.spec.ts',
    });
    await ctx.db.query('UPDATE agents SET browser = true');
    held.length = 0;
    const j = await lease('flow');
    assert.equal(j.check.env.VANTAGEPROBE_VAR_apiBase, 'https://api.test');
    assert.equal(j.check.env.VANTAGEPROBE_VAR_APIBASE, 'https://api.test');
    assert.equal(j.check.env.VANTAGEPROBE_ENV, 'default');
  });

  it('a variable may point at a secret; the secret is filled in and scrubbed from the result', async () => {
    await post('/settings/secrets', { name: 'KEY_A', value: 'sekrit-value-123' });
    await post('/variables/set', { name: 'auth', value: 'Bearer {{secret.KEY_A}}' });
    await addCheckVia(ctx, {
      ...base,
      name: 'Authed',
      slug: 'authed',
      type: 'api',
      target: 'api',
      cfg_steps: JSON.stringify([
        {
          name: 's',
          method: 'GET',
          url: 'https://a.test',
          headers: { authorization: '{{var.auth}}' },
        },
      ]),
    });
    const j = await lease('authed');
    assert.equal(j.check.config.steps[0].headers.authorization, 'Bearer sekrit-value-123');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: j.job_id,
        status: 'failed',
        started_at: new Date().toISOString(),
        duration_ms: 5,
        error: 'denied for Bearer sekrit-value-123',
      },
    });
    const run = (await ctx.db.query(`SELECT error FROM runs WHERE job_id = $1`, [j.job_id]))
      .rows[0];
    assert.equal(run.error, 'denied for Bearer ***');
  });

  it('a variable removed after the check was saved is reported, not run empty', async () => {
    await post('/variables/set', { name: 'tmp', value: 'v' });
    await addCheckVia(ctx, {
      ...base,
      name: 'Tmp',
      slug: 'tmp-check',
      target: 'https://a.test/{{var.tmp}}',
    });
    assert.equal((await post('/variables/tmp/delete', {})).statusCode, 200);
    assert.deepEqual((await lease('tmp-check')).check.missing_vars, ['tmp']);
  });

  it('clears an override back to the default, and refuses to delete an environment checks use', async () => {
    held.length = 0; // anything leased earlier carries the old values
    assert.equal((await post(`/variables/baseUrl/delete?env=${stagingId}`, {})).statusCode, 200);
    assert.equal((await lease('stg-home')).check.target, 'https://prod.test/home');
    assert.match(
      (await post(`/variables/env/${stagingId}/delete`, {})).body,
      /1 check uses this environment/,
    );
    const c = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'stg-home'`)).rows[0].id;
    await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/org/checks/${c}`,
      headers: api,
      payload: {
        name: 'Stg home',
        slug: 'stg-home',
        type: 'http',
        target: '{{var.baseUrl}}/home',
        interval_seconds: 60,
      },
    });
    assert.equal((await post(`/variables/env/${stagingId}/delete`, {})).statusCode, 200);
  });

  it('the API lists, sets and deletes variables and environments', async () => {
    const h = api;
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/org/environments',
          headers: h,
          payload: { name: 'qa' },
        })
      ).statusCode,
      201,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'PUT',
          url: '/api/v1/org/variables/region',
          headers: h,
          payload: { value: 'eu' },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'PUT',
          url: '/api/v1/org/variables/region',
          headers: h,
          payload: { value: 'us', environment: 'qa' },
        })
      ).statusCode,
      200,
    );
    const list = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/variables', headers: h })
    ).json();
    assert.deepEqual(
      list.variables.find((v: any) => v.name === 'region'),
      { name: 'region', default: 'eu', overrides: { qa: 'us' }, used_by: [] },
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'DELETE',
          url: '/api/v1/org/variables/region?environment=qa',
          headers: h,
        })
      ).statusCode,
      204,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'DELETE', url: '/api/v1/org/variables/region', headers: h }))
        .statusCode,
      204,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'DELETE', url: '/api/v1/org/variables/region', headers: h }))
        .statusCode,
      404,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'DELETE', url: '/api/v1/org/environments/qa', headers: h }))
        .statusCode,
      204,
    );
  });

  it('is isolated per team and audited by name only', async () => {
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    const other = (
      await ctx.db.query(
        `SELECT count(*)::int AS n FROM variables WHERE org_id = (SELECT id FROM orgs WHERE slug = 'other')`,
      )
    ).rows[0].n;
    assert.equal(other, 0);
    const a = (
      await ctx.db.query(
        `SELECT target, detail FROM audit_log WHERE action = 'variable.save' ORDER BY ts DESC LIMIT 1`,
      )
    ).rows[0];
    assert.ok(a.target);
    assert.ok(!JSON.stringify(a).includes('sekrit'));
  });

  it('shows the environment in version history', () => {
    const s = (over: Partial<Snapshot>): Snapshot => ({
      name: 'A',
      slug: 'a',
      type: 'http',
      target: 't',
      config: {},
      interval_seconds: 60,
      timeout_seconds: 30,
      enabled: true,
      all_agents: true,
      group_name: null,
      agent_ids: [],
      sites: [],
      ...over,
    });
    assert.deepEqual(
      diffSnapshots(s({}), s({ environment_name: 'staging' })).map((c) => [c.field, c.from, c.to]),
      [['Environment', '–', 'staging']],
    );
    assert.deepEqual(
      diffSnapshots(s({}), s({ environment_id: null })),
      [],
      'old versions without the field are not a change',
    );
  });
});
