import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { assertHas, assertLacks, assertText, select } from './dom';
import { TYPES } from '../src/pages.kit';

describe('the check form helps with what to enter', () => {
  let ctx: TestCtx;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });

  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('offers the tests of the repository as a list when a browser check names its test', async () => {
    await post('/tests/save', { path: 'checkout.spec.ts', content: '// checkout\n', do: 'save' });
    await post('/tests/save', { path: 'login/sso.spec.ts', content: '// sso\n', do: 'save' });
    await post('/tests/save', { path: 'helpers.ts', content: '// not a test\n', do: 'save' });
    const page = (await get('/checks/new')).body;
    assertHas(page, 'input[name="cfg_spec"]');
    // a real list, with every test in it whatever is typed in the box, and a way to name a file that is not there
    const options = select(page, 'select.spec-pick option').map((o) => o.attrs.value);
    assert.deepEqual(options.sort(), ['', 'checkout.spec.ts', 'login/sso.spec.ts']);
    assertText(page, '2 tests in your repository');
    assertHas(page, 'a[href="/tests/builder"]', 'Build one step by step');
  });

  it('keeps the chosen test when a check is edited', async () => {
    await post('/checks', {
      name: 'Checkout',
      slug: 'checkout',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'checkout.spec.ts',
      interval_seconds: '300',
      timeout_seconds: '120',
      enabled: 'on',
      all_agents: 'on',
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    const page = (await get(`/checks/${id}/edit`)).body;
    assertHas(page, 'input[name="cfg_spec"][value="checkout.spec.ts"]');
    // the list still holds every test, and the chosen one is the selected entry
    assert.equal(select(page, 'select.spec-pick option').length, 3);
    assert.deepEqual(
      select(page, 'select.spec-pick option[selected]').map((o) => o.attrs.value),
      ['checkout.spec.ts'],
    );
  });

  it('lists the tests of the team being worked in and no other team’s', async () => {
    assert.equal((await post('/settings/orgs', { name: 'Payments Team' })).statusCode, 302);
    const asPayments = { ...ADMIN, ...form, cookie: 'cs_org=payments-team' };
    await ctx.app.inject({
      method: 'POST',
      url: '/tests/save',
      headers: asPayments,
      payload: enc({ path: 'refunds.spec.ts', content: '// refunds\n', do: 'save' }),
    });
    const names = async (headers: Record<string, string>) =>
      select(
        (await ctx.app.inject({ method: 'GET', url: '/checks/new', headers })).body,
        'select.spec-pick option',
      )
        .map((o) => o.attrs.value)
        .filter(Boolean)
        .sort();
    assert.deepEqual(await names(ADMIN), ['checkout.spec.ts', 'login/sso.spec.ts']);
    assert.deepEqual(await names({ ...ADMIN, cookie: 'cs_org=payments-team' }), [
      'refunds.spec.ts',
    ]);
  });

  it('says in plain words what each kind of check does, and shows only the one chosen', async () => {
    const page = (await get('/checks/new')).body;
    const paragraphs = select(page, '.typehelp p');
    assert.deepEqual(
      paragraphs.map((p) => p.attrs['data-for']).sort(),
      [...TYPES].sort(),
      'every type has its explanation',
    );
    for (const p of paragraphs)
      assert.ok(p.text.length > 40, `${p.attrs['data-for']} is explained`);
    assertLacks(
      page,
      '.typehelp p[data-for="http"][hidden]',
      undefined,
      'the chosen type is shown',
    );
    assertHas(
      page,
      '.typehelp p[data-for="ssl"][hidden]',
      undefined,
      'the others are hidden until chosen',
    );
  });

  it('keeps the rest of the settings folded, and says what is in them', async () => {
    const fresh = (await get('/checks/new')).body;
    assertHas(fresh, 'details#more summary', 'Timeout, group and tags');
    assertLacks(fresh, 'details#more[open]');
    assertHas(fresh, 'details#more input[name="slug"]');
    assertHas(fresh, 'details#more input[name="timeout_seconds"]');
    assertHas(fresh, 'details#more input[name="group_name"]');
    // what a person fills in first is outside it
    for (const name of ['name', 'type', 'target', 'interval_seconds'])
      assertLacks(fresh, `details#more [name="${name}"]`, undefined, `${name} is in plain sight`);
    await post('/checks', {
      name: 'Folded',
      slug: 'folded',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '60',
      timeout_seconds: '45',
      group_name: 'prod',
      tags: 'edge, web',
      enabled: 'on',
      all_agents: 'on',
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'folded'`)).rows[0].id;
    const edit = (await get(`/checks/${id}/edit`)).body;
    assertText(edit, 'timeout 45 s · group prod · tags edge, web · slug folded');
    assertLacks(edit, 'details#more[open]');
  });

  it('opens the folded settings by itself when the form comes back with a problem inside them', async () => {
    const r = await post('/checks', {
      name: 'Bad timeout',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '60',
      timeout_seconds: '9999',
      enabled: 'on',
      all_agents: 'on',
    });
    assert.equal(r.statusCode, 400);
    assertHas(r.body, 'details#more[open]');
  });

  it('puts the proxy and route-tracing options in a Network section that opens only when something is set', async () => {
    const fresh = (await get('/checks/new')).body;
    assertHas(fresh, '[data-for="http api browser"] details.adv summary', 'Network');
    assertLacks(fresh, '[data-for="http api browser"] details.adv[open]');
    assertText(fresh, 'A proxy in use is found and measured automatically');
    await post('/checks', {
      name: 'Proxied',
      slug: 'proxied',
      type: 'http',
      target: 'https://example.com',
      interval_seconds: '60',
      timeout_seconds: '30',
      cfg_proxy: 'http://proxy.corp:3128',
      enabled: 'on',
      all_agents: 'on',
    });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'proxied'`)).rows[0].id;
    assertHas(
      (await get(`/checks/${id}/edit`)).body,
      '[data-for="http api browser"] details.adv[open]',
    );
  });
});

describe('the browser check form stays short', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('keeps the options in collapsed rows that say what is set, not in one long page', async () => {
    const page = (await ctx.app.inject({ method: 'GET', url: '/checks/new', headers: ADMIN })).body;
    for (const id of ['devs', 'keep', 'pwsettings', 'more', 'rel'])
      assertHas(page, `details#${id}.adv summary`, undefined, `${id} is its own folded row`);
    // what used to be rows of their own sit inside the row they belong to
    assertHas(page, 'details#pwsettings #limits');
    assertHas(page, 'details#pwsettings #secrets input[name="cfg_secrets"]');
    assertHas(page, 'details#keep #quality');
    assertLacks(page, 'details#keep[open]', undefined, 'and stays folded until it holds something');
    assert.doesNotMatch(
      page,
      /ssh: server, host or host:port/,
      'the help for every other type is not dumped under the form',
    );
  });
});
