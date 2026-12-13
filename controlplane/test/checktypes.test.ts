import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { parseAssertions } from '../src/ui';
import { assertHas } from './dom';

describe('new check types, assertions, groups, retries', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  const base = { interval_seconds: '60', timeout_seconds: '30', enabled: 'on', all_agents: 'on' };

  it('parses assertion lines and explains bad ones', () => {
    assert.deepEqual(
      parseAssertions(
        'status = 200\ntime < 800\nheader content-type contains json\njson $.db.ok exists\nbody not_contains error',
      ),
      [
        { kind: 'status', op: '=', value: '200' },
        { kind: 'time', op: '<', value: '800' },
        { kind: 'header', name: 'content-type', op: 'contains', value: 'json' },
        { kind: 'json', name: '$.db.ok', op: 'exists', value: '' },
        { kind: 'body', op: 'not_contains', value: 'error' },
      ],
    );
    assert.throws(() => parseAssertions('status is fine'), /Cannot read assertion/);
    assert.throws(() => parseAssertions('json $.x ='), /Cannot read assertion/);
  });

  it('creates http check with assertions, retries and a group, and re-shows them for editing', async () => {
    const r = await post('/checks', {
      ...base,
      name: 'API',
      type: 'http',
      target: 'https://api.test/health',
      group_name: 'ERP',
      cfg_assertions: 'status = 200\njson $.status = healthy',
      cfg_retries: '2',
      cfg_retry_delay_seconds: '3',
      cfg_degraded_ms: '800',
    });
    assert.equal(r.statusCode, 302);
    const c = (await ctx.db.query(`SELECT * FROM checks WHERE slug = 'api'`)).rows[0];
    assert.equal(c.group_name, 'ERP');
    assert.equal(c.config.retries, 2);
    assert.equal(c.config.degraded_ms, 800);
    assert.equal(c.config.assertions.length, 2);
    const edit = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${c.id}/edit`,
      headers: ADMIN,
    });
    assert.match(edit.body, /json \$\.status = healthy/);
    assertHas(edit.body, 'option[value="ERP"]');
  });

  it('rejects bad assertions, retries and BGP/SSL targets with a clear message', async () => {
    const bad = async (extra: Record<string, string>, re: RegExp) => {
      const r = await post('/checks', { ...base, name: 'X' + Math.random(), ...extra });
      assert.equal(r.statusCode, 400);
      assert.match(r.body, re);
    };
    await bad(
      { type: 'http', target: 'https://a.test', cfg_assertions: 'nonsense' },
      /Cannot read assertion/,
    );
    await bad(
      { type: 'http', target: 'https://a.test', cfg_retries: '9' },
      /Retries must be 0 to 5/,
    );
    await bad({ type: 'bgp', target: 'not a prefix' }, /BGP target/);
    await bad(
      { type: 'bgp', target: '203.0.113.0/24', cfg_expected_asn: 'google' },
      /Expected origin/,
    );
    await bad({ type: 'ssl', target: 'https://x.test/path' }, /SSL target/);
  });

  it('creates ssl and bgp checks and shows what the last run found', async () => {
    assert.equal(
      (
        await post('/checks', {
          ...base,
          name: 'Cert',
          type: 'ssl',
          target: 'shop.example.com',
          cfg_warn_days: '21',
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (
        await post('/checks', {
          ...base,
          name: 'Prefix',
          type: 'bgp',
          target: '203.0.113.0/24',
          cfg_expected_asn: 'AS64500',
          cfg_min_visibility: '80',
        })
      ).statusCode,
      302,
    );
    await runCheck(ctx, 'cert', {
      status: 'passed',
      data: {
        subject: 'shop.example.com',
        issuer: 'DigiCert',
        not_after: '2027-03-01T00:00:00Z',
        days_left: 98,
        san: ['shop.example.com'],
        tls_version: 'TLS 1.3',
        chain_length: 3,
      },
    });
    await runCheck(ctx, 'prefix', {
      status: 'failed',
      error: 'origin changed: announced by AS64999, expected AS64500',
      data: {
        prefix: '203.0.113.0/24',
        announced: true,
        origins: [{ asn: 64999, holder: 'EVIL' }],
        visibility_pct: 91,
      },
    });
    const cert = (await ctx.db.query(`SELECT id FROM checks WHERE slug='cert'`)).rows[0].id;
    const pf = (await ctx.db.query(`SELECT id FROM checks WHERE slug='prefix'`)).rows[0].id;
    const a = (await ctx.app.inject({ method: 'GET', url: `/checks/${cert}`, headers: ADMIN }))
      .body;
    assert.match(a, /DigiCert/);
    assert.match(a, /in 98 days/);
    const b = (await ctx.app.inject({ method: 'GET', url: `/checks/${pf}`, headers: ADMIN })).body;
    assert.match(b, /AS64999 EVIL/);
    assert.match(b, /91%/);
    assert.match(b, /origin changed/);
  });

  it('stores how many tries failed before the result', async () => {
    const uid = await runCheck(ctx, 'api', { status: 'passed', retries: 2 });
    assert.equal(
      (await ctx.db.query('SELECT retry FROM runs WHERE uid = $1', [uid])).rows[0].retry,
      2,
    );
    const uid2 = await runCheck(ctx, 'api', { status: 'passed', retries: 99 });
    assert.equal(
      (await ctx.db.query('SELECT retry FROM runs WHERE uid = $1', [uid2])).rows[0].retry,
      5,
    );
  });

  it('pauses, resumes and runs a whole group', async () => {
    await post('/groups/action', { group: 'ERP', do: 'pause' });
    assert.equal(
      (await ctx.db.query(`SELECT enabled FROM checks WHERE slug='api'`)).rows[0].enabled,
      false,
    );
    await post('/groups/action', { group: 'ERP', do: 'resume' });
    assert.equal(
      (await ctx.db.query(`SELECT enabled FROM checks WHERE slug='api'`)).rows[0].enabled,
      true,
    );
    const before = (await ctx.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n;
    await post('/groups/action', { group: 'ERP', do: 'run' });
    assert.ok((await ctx.db.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n >= before);
    const list = (await ctx.app.inject({ method: 'GET', url: '/checks?group=ERP', headers: ADMIN }))
      .body;
    assert.match(list, /Run group/);
    assert.match(list, /API/);
    assert.doesNotMatch(list, />Cert</);
  });
});
