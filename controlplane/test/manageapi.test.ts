import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';

describe('API for alert channels and rules, status pages, maintenance and changes', () => {
  let ctx: TestCtx;
  let org: string;
  const H = { authorization: 'Bearer cs_mng' };
  const RO = { authorization: 'Bearer cs_mro' };
  const call = (method: string, url: string, payload?: object, headers = H) =>
    ctx.app.inject({ method: method as 'GET', url: `/api/v1/org${url}`, headers, payload });
  before(async () => {
    ctx = await makeApp({}, undefined, async () => undefined);
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1,'m',$2,'admin','t'),($1,'r',$3,'viewer','t')`,
      [org, sha256('cs_mng'), sha256('cs_mro')],
    );
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      target: 'https://shop.example.com',
    });
    await addCheckVia(ctx, {
      name: 'Search',
      slug: 'search',
      target: 'https://search.example.com',
    });
    await call('PUT', '/secrets/HOOKSIGN', { value: 'x' });
  });
  after(async () => {
    await ctx.close();
  });

  it('alert channels: create, read back, update, validate, delete', async () => {
    const c = await call('POST', '/alerts/channels', {
      name: 'ops-slack',
      kind: 'slack',
      url: 'https://hooks.slack.com/services/T/B/x',
    });
    assert.equal(c.statusCode, 201);
    const id = c.json().id;
    const got = (await call('GET', `/alerts/channels/${id}`)).json();
    assert.deepEqual(
      [got.name, got.kind, got.url_set, got.url_host, got.enabled],
      ['ops-slack', 'slack', true, 'hooks.slack.com', true],
    );
    assert.ok(
      !JSON.stringify(got).includes('services/T/B/x'),
      'the webhook URL is a credential and is never sent back',
    );
    assert.equal((await call('GET', `/alerts/channels/${id}`, undefined, RO)).statusCode, 200);
    assert.ok(
      !(await call('GET', '/alerts/channels', undefined, RO)).body.includes('services/T/B/x'),
      'not even to a viewer token',
    );
    assert.equal(
      (
        await call('PUT', `/alerts/channels/${id}`, {
          name: 'ops-slack',
          kind: 'webhook',
          url: 'https://hooks.example.com/a',
          sign_secret: 'hooksign',
        })
      ).statusCode,
      200,
    );
    const upd = (await call('GET', `/alerts/channels/${id}`)).json();
    assert.deepEqual([upd.kind, upd.sign_secret], ['webhook', 'HOOKSIGN']);
    const email = await call('POST', '/alerts/channels', {
      name: 'mail',
      kind: 'email',
      recipients: 'a@example.com, b@example.com',
    });
    assert.equal(email.statusCode, 201);
    assert.equal(
      (await call('GET', `/alerts/channels/${email.json().id}`)).json().recipients,
      'a@example.com, b@example.com',
    );
    for (const [b, re, code] of [
      [{ name: 'x', kind: 'fax' }, /needs a name and a kind/, 400],
      [{ name: 'x', kind: 'webhook', url: 'ftp://x' }, /valid http\(s\) URL/, 400],
      [{ name: 'ops-slack', kind: 'slack', url: 'https://h.example.com/' }, /already exists/, 409],
      [
        { name: 'y', kind: 'webhook', url: 'https://h/{{secret.NOPE}}' },
        /Unknown secret: NOPE/,
        400,
      ],
      [{ name: 'z', kind: 'email', recipients: 'not-an-address' }, /valid email/, 400],
    ] as const) {
      const r = await call('POST', '/alerts/channels', b);
      assert.equal(r.statusCode, code, JSON.stringify(b));
      assert.match(r.json().error, re);
    }
    assert.equal(
      (
        await call(
          'POST',
          '/alerts/channels',
          { name: 'ro', kind: 'slack', url: 'https://h.example.com/' },
          RO,
        )
      ).statusCode,
      403,
    );
    assert.equal((await call('GET', '/alerts/channels')).json().channels.length, 2);
    assert.equal((await call('DELETE', `/alerts/channels/${id}`)).statusCode, 204);
    assert.equal((await call('GET', `/alerts/channels/${id}`)).statusCode, 404);
    assert.equal((await call('DELETE', `/alerts/channels/${id}`)).statusCode, 404);
  });

  it('alert rules: references by name, every field round-trips, validation, delete', async () => {
    await call('POST', '/alerts/channels', {
      name: 'pager',
      kind: 'webhook',
      url: 'https://hooks.example.com/p',
    });
    const body = {
      name: 'Checkout slow',
      kind: 'duration_over_ms',
      threshold: 2500,
      consecutive: 3,
      check: 'checkout',
      channel: 'mail',
      error_contains: '',
      renotify_minutes: 30,
      severity: 'warning',
      message_template: '{{check}} is slow {{why}}',
      escalate_channel: 'pager',
      escalate_after_minutes: 20,
    };
    const c = await call('POST', '/alerts/rules', body);
    assert.equal(c.statusCode, 201, c.body);
    const id = c.json().id;
    const got = (await call('GET', `/alerts/rules/${id}`)).json();
    assert.deepEqual(
      [
        got.name,
        got.kind,
        got.threshold,
        got.consecutive,
        got.check,
        got.channel,
        got.renotify_minutes,
        got.severity,
        got.escalate_channel,
        got.escalate_after_minutes,
        got.enabled,
        got.message_template,
      ],
      [
        'Checkout slow',
        'duration_over_ms',
        2500,
        3,
        'checkout',
        'mail',
        30,
        'warning',
        'pager',
        20,
        true,
        '{{check}} is slow {{why}}',
      ],
    );
    assert.equal(
      (await call('PUT', `/alerts/rules/${id}`, { ...body, threshold: 4000, enabled: false }))
        .statusCode,
      200,
    );
    const upd = (await call('GET', `/alerts/rules/${id}`)).json();
    assert.deepEqual([upd.threshold, upd.enabled], [4000, false]);
    const metric = await call('POST', '/alerts/rules', {
      name: 'Proxy loss',
      kind: 'proxy_loss_over_pct',
      threshold: 10,
      consecutive: 2,
    });
    assert.equal(metric.statusCode, 201);
    for (const [b, re] of [
      [{ ...body, name: '' }, /needs a name/],
      [{ ...body, kind: 'nope' }, /condition/],
      [{ ...body, check: 'missing' }, /Unknown check "missing"/],
      [{ ...body, channel: 'missing' }, /Unknown channel/],
      [{ ...body, severity: 'loud' }, /severity/],
      [{ ...body, escalate_after_minutes: 2 }, /escalate/],
      [{ ...body, kind: 'duration_anomaly', threshold: 1 }, /Sensitivity/],
    ] as const) {
      const r = await call('POST', '/alerts/rules', b);
      assert.equal(r.statusCode, 400, JSON.stringify(b).slice(0, 80));
      assert.match(r.json().error, re);
    }
    assert.equal((await call('GET', '/alerts/rules')).json().rules.length, 2);
    assert.equal((await call('DELETE', `/alerts/rules/${id}`)).statusCode, 204);
    assert.equal((await call('GET', `/alerts/rules/${id}`)).statusCode, 404);
  });

  it('status pages: components by check slug keep their order; update replaces them; delete', async () => {
    const c = await call('POST', '/status-pages', {
      slug: 'acme',
      title: 'Acme',
      description: 'Status',
      published: true,
      components: [{ check: 'search', label: 'Search' }, { check: 'checkout' }],
    });
    assert.equal(c.statusCode, 201, c.body);
    const id = c.json().id;
    const got = (await call('GET', `/status-pages/${id}`)).json();
    assert.deepEqual(got.components, [
      { check: 'search', label: 'Search' },
      { check: 'checkout', label: 'Checkout' },
    ]);
    assert.equal(got.published, true);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/status/acme' })).statusCode,
      200,
      'published',
    );
    assert.equal(
      (
        await call('PUT', `/status-pages/${id}`, {
          slug: 'acme',
          title: 'Acme status',
          published: false,
          banner: 'Maintenance tonight',
          components: [{ check: 'checkout', label: 'Shop' }],
        })
      ).statusCode,
      200,
    );
    const upd = (await call('GET', `/status-pages/${id}`)).json();
    assert.deepEqual(
      [upd.title, upd.published, upd.banner, upd.components],
      ['Acme status', false, 'Maintenance tonight', [{ check: 'checkout', label: 'Shop' }]],
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/status/acme' })).statusCode,
      404,
      'unpublished, and the cache was cleared',
    );
    for (const [b, re, code] of [
      [{ slug: 'A', title: 'x' }, /URL name/, 400],
      [{ slug: 'acme', title: 'dup' }, /taken/, 409],
      [{ slug: 'other', title: 'x', components: [{ check: 'nope' }] }, /Unknown check "nope"/, 400],
      [
        { slug: 'other', title: 'x', components: [{ check: 'search' }, { check: 'search' }] },
        /twice/,
        400,
      ],
    ] as const) {
      const r = await call('POST', '/status-pages', b);
      assert.equal(r.statusCode, code);
      assert.match(r.json().error, re);
    }
    assert.equal((await call('DELETE', `/status-pages/${id}`)).statusCode, 204);
    assert.equal((await call('GET', `/status-pages/${id}`)).statusCode, 404);
  });

  it('maintenance windows by check slug, weekly, and delete; changes can be deleted', async () => {
    const m = await call('POST', '/maintenance', {
      name: 'Nightly deploy',
      minutes: 30,
      check: 'checkout',
      weekly: true,
    });
    assert.equal(m.statusCode, 201, m.body);
    const id = m.json().id;
    const got = (await call('GET', `/maintenance/${id}`)).json();
    assert.deepEqual([got.name, got.check, got.weekly], ['Nightly deploy', 'checkout', true]);
    assert.equal(
      (await call('POST', '/maintenance', { name: 'x', minutes: 30, check: 'nope' })).statusCode,
      400,
    );
    assert.equal((await call('DELETE', `/maintenance/${id}`)).statusCode, 204);
    assert.equal((await call('GET', `/maintenance/${id}`)).statusCode, 404);
    const ch = (await call('POST', '/changes', { title: 'deploy v1' })).json().id;
    assert.equal((await call('GET', `/changes/${ch}`)).json().title, 'deploy v1');
    assert.equal((await call('DELETE', `/changes/${ch}`)).statusCode, 204);
    assert.equal((await call('DELETE', `/changes/${ch}`)).statusCode, 404);
  });

  it('everything is invisible to another team', async () => {
    await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other','Other')`);
    const other = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='other'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1,'o',$2,'admin','t')`,
      [other, sha256('cs_oth')],
    );
    const O = { authorization: 'Bearer cs_oth' };
    const mine = (
      await call('POST', '/alerts/channels', {
        name: 'private',
        kind: 'slack',
        url: 'https://h.example.com/',
      })
    ).json().id;
    assert.deepEqual((await call('GET', '/alerts/channels', undefined, O)).json().channels, []);
    assert.equal((await call('GET', `/alerts/channels/${mine}`, undefined, O)).statusCode, 404);
    assert.equal((await call('DELETE', `/alerts/channels/${mine}`, undefined, O)).statusCode, 404);
    assert.equal(
      (
        await call(
          'POST',
          '/alerts/rules',
          { name: 'r', kind: 'duration_over_ms', threshold: 1, consecutive: 1, check: 'checkout' },
          O,
        )
      ).statusCode,
      400,
      "another team's check is unknown",
    );
  });
  it('keeps the scope, the note and the extra channels of a rule, and refuses a rule for a check and a tag at once', async () => {
    const make = await call('POST', '/alerts/rules', {
      name: 'Every production check',
      kind: 'consecutive_failures',
      consecutive: 2,
      channel: 'mail',
      extra_channels: ['pager'],
      tag: 'production',
      description: 'Page the on-call',
    });
    assert.equal(make.statusCode, 201, make.body);
    const id = make.json().id;
    const got = (await call('GET', `/alerts/rules/${id}`)).json();
    assert.equal(got.tag, 'production');
    assert.equal(got.description, 'Page the on-call');
    assert.deepEqual(got.extra_channels, ['pager']);
    const byType = await call('PUT', `/alerts/rules/${id}`, {
      name: 'Every http check',
      kind: 'duration_over_ms',
      threshold: 800,
      consecutive: 3,
      channel: 'mail',
      check_type: 'http',
    });
    assert.equal(byType.statusCode, 200, byType.body);
    const after = (await call('GET', `/alerts/rules/${id}`)).json();
    assert.deepEqual(
      [after.tag, after.check_type, after.extra_channels],
      [null, 'http', ['pager']],
      'channels not sent are left alone',
    );
    const both = await call('POST', '/alerts/rules', {
      name: 'x',
      kind: 'consecutive_failures',
      consecutive: 2,
      check: 'checkout',
      tag: 'production',
    });
    assert.equal(both.statusCode, 400);
    assert.match(both.body, /not both/);
    const none = await call('PUT', `/alerts/rules/${id}`, {
      name: 'Every http check',
      kind: 'duration_over_ms',
      threshold: 800,
      consecutive: 3,
      channel: 'mail',
      check_type: 'http',
      extra_channels: [],
    });
    assert.equal(none.statusCode, 200);
    assert.deepEqual((await call('GET', `/alerts/rules/${id}`)).json().extra_channels, []);
  });
});
