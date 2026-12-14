import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import {
  ALL_KEYS,
  AREAS,
  BUILTIN,
  TEMPLATES,
  canGrant,
  needFor,
  normalize,
  slugOf,
} from '../src/permissions';
import { assertHas } from './dom';

const cookieOf = (r: { headers: Record<string, unknown> }) => {
  const raw = r.headers['set-cookie'];
  const arr = Array.isArray(raw) ? raw : [String(raw ?? '')];
  return arr
    .map((c) => String(c).split(';')[0])
    .filter((c) => !c.endsWith('='))
    .join('; ');
};
const set = (...p: string[]) => ({ perms: new Set(p) });

describe('the permission catalog', () => {
  it('fills in what a permission needs, drops what it does not know, and lets * stand for everything', () => {
    assert.deepEqual(normalize(['checks.edit']), ['checks.view', 'checks.edit']);
    assert.deepEqual(normalize(['alerts.edit']), ['alerts.view', 'alerts.ack', 'alerts.edit']);
    assert.deepEqual(normalize(['roles.edit']), ['members.view', 'roles.edit']);
    assert.deepEqual(normalize(['nonsense', 'checks.view']), ['checks.view']);
    assert.deepEqual(normalize(['checks.view', '*']), ['*']);
  });
  it('has a description for every permission and no duplicates', () => {
    assert.equal(new Set(ALL_KEYS).size, ALL_KEYS.length);
    for (const a of AREAS)
      for (const p of a.perms) {
        assert.ok(p.label && p.hint, p.key);
        assert.equal(p.key.split('.')[0], a.id);
      }
    for (const t of TEMPLATES)
      assert.deepEqual(t.perms, normalize(t.perms), `${t.slug} is already normalized`);
    assert.deepEqual(
      BUILTIN.viewer.perms.filter((k) => !k.endsWith('.view')),
      [],
    );
    for (const k of ['audit.view', 'members.view', 'tokens.view', 'secrets.view'])
      assert.ok(!BUILTIN.viewer.perms.includes(k), `a viewer does not get ${k}`);
  });
  it('lets nobody grant more than they hold', () => {
    assert.ok(canGrant(set('*'), ['*']));
    assert.ok(canGrant(set('*'), ['checks.view']));
    assert.ok(canGrant(set('checks.view', 'checks.run'), ['checks.view']));
    assert.ok(!canGrant(set('checks.view', 'checks.run'), ['checks.edit']));
    assert.ok(!canGrant(set('checks.view', 'checks.edit'), ['*']));
  });
  it('names the permission every route needs, and an admin for anything unknown', () => {
    assert.equal(needFor('GET', '/checks'), 'checks.view');
    assert.equal(needFor('GET', '/checks/new'), 'checks.edit');
    assert.equal(needFor('POST', '/checks/abc/delete'), 'checks.delete');
    assert.equal(needFor('POST', '/checks/abc/run-now'), 'checks.run');
    assert.equal(needFor('POST', '/checks/bulk', { do: 'delete' }), 'checks.delete');
    assert.equal(needFor('POST', '/alerts/ack'), 'alerts.ack');
    assert.equal(needFor('POST', '/alerts/rules'), 'alerts.edit');
    assert.equal(needFor('GET', '/audit.csv'), 'audit.view');
    assert.equal(needFor('POST', '/settings/roles/x/delete'), 'roles.edit');
    assert.equal(needFor('GET', '/settings/roles/new'), 'roles.edit');
    assert.equal(needFor('GET', '/settings/roles'), 'members.view');
    assert.equal(needFor('POST', '/settings/password'), '');
    assert.equal(needFor('POST', '/something/never/seen'), '*');
    assert.equal(needFor('GET', '/'), '');
  });
  it('makes a readable slug', () => {
    assert.equal(slugOf('  On-call  Engineer! '), 'on-call-engineer');
    assert.equal(slugOf('!!!'), '');
  });
});

