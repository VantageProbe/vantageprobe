import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/auth';
import { makeApp, type TestCtx } from './helpers';

// Checks created through the API go through the same validation as the form. A JSON false must mean false, not "left at the default".
describe('check settings sent through the API', () => {
  let ctx: TestCtx;
  const api = { authorization: 'Bearer cs_cfg', 'content-type': 'application/json' };
  const create = (body: Record<string, unknown>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: JSON.stringify({ interval_seconds: 60, timeout_seconds: 60, ...body }),
    });
  const configOf = async (slug: string) =>
    (await ctx.db.query('SELECT config FROM checks WHERE slug = $1', [slug])).rows[0]
      .config as Record<string, unknown>;
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'cfg', $1, 'admin', 'test')`,
      [sha256('cs_cfg')],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps flows, the path MTU and a JSON false for failing on a broken path', async () => {
    const r = await create({
      name: 'Multi',
      slug: 'multi',
      type: 'traceroute',
      target: 'app.example.com',
      config: { protocol: 'tcp', port: 443, flows: 4, mtu: true, fail_on_broken_path: false },
    });
    assert.equal(r.statusCode, 201, r.body);
    const c = await configOf('multi');
    assert.deepEqual([c.protocol, c.flows, c.mtu, c.fail_on_broken_path], ['tcp', 4, true, false]);
    const dflt = await create({
      name: 'Multi2',
      slug: 'multi2',
      type: 'traceroute',
      target: 'app.example.com',
      config: { protocol: 'tcp', flows: 3 },
    });
    assert.equal(dflt.statusCode, 201, dflt.body);
    assert.equal(
      (await configOf('multi2')).fail_on_broken_path,
      undefined,
      'not given: the default (fail) applies',
    );
    assert.equal(
      (
        await create({
          name: 'Bad',
          slug: 'bad',
          type: 'traceroute',
          target: 'x.example.com',
          config: { protocol: 'icmp', flows: 4 },
        })
      ).statusCode,
      400,
    );
  });

  it('keeps visual comparison settings, including a JSON false for failing the run', async () => {
    const r = await create({
      name: 'Shots',
      slug: 'shots',
      type: 'browser',
      target: 'https://shop.example.com',
      config: { spec: 'a.spec.ts', visual: true, visual_tolerance: 0.3, visual_fail: false },
    });
    assert.equal(r.statusCode, 201, r.body);
    const c = await configOf('shots');
    assert.deepEqual([c.visual, c.visual_tolerance, c.visual_fail], [true, 0.3, false]);
    const on = await create({
      name: 'Shots2',
      slug: 'shots2',
      type: 'browser',
      target: 'https://shop.example.com',
      config: { spec: 'a.spec.ts', visual: true },
    });
    assert.equal(on.statusCode, 201, on.body);
    assert.equal((await configOf('shots2')).visual_fail, undefined);
    assert.equal(
      (
        await create({
          name: 'Bad2',
          slug: 'bad2',
          type: 'browser',
          target: 'https://x.example.com',
          config: { spec: 'a.spec.ts', visual: true, visual_tolerance: 500 },
        })
      ).statusCode,
      400,
    );
  });

  it('reads the settings back the way they were sent, so a copy of them can be sent again', async () => {
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'multi'`)).rows[0].id;
    const multi = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/org/checks/${id}`, headers: api })
    ).json() as { check?: { config: Record<string, unknown> }; config?: Record<string, unknown> };
    const cfg = (multi.check?.config ?? multi.config)!;
    assert.deepEqual([cfg.flows, cfg.mtu, cfg.fail_on_broken_path], [4, true, false]);
    const again = await create({
      name: 'Multi copy',
      slug: 'multi-copy',
      type: 'traceroute',
      target: 'app.example.com',
      config: cfg,
    });
    assert.equal(again.statusCode, 201, again.body);
    assert.deepEqual(await configOf('multi-copy'), await configOf('multi'));
  });
});
