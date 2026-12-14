import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  addCheckVia,
  enc,
  form,
  makeApp,
  runCheck,
  runPage,
  type TestCtx,
} from './helpers';
import { diffSnapshots, type Snapshot } from '../src/versions';
import { sha256 } from '../src/auth';
import { assertHas, assertText } from './dom';

const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  name: 'A',
  slug: 'a',
  type: 'http',
  target: 'https://a.test',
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

describe('check version history', () => {
  let ctx: TestCtx;
  let id: string;
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const base = {
    name: 'Login',
    type: 'http',
    target: 'https://login.test',
    interval_seconds: '60',
    timeout_seconds: '60',
    enabled: 'on',
    all_agents: 'on',
  };
  const versions = async (cid = id) =>
    (
      await ctx.db.query(
        'SELECT version, cause, created_by, changes FROM check_versions WHERE check_id = $1 ORDER BY version',
        [cid],
      )
    ).rows;
  const token = async (name: string, role = 'admin', org = 'main') => {
    const t = `cs_v_${name}`;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = $1), $2, $3, $4, 't')`,
      [org, name, sha256(t), role],
    );
    return { authorization: `Bearer ${t}` };
  };
  before(async () => {
    ctx = await makeApp();
    await post('/settings/secrets', { name: 'TOKEN_A', value: 'abc12345' });
    await addCheckVia(ctx, { ...base, slug: 'login', cfg_assertions: 'status = 200' });
    id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'login'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('compares snapshots field by field, treating assertions and steps through their form text', () => {
    assert.deepEqual(diffSnapshots(snap(), snap()), []);
    const d = diffSnapshots(
      snap(),
      snap({
        target: 'https://b.test',
        interval_seconds: 30,
        enabled: false,
        group_name: 'web',
        config: { degraded_ms: 500 },
        agent_ids: ['x'],
        sites: [{ site: 'hq', every_agent: true }],
      }),
    );
    assert.deepEqual(
      d.map((c) => c.field),
      ['Target', 'Interval (s)', 'Enabled', 'Group', 'Agents', 'Sites', 'degraded ms'],
    );
    assert.deepEqual(
      d.find((c) => c.field === 'Interval (s)'),
      { field: 'Interval (s)', from: '60', to: '30' },
    );
    const a = diffSnapshots(
      snap({ config: { assertions: [{ a: 1 }], assertions_text: 'status = 200' } }),
      snap({ config: { assertions: [{ a: 2 }], assertions_text: 'status = 201' } }),
    );
    assert.deepEqual(
      a.map((c) => [c.field, c.from, c.to]),
      [['assertions', 'status = 200', 'status = 201']],
      'one entry, in the words the form uses',
    );
    assert.equal(
      diffSnapshots(snap({ agent_ids: ['a', 'b'] }), snap({ agent_ids: ['b', 'a'] })).length,
      0,
      'order does not matter',
    );
  });

  it('records the first version when a check is created, and a version per real change only', async () => {
    assert.deepEqual(
      (await versions()).map((v) => [v.version, v.cause, v.created_by]),
      [[1, 'created', 'admin']],
    );
    assert.equal(
      (await post(`/checks/${id}`, { ...base, slug: 'login', cfg_assertions: 'status = 200' }))
        .statusCode,
      302,
    );
    assert.equal((await versions()).length, 1, 'saving without changing anything adds nothing');
    await post(`/checks/${id}`, {
      ...base,
      slug: 'login',
      interval_seconds: '30',
      target: 'https://login.test/v2',
      cfg_assertions: 'status = 200\ntime < 800',
    });
    const v = (await versions())[1];
    assert.equal(v.version, 2);
    assert.equal(v.cause, 'edited');
    assert.deepEqual(v.changes.map((c: { field: string }) => c.field).sort(), [
      'Interval (s)',
      'Target',
      'assertions',
    ]);
    assert.deepEqual(
      v.changes.find((c: { field: string }) => c.field === 'assertions'),
      { field: 'assertions', from: 'status = 200', to: 'status = 200\ntime < 800' },
    );
  });

  it('records pause and resume from the page, the API and group actions', async () => {
    await post(`/checks/${id}/toggle`, {});
    assert.equal((await versions()).at(-1)!.cause, 'paused');
    await post(`/checks/${id}/toggle`, {});
    assert.equal((await versions()).at(-1)!.cause, 'resumed');
    const t = await token('ci');
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/org/checks/${id}/enabled`,
      headers: t,
      payload: { enabled: false },
    });
    assert.deepEqual((({ cause, created_by }) => [cause, created_by])((await versions()).at(-1)!), [
      'paused',
      'token:ci',
    ]);
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/org/checks/${id}/enabled`,
      headers: t,
      payload: { enabled: true },
    });
    await post(`/checks/${id}`, {
      ...base,
      slug: 'login',
      group_name: 'web',
      cfg_assertions: 'status = 200',
    }); // joins a group through the form
    const before = (await versions()).length;
    await post('/groups/action', { group: 'web', do: 'pause' });
    await post('/groups/action', { group: 'web', do: 'pause' }); // already paused: no new version
    assert.equal((await versions()).length, before + 1);
    assert.equal((await versions()).at(-1)!.cause, 'paused');
    await post('/groups/action', { group: 'web', do: 'resume' });
    assert.equal((await versions()).at(-1)!.cause, 'resumed');
  });

  it('records changes made through the API with the token as the author', async () => {
    const t = await token('deployer');
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: t,
      payload: { name: 'Via API', type: 'http', target: 'https://api.test', interval_seconds: 60 },
    });
    const nid = r.json().id;
    assert.deepEqual(
      (await versions(nid)).map((v) => [v.cause, v.created_by]),
      [['created', 'token:deployer']],
    );
    await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/org/checks/${nid}`,
      headers: t,
      payload: {
        name: 'Via API',
        type: 'http',
        target: 'https://api.test/health',
        interval_seconds: 60,
      },
    });
    assert.deepEqual(
      (await versions(nid)).map((v) => v.cause),
      ['created', 'edited'],
    );
    const list = (
      await ctx.app.inject({ method: 'GET', url: `/api/v1/org/checks/${nid}/versions`, headers: t })
    ).json().versions;
    assert.deepEqual(
      list.map((v: { version: number }) => v.version),
      [2, 1],
      'newest first',
    );
    assert.equal(list[0].by, 'token:deployer');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/v1/org/checks/${nid}/versions/1`,
          headers: t,
        })
      ).json().snapshot.target,
      'https://api.test',
    );
  });

  it('shows the history with what changed and a way back, to admins only', async () => {
    const body = (await get(`/checks/${id}`)).body;
    assertHas(body, '#history');
    assertHas(body, 'span.vn', 'v1');
    assertHas(body, 'span.chip', 'current');
    assert.match(body, /What changed in v2/);
    assertText(body, 'Interval (s) 60 30');
    assert.match(body, /Compare with the current settings/);
    assert.match(body, new RegExp(`action="/checks/${id}/versions/1/restore"`));
    assert.match(body, new RegExp(`action="/checks/${id}/versions/1/clone"`));
    const ro = (await get(`/checks/${id}`, VIEWER)).body;
    assertHas(ro, 'span.vn', 'v1');
    assert.doesNotMatch(
      ro,
      /versions\/1\/restore/,
      'viewers can read the history but not act on it',
    );
    assert.equal((await post(`/checks/${id}/versions/1/restore`, {}, VIEWER)).statusCode, 403);
  });

  it('restores an earlier version, saving the current one first', async () => {
    const r = await post(`/checks/${id}/versions/1/restore`, {});
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /ok=Restored%20version%201/);
    const c = (
      await ctx.db.query('SELECT interval_seconds, target, config FROM checks WHERE id = $1', [id])
    ).rows[0];
    assert.equal(c.interval_seconds, 60);
    assert.equal(c.target, 'https://login.test');
    assert.equal(c.config.assertions_text, 'status = 200');
    const last = (await versions()).at(-1)!;
    assert.equal(last.cause, 'restored v1');
    assert.equal(last.created_by, 'admin');
    assert.ok(
      (await versions()).some((v) => v.cause === 'edited'),
      'the version that was replaced is still in the list',
    );
    assert.equal((await post(`/checks/${id}/versions/99/restore`, {})).statusCode, 302);
    assert.match(
      String((await post(`/checks/${id}/versions/99/restore`, {})).headers.location),
      /err=No%20such%20version/,
    );
  });

  it('restores assignments, and says what could not be restored exactly', async () => {
    await addCheckVia(ctx, {
      ...base,
      name: 'Pinned',
      slug: 'pinned',
      target: 'https://p.test/{{secret.TOKEN_A}}',
      all_agents: '' as never,
      scope: 'pick',
    });
    const pid = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'pinned'`)).rows[0].id;
    const agent = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('soon-gone', 'x', 'h', (SELECT id FROM orgs WHERE slug = 'main')) RETURNING id`,
      )
    ).rows[0].id;
    await ctx.db.query('INSERT INTO check_agents (check_id, agent_id) VALUES ($1, $2)', [
      pid,
      agent,
    ]);
    const { recordVersion } = await import('../src/versions');
    await recordVersion(
      ctx.db,
      (await ctx.db.query(`SELECT org_id FROM checks WHERE id = $1`, [pid])).rows[0].org_id,
      pid,
      'admin',
    ); // v2 now has the agent
    await post(`/checks/${pid}`, {
      ...base,
      name: 'Pinned',
      slug: 'pinned',
      target: 'https://p.test/other',
      scope: 'pick',
    });
    // another check takes the slug, the secret and the agent go away
    await ctx.db.query(`UPDATE checks SET slug = 'pinned-old' WHERE id = $1`, [pid]);
    await addCheckVia(ctx, { ...base, name: 'Squatter', slug: 'pinned' });
    await post('/settings/secrets/TOKEN_A/delete', {});
    await ctx.db.query('DELETE FROM check_agents WHERE check_id = $1', [pid]);
    await ctx.db.query('DELETE FROM agents WHERE id = $1', [agent]);
    const r = await post(`/checks/${pid}/versions/2/restore`, {});
    const msg = decodeURIComponent(String(r.headers.location));
    assert.match(msg, /slug "pinned" is used by another check now, so the current slug was kept/);
    assert.match(msg, /secret TOKEN_A, which no longer exists/);
    assert.match(msg, /1 agent from that version no longer exists/);
    assert.equal(
      (await ctx.db.query('SELECT slug FROM checks WHERE id = $1', [pid])).rows[0].slug,
      'pinned-old',
    );
    assert.equal(
      (await ctx.db.query('SELECT target FROM checks WHERE id = $1', [pid])).rows[0].target,
      'https://p.test/{{secret.TOKEN_A}}',
    );
  });

  it('clones a version as a paused copy with its own slug', async () => {
    const r = await post(`/checks/${id}/versions/1/clone`, {});
    const copy = String(r.headers.location).match(/\/checks\/([0-9a-f-]{36})/)![1];
    const c = (
      await ctx.db.query('SELECT name, slug, enabled, target FROM checks WHERE id = $1', [copy])
    ).rows[0];
    assert.deepEqual(
      [c.name, c.slug, c.enabled, c.target],
      ['Login (copy)', 'login-copy', false, 'https://login.test'],
    );
    assert.deepEqual(
      (await versions(copy)).map((v) => v.cause),
      ['cloned from v1'],
    );
    await post(`/checks/${id}/versions/1/clone`, {});
    assert.ok(
      (await ctx.db.query(`SELECT 1 FROM checks WHERE slug = 'login-copy-2'`)).rowCount,
      'a second clone gets its own slug',
    );
  });

  it("keeps one team out of another team's history", async () => {
    await post('/settings/orgs', { name: 'Other' });
    const other = { ...ADMIN, cookie: 'cs_org=other' };
    assert.equal((await post(`/checks/${id}/versions/1/restore`, {}, other)).statusCode, 404);
    assert.equal((await post(`/checks/${id}/versions/1/clone`, {}, other)).statusCode, 404);
    const t = await token('theirs', 'admin', 'other');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/v1/org/checks/${id}/versions`,
          headers: t,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/v1/org/checks/${id}/versions/1/restore`,
          headers: t,
        })
      ).statusCode,
      404,
    );
  });

  it('API restore needs an admin token, and audits what it did', async () => {
    const viewer = await token('ro', 'viewer');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/v1/org/checks/${id}/versions/1/restore`,
          headers: viewer,
        })
      ).statusCode,
      403,
    );
    const admin = await token('rw');
    const r = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/org/checks/${id}/versions/1/restore`,
      headers: admin,
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().restored, true);
    const actions = (
      await ctx.db.query(
        `SELECT action, target, detail FROM audit_log WHERE action IN ('check.restore_version','check.clone_version') ORDER BY id`,
      )
    ).rows;
    assert.ok(
      actions.some(
        (a) =>
          a.action === 'check.restore_version' && a.target === 'Login' && a.detail === 'version 1',
      ),
    );
    assert.ok(
      actions.some((a) => a.action === 'check.clone_version' && a.detail === 'from version 1'),
    );
  });

  it('stamps each run with the version that produced it, and marks the changes on the charts', async () => {
    await ctx.db.query(`UPDATE checks SET all_agents = true WHERE id = $1`, [id]);
    const uid = await runCheck(ctx, 'login');
    const latest = (await versions()).at(-1)!.version;
    assert.equal(
      (await ctx.db.query('SELECT check_version FROM runs WHERE uid = $1', [uid])).rows[0]
        .check_version,
      latest,
    );
    assert.match((await runPage(ctx.app, uid)).body, new RegExp(`>check v${latest}</a>`));
    await ctx.db.query(`UPDATE runs SET ts = now() - interval '2 hours' WHERE uid = $1`, [uid]);
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, test_id, status, duration_ms) VALUES ('job-9901','job-9901', now() - interval '3 hours', $1, (SELECT id FROM agents LIMIT 1), 'local', 'login', 'passed', 100)`,
      [id],
    );
    const page = (await get(`/checks/${id}`)).body;
    const specs = [...page.matchAll(/<div class="ichart" data-spec="([^"]*)"/g)].map((m) =>
      JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')),
    );
    const ev = specs.flatMap((s) => s.events ?? []);
    assert.ok(ev.length >= 1, 'versions inside the charted range are markers');
    assert.ok(
      ev.every((e: { label: string }) => /^v\d+ /.test(e.label)),
      'labelled with version, cause and author',
    );
    assert.ok(!ev.some((e: { label: string }) => /baseline/.test(e.label)));
  });
});
