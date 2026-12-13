import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { parseTags } from '../src/ui';
import { diffSnapshots, type Snapshot } from '../src/versions';
import { sha256 } from '../src/auth';
import { assertHas } from './dom';

describe('tags, bulk actions and duplicate', () => {
  let ctx: TestCtx;
  let api: Record<string, string>;
  const ids: Record<string, string> = {};
  const post = (
    url: string,
    payload: Record<string, string | string[]>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const row = async (slug: string) =>
    (await ctx.db.query('SELECT * FROM checks WHERE slug = $1', [slug])).rows[0];
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'org', $1, 'admin', 'test')`,
      [sha256('cs_org')],
    );
    api = { authorization: 'Bearer cs_org' };
    await addCheckVia(ctx, { name: 'Login', slug: 'login', tags: 'Prod, Auth' });
    await addCheckVia(ctx, { name: 'Search', slug: 'search', tags: 'prod' });
    await addCheckVia(ctx, { name: 'Admin', slug: 'admin' });
    for (const s of ['login', 'search', 'admin']) ids[s] = (await row(s)).id;
  });
  after(async () => {
    await ctx.close();
  });

  it('normalises tags and rejects bad ones', () => {
    assert.deepEqual(parseTags('Prod, checkout,,PROD, my tag'), ['checkout', 'my-tag', 'prod']);
    assert.deepEqual(parseTags(['a', 'b']), ['a', 'b']);
    assert.throws(() => parseTags('bad!'), /not a valid tag/);
    assert.throws(
      () => parseTags(Array.from({ length: 11 }, (_, i) => `t${i}`).join(',')),
      /up to 10/,
    );
  });

  it('saves tags from the form and the API, and filters the list', async () => {
    assert.deepEqual((await row('login')).tags, ['auth', 'prod']);
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: api,
      payload: {
        name: 'Api tagged',
        slug: 'api-tagged',
        type: 'http',
        target: 'https://a.test',
        interval_seconds: 60,
        tags: ['Edge', 'prod'],
      },
    });
    assert.equal(r.statusCode, 201);
    assert.deepEqual((await row('api-tagged')).tags, ['edge', 'prod']);
    const list = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/checks?tag=prod', headers: api })
    )
      .json()
      .checks.map((c: any) => c.slug)
      .sort();
    assert.deepEqual(list, ['api-tagged', 'login', 'search']);
    const page = (await ctx.app.inject({ method: 'GET', url: '/checks?tag=auth', headers: ADMIN }))
      .body;
    assert.match(page, /Login/);
    assert.ok(!/href="\/checks\/[^"]+">Search</.test(page));
  });

  it('bulk: tags, group, pause/resume, environment; one version per changed check; viewers refused; other teams untouched', async () => {
    const sel = [ids.login, ids.search, ids.admin];
    assert.equal(
      (await post('/checks/bulk', { ids: sel, do: 'tag_add', value: 'Release, q4' })).statusCode,
      302,
    );
    assert.deepEqual((await row('admin')).tags, ['q4', 'release']);
    assert.deepEqual((await row('login')).tags, ['auth', 'prod', 'q4', 'release']);
    await post('/checks/bulk', { ids: sel, do: 'tag_remove', value: 'release' });
    assert.ok(!(await row('login')).tags.includes('release'));
    await post('/checks/bulk', { ids: sel, do: 'group', value: 'web' });
    assert.deepEqual(
      (
        await ctx.db.query(`SELECT DISTINCT group_name FROM checks WHERE id = ANY($1)`, [sel])
      ).rows.map((r) => r.group_name),
      ['web'],
    );
    const before = (
      await ctx.db.query(`SELECT count(*)::int AS n FROM check_versions WHERE check_id = $1`, [
        ids.login,
      ])
    ).rows[0].n;
    await post('/checks/bulk', { ids: sel, do: 'pause' });
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM checks WHERE id = ANY($1) AND enabled`, [
          sel,
        ])
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM check_versions WHERE check_id = $1`, [
          ids.login,
        ])
      ).rows[0].n,
      before + 1,
    );
    await post('/checks/bulk', { ids: sel, do: 'pause' }); // already paused: no new version
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM check_versions WHERE check_id = $1`, [
          ids.login,
        ])
      ).rows[0].n,
      before + 1,
    );
    await post('/checks/bulk', { ids: sel, do: 'resume' });
    await post('/variables/env', { name: 'staging' });
    const env = (await ctx.db.query(`SELECT id FROM environments`)).rows[0].id;
    await post('/checks/bulk', { ids: sel, do: 'environment', value: env });
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM checks WHERE environment_id = $1`, [env]))
        .rows[0].n,
      3,
    );
    assert.equal((await post('/checks/bulk', { ids: sel, do: 'pause' }, VIEWER)).statusCode, 403);
    assert.match(String((await post('/checks/bulk', { do: 'pause' })).headers.location), /err=/);
    // another team's check cannot be named
    await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other')`);
    const oid = (
      await ctx.db.query(
        `INSERT INTO checks (name, slug, type, target, interval_seconds, timeout_seconds, org_id) VALUES ('Theirs','theirs','http','https://t.test',60,30,(SELECT id FROM orgs WHERE slug='other')) RETURNING id`,
      )
    ).rows[0].id;
    await post('/checks/bulk', { ids: [oid], do: 'delete' });
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM checks WHERE id = $1`, [oid])).rows[0].n,
      1,
    );
  });

  it('bulk delete removes only the selected checks', async () => {
    await post('/checks/bulk', { ids: [ids.admin], do: 'delete' });
    assert.equal(await row('admin'), undefined);
    assert.ok(await row('login'));
  });

  it('duplicate makes a paused copy with tags, group, environment and agents, and records it', async () => {
    const r = await post(`/checks/${ids.login}/duplicate`, {});
    assert.equal(r.statusCode, 302);
    const copy = await row('login-copy');
    assert.equal(copy.name, 'Login (copy)');
    assert.equal(copy.enabled, false);
    assert.deepEqual(copy.tags, (await row('login')).tags);
    assert.equal(copy.group_name, 'web');
    assert.ok(copy.environment_id);
    assert.match(
      (await ctx.db.query(`SELECT cause FROM check_versions WHERE check_id = $1`, [copy.id]))
        .rows[0].cause,
      /duplicated from Login/,
    );
    await post(`/checks/${ids.login}/duplicate`, {});
    assert.ok(await row('login-copy-2'));
    assert.equal((await post(`/checks/${ids.login}/duplicate`, {}, VIEWER)).statusCode, 403);
  });

  it('a renamed copy stops carrying the name it was copied from', async () => {
    await post(`/checks/${ids.search}/duplicate`, {});
    const copy = await row('search-copy');
    const edit = (fields: Record<string, string>) =>
      post(`/checks/${copy.id}`, {
        type: 'http',
        target: 'https://example.com',
        interval_seconds: '30',
        timeout_seconds: '60',
        all_agents: 'on',
        ...fields,
      });
    assert.equal((await edit({ name: 'Checkout', slug: 'search-copy' })).statusCode, 302);
    const renamed = (await ctx.db.query('SELECT name, slug FROM checks WHERE id = $1', [copy.id]))
      .rows[0];
    assert.deepEqual(renamed, { name: 'Checkout', slug: 'checkout' });
    // a slug someone chose stays as it is, whatever the name becomes
    await edit({ name: 'Checkout flow', slug: 'my-own' });
    await edit({ name: 'Checkout v2', slug: 'my-own' });
    assert.equal(
      (await ctx.db.query('SELECT slug FROM checks WHERE id = $1', [copy.id])).rows[0].slug,
      'my-own',
    );
    // alert rules scoped to it say its name
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, threshold, check_id, org_id) VALUES ('Down', 'consecutive_failures', 1, $1, (SELECT id FROM orgs WHERE slug = 'main'))`,
      [copy.id],
    );
    const page = await ctx.app.inject({ method: 'GET', url: '/alerts?tab=rules', headers: ADMIN });
    assert.match(page.body, /Checkout v2/);
    assert.doesNotMatch(page.body, />search-copy</);
    // a run made while it still had the copied name is listed, and filtered, under its name now
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, test_id, test_name, status, org_id, check_id, agent_id) VALUES ('job-990001', 'job-990001', now(), 'search-copy', 'Search (copy)', 'passed', (SELECT id FROM orgs WHERE slug = 'main'), $1, 'local')`,
      [copy.id],
    );
    const runs = await ctx.app.inject({ method: 'GET', url: '/runs?check=my-own', headers: ADMIN });
    assert.match(runs.body, /<td>Checkout v2<\/td>/);
    assert.match(runs.body, /<option value="my-own" selected>Checkout v2<\/option>/);
    assert.doesNotMatch(runs.body, /<td>search-copy<\/td>/);
    const run = await ctx.app.inject({ method: 'GET', url: '/runs/job-990001', headers: ADMIN });
    assert.match(run.body, /<h1>Checkout v2<\/h1>/);
  });

  it('shows tags in history diffs', () => {
    const s = (tags: string[]): Snapshot => ({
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
      tags,
    });
    assert.deepEqual(
      diffSnapshots(s(['a']), s(['a', 'b'])).map((c) => [c.field, c.from, c.to]),
      [['Tags', 'a', 'a, b']],
    );
    assert.deepEqual(diffSnapshots(s([]), { ...s([]), tags: undefined }), []);
  });

  it('browser checks can emulate a device; unknown ones are refused; it reaches the agent in the job config', async () => {
    const mk = (device: string) =>
      post('/checks', {
        name: `Phone ${device}`,
        slug: `phone-${device.replace(/\W/g, '')}`,
        type: 'browser',
        target: 'https://x.test',
        interval_seconds: '60',
        timeout_seconds: '60',
        cfg_spec: 'x.spec.ts',
        cfg_device: device,
        all_agents: 'on',
        enabled: 'on',
      });
    assert.equal((await mk('iPhone 13')).statusCode, 302);
    assert.match((await mk('Nokia 3310')).body, /Unknown device/);
    const c = (await ctx.db.query(`SELECT id, config FROM checks WHERE slug = 'phone-iphone13'`))
      .rows[0];
    assert.equal(c.config.device, 'iPhone 13');
    assertHas(
      (await ctx.app.inject({ method: 'GET', url: `/checks/${c.id}/edit`, headers: ADMIN })).body,
      'input[name="cfg_devices"][value="iPhone 13"][checked]',
    );
    const j = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/org/checks/${c.id}`, headers: api })
    ).json();
    assert.equal(j.config.device, 'iPhone 13');
  });
});