describe('roles in a team', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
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
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const login = async (username: string, password: string) => ({
    cookie: cookieOf(await post('/login', { username, password }, {})),
  });
  const settle = () => new Promise((r) => setTimeout(r, 120));
  const roleRow = async (slug: string) =>
    (await ctx.db.query('SELECT * FROM roles WHERE org_id = $1 AND slug = $2', [orgId, slug]))
      .rows[0];
  const addPerson = async (username: string, role: string) => {
    const r = await post('/settings/members/create', {
      username,
      password: 'password-12345',
      role,
    });
    assert.ok(r.statusCode < 400, r.body);
    return login(username, 'password-12345');
  };
  let oncall: Record<string, string>;

  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    orgId = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
  });
  after(async () => {
    await ctx.close();
  });

  it('gives every team an Admin and a Viewer role that follow the catalog', async () => {
    const rows = (
      await ctx.db.query(
        'SELECT slug, builtin, permissions FROM roles WHERE org_id = $1 ORDER BY slug',
        [orgId],
      )
    ).rows;
    assert.deepEqual(
      rows.map((r) => r.slug),
      ['admin', 'viewer'],
    );
    assert.deepEqual(rows[0].permissions, ['*']);
    assert.ok(rows.every((r) => r.builtin));
    const id = (
      await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('second', 'Second') RETURNING id`)
    ).rows[0].id;
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM roles WHERE org_id = $1', [id])).rows[0]
        .n,
      2,
    );
  });

  it('shows the permission matrix to someone who can manage roles, and the list to everyone who sees people', async () => {
    const list = (await get('/settings/roles')).body;
    assert.match(list, /Admin/);
    assert.match(list, /Viewer/);
    assert.match(list, /built in/);
    const form1 = (await get('/settings/roles/new')).body;
    assertHas(form1, '[name="perm"][value="checks.delete"]');
    assertHas(form1, '[name="perm"][value="audit.view"]');
    assert.match(form1, /Operator/);
    assert.match(form1, /roles\.js/);
    const tpl = (await get('/settings/roles/new?from=operator')).body;
    assertHas(tpl, '[value="Operator"]');
    assertHas(tpl, '[value="checks.run"][checked]');
  });

  it('creates a role with exactly the permissions ticked, and the audit log says so', async () => {
    const r = await post('/settings/roles', {
      name: 'On-call',
      description: 'Watches the shop',
      perm: ['checks.run', 'alerts.ack', 'maintenance.edit'],
    });
    assert.equal(r.statusCode, 302, r.body);
    assert.match(String(r.headers.location), /ok=/);
    const row = await roleRow('on-call');
    assert.deepEqual(row.permissions, [
      'checks.view',
      'checks.run',
      'alerts.view',
      'alerts.ack',
      'maintenance.view',
      'maintenance.edit',
    ]);
    assert.equal(row.builtin, false);
    assert.equal(row.created_by, 'admin');
    await settle();
    const e = (
      await ctx.db.query(
        `SELECT * FROM audit_log WHERE action = 'role.create' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    assert.equal(e.resource_type, 'role');
    assert.equal(e.resource_name, 'On-call');
    assert.equal(e.outcome, 'success');
    const ch = (e.changes as Array<{ field: string; from: unknown; to: unknown }>).find(
      (c) => c.field === 'permissions.checks.run',
    );
    assert.deepEqual([ch?.from, ch?.to], [null, 'yes']);
    assert.ok(
      !(e.changes as Array<{ field: string }>).some((c) => c.field === 'permissions.checks.delete'),
      'only what the role grants is listed',
    );
  });

  it('refuses a role without a name, with no permissions, with a reserved or duplicate name', async () => {
    assert.equal(
      (await post('/settings/roles', { name: '', perm: 'checks.view' })).statusCode,
      400,
    );
    assert.match(
      (await post('/settings/roles', { name: 'Empty' })).body,
      /at least one permission/,
    );
    assert.match(
      (await post('/settings/roles', { name: 'Admin', perm: 'checks.view' })).body,
      /reserved/,
    );
    assert.match(
      (await post('/settings/roles', { name: 'on-call', perm: 'checks.view' })).body,
      /already exists/,
    );
    assert.match(
      (await post('/settings/roles', { name: 'Bogus', perm: ['made.up'] })).body,
      /at least one permission/,
    );
  });

  it('applies the role: a person with it can run a check but not delete one, and does not see the audit log', async () => {
    oncall = await addPerson('olive', 'on-call');
    assert.equal((await get('/checks', oncall)).statusCode, 200);
    assert.equal((await get(`/checks/${checkId}`, oncall)).statusCode, 200);
    const del = await post(`/checks/${checkId}/delete`, {}, oncall);
    assert.equal(del.statusCode, 403);
    assert.match(del.body, /checks\.delete/);
    assert.equal((await post(`/checks/${checkId}`, { name: 'x' }, oncall)).statusCode, 403);
    assert.notEqual((await post(`/checks/${checkId}/run-now`, {}, oncall)).statusCode, 403);
    assert.equal((await get('/audit', oncall)).statusCode, 403);
    assert.equal((await get('/audit.csv', oncall)).statusCode, 403);
    assert.equal((await get('/settings/roles/new', oncall)).statusCode, 403);
    assert.equal((await get('/settings/roles', oncall)).statusCode, 403);
    assert.equal(
      (await post('/settings/roles', { name: 'Sneaky', perm: 'checks.view' }, oncall)).statusCode,
      403,
    );
    assert.equal((await get('/alerts', oncall)).statusCode, 200);
    assert.equal((await get('/slos', oncall)).statusCode, 403);
    assert.equal((await get('/variables', oncall)).statusCode, 403);
  });

  it('hides what a role cannot use from the menu and the buttons', async () => {
    const nav = (await get('/checks', oncall)).body;
    assert.ok(!/href="\/audit"/.test((await get('/settings', oncall)).body), 'no audit link');
    assert.ok(!/href="\/slos"/.test(nav), 'no SLO link');
    assertHas(nav, '[href="/alerts"]');
    assert.ok(!/href="\/checks\/new"/.test(nav), 'no new-check button');
    const adminNav = (await get('/checks')).body;
    assertHas((await get('/settings')).body, '[href="/audit"]');
    assertHas(adminNav, '[href="/slos"]');
    const settings = (await get('/settings', oncall)).body;
    assert.ok(!/Add people/.test(settings));
    assert.ok(!/API tokens for/.test(settings));
    assert.ok(!/Secrets for/.test(settings));
  });

  it('lets the built-in viewer look and nothing else', async () => {
    assert.equal((await get('/checks', VIEWER)).statusCode, 200);
    assert.equal((await post(`/checks/${checkId}/delete`, {}, VIEWER)).statusCode, 403);
    assert.equal((await post(`/checks/${checkId}/run-now`, {}, VIEWER)).statusCode, 403);
    assert.equal((await get('/audit', VIEWER)).statusCode, 403);
    assert.equal((await get('/settings/roles', VIEWER)).statusCode, 403);
    assert.equal(
      (await post('/settings/password', { current: 'x', next: 'y' }, VIEWER)).statusCode !== 403,
      true,
      'their own account stays theirs',
    );
  });

  it('changes what people can do as soon as the role changes', async () => {
    const r = await post('/settings/roles/on-call', {
      name: 'On-call',
      description: 'Watches the shop',
      perm: ['checks.run', 'checks.delete', 'alerts.ack', 'audit.view'],
    });
    assert.equal(r.statusCode, 302, r.body);
    assert.deepEqual((await roleRow('on-call')).permissions, [
      'checks.view',
      'checks.run',
      'checks.delete',
      'alerts.view',
      'alerts.ack',
      'audit.view',
    ]);
    assert.equal((await get('/audit', oncall)).statusCode, 200);
    assert.equal(
      (await get('/maintenance', oncall)).statusCode,
      403,
      'a permission that was unticked is gone',
    );
    await settle();
    const e = (
      await ctx.db.query(
        `SELECT * FROM audit_log WHERE action = 'role.update' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    const fields = e.changes as Array<{ field: string; from: unknown; to: unknown }>;
    assert.deepEqual(
      fields
        .filter((c) => c.to === 'yes')
        .map((c) => c.field)
        .sort(),
      ['permissions.audit.view', 'permissions.checks.delete'],
    );
    assert.deepEqual(
      fields
        .filter((c) => c.from === 'yes' && c.to === null)
        .map((c) => c.field)
        .sort(),
      ['permissions.maintenance.edit', 'permissions.maintenance.view'],
    );
  });

  it('cannot give a role more than its giver holds, nor assign a stronger role', async () => {
    await post('/settings/roles', {
      name: 'Role manager',
      perm: ['roles.edit', 'members.edit', 'checks.view'],
    });
    const mgr = await addPerson('mallory', 'role-manager');
    const esc = await post(
      '/settings/roles',
      { name: 'Escalated', perm: ['checks.delete', 'checks.view'] },
      mgr,
    );
    assert.equal(esc.statusCode, 400);
    assert.match(esc.body, /more than you/);
    assert.equal(await roleRow('escalated'), undefined);
    const okRole = await post('/settings/roles', { name: 'Reader', perm: ['checks.view'] }, mgr);
    assert.equal(okRole.statusCode, 302);
    const noAdmin = await post(
      '/settings/members/create',
      { username: 'eve', password: 'password-12345', role: 'admin' },
      mgr,
    );
    assert.match(String(noAdmin.headers.location), /err=/);
    assert.equal((await ctx.db.query(`SELECT 1 FROM users WHERE username = 'eve'`)).rowCount, 0);
    const olive = (await ctx.db.query(`SELECT id FROM users WHERE username = 'olive'`)).rows[0].id;
    const noRaise = await post(`/settings/members/${olive}/role`, { role: 'admin' }, mgr);
    assert.match(String(noRaise.headers.location), /err=/);
    assert.equal(
      (await ctx.db.query(`SELECT role FROM org_members WHERE user_id = $1`, [olive])).rows[0].role,
      'on-call',
    );
    // a role holding more than the manager cannot be edited or deleted by them either
    assert.match(
      String(
        (await post('/settings/roles/on-call', { name: 'On-call', perm: ['checks.view'] }, mgr))
          .headers.location,
      ),
      /err=/,
    );
    assert.match(
      String((await post('/settings/roles/on-call/delete', {}, mgr)).headers.location),
      /err=/,
    );
    // and nobody can take over an admin by giving them a weaker role
    const adminId = (
      await ctx.db.query(
        `SELECT user_id FROM org_members WHERE org_id = $1 AND role = 'admin' LIMIT 1`,
        [orgId],
      )
    ).rows[0]?.user_id;
    if (adminId)
      assert.match(
        String(
          (await post(`/settings/members/${adminId}/role`, { role: 'viewer' }, mgr)).headers
            .location,
        ),
        /err=/,
      );
  });

  it('shows the team’s own roles wherever a role is chosen, and refuses one that does not exist', async () => {
    const s = (await get('/settings')).body;
    assertHas(s, 'option[value="on-call"]');
    assertHas(s, 'option[value="role-manager"]');
    const bad = await post('/settings/members/create', {
      username: 'nobody',
      password: 'password-12345',
      role: 'not-a-role',
    });
    assert.match(String(bad.headers.location), /err=/);
    assert.equal((await ctx.db.query(`SELECT 1 FROM users WHERE username = 'nobody'`)).rowCount, 0);
  });

  it('protects the built-in roles', async () => {
    for (const slug of ['admin', 'viewer']) {
      assert.match(
        String(
          (await post(`/settings/roles/${slug}`, { name: 'Hacked', perm: ['checks.view'] })).headers
            .location,
        ),
        /err=/,
      );
      assert.match(
        String((await post(`/settings/roles/${slug}/delete`, {})).headers.location),
        /err=/,
      );
    }
    assert.equal((await roleRow('viewer')).name, 'Viewer');
    assert.match((await get('/settings/roles/viewer')).body, /cannot be changed/);
    await assert.rejects(
      ctx.db.query(`DELETE FROM roles WHERE org_id = $1 AND slug = 'on-call'`, [orgId]),
      /org_members_role_fk|violates foreign key/,
      'the database also refuses to drop a role people still hold',
    );
  });

  it('deletes a role by moving its people to another, and records it', async () => {
    const page = (await get('/settings/roles/on-call/delete')).body;
    assert.match(page, /1 person has this role/);
    const none = await post('/settings/roles/on-call/delete', {});
    assert.equal(none.statusCode, 400);
    assert.ok(await roleRow('on-call'));
    const gone = await post('/settings/roles/on-call/delete', { move_to: 'viewer' });
    assert.equal(gone.statusCode, 302, gone.body);
    assert.equal(await roleRow('on-call'), undefined);
    assert.equal(
      (
        await ctx.db.query(
          `SELECT m.role FROM org_members m JOIN users u ON u.id = m.user_id WHERE u.username = 'olive'`,
        )
      ).rows[0].role,
      'viewer',
    );
    assert.equal(
      (await get('/audit', oncall)).statusCode,
      403,
      'the moved person now has the viewer’s access',
    );
    await settle();
    const e = (
      await ctx.db.query(
        `SELECT * FROM audit_log WHERE action = 'role.delete' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    assert.equal(e.outcome, 'success');
    assert.equal(e.resource_type, 'role');
    assert.match(String(e.detail), /moved to viewer/);
    assert.ok(
      (e.before as { permissions: Record<string, string> }).permissions['audit.view'] === 'yes',
    );
    const unused = await post('/settings/roles', { name: 'Temp', perm: 'checks.view' });
    assert.equal(unused.statusCode, 302);
    assert.equal((await post('/settings/roles/temp/delete', {})).statusCode, 302);
    assert.equal(await roleRow('temp'), undefined);
  });

  it('records a refused attempt as denied', async () => {
    const r = await post('/settings/roles', { name: 'Nope', perm: 'checks.view' }, VIEWER);
    assert.equal(r.statusCode, 403);
    await settle();
    const e = (
      await ctx.db.query(
        `SELECT * FROM audit_log WHERE action = 'role.create' AND outcome = 'denied' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    assert.ok(e, 'a denied event exists');
    assert.equal(e.status, 403);
  });

  it('keeps each team’s roles to itself', async () => {
    const other = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'second'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO roles (org_id, slug, name, permissions) VALUES ($1, 'only-there', 'Only there', ARRAY['checks.view'])`,
      [other],
    );
    assert.ok(!/Only there/.test((await get('/settings/roles')).body));
    const u = (await ctx.db.query(`SELECT id FROM users WHERE username = 'olive'`)).rows[0].id;
    await assert.rejects(
      ctx.db.query(
        `UPDATE org_members SET role = 'only-there' WHERE org_id = $1 AND user_id = $2`,
        [orgId, u],
      ),
      /foreign key|violates/,
      'a role of another team cannot be held here',
    );
  });
});
