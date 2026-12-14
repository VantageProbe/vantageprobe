import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, enc, form, makeApp, AGENT_AUTH, type TestCtx } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { cleanReference, describeReference, SecretReferenceError } from '../src/externalsecrets';
import { loadSecretValues } from '../src/secrets';

describe('secrets kept in another system', () => {
  let ctx: TestCtx;
  let admin: Record<string, string>;
  before(async () => {
    ctx = await makeApp();
    const t = 'cs_test_ext_admin';
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'ext-admin', $1, 'admin', 'test') ON CONFLICT DO NOTHING`,
      [sha256(t)],
    );
    admin = { authorization: `Bearer ${t}` };
  });
  after(async () => {
    await ctx.close();
  });
  const put = (name: string, body: unknown) =>
    ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/org/secrets/${name}`,
      headers: admin,
      payload: body as object,
    });

  it('checks the shape of a reference for its provider', () => {
    assert.deepEqual(
      cleanReference('vault', { path: 'app/db', field: 'password', kv_version: '1' }),
      {
        path: 'app/db',
        field: 'password',
        kv_version: 1,
      },
    );
    assert.deepEqual(cleanReference('azure', { vault: 'v', name: 'n', extra: '' }), {
      vault: 'v',
      name: 'n',
    });
    for (const [p, r, why] of [
      ['vault', { path: '../sys' }, /\.\./],
      ['vault', { path: '/abs' }, /relative/],
      ['vault', {}, /needs "path"/],
      ['vault', { path: 'a', server: 'http://evil' }, /no reference field "server"/],
      ['aws', { secret_id: 'x', vault_url: 'http://169.254.169.254' }, /no reference field/],
      ['nope', {}, /Unknown provider/],
      ['gcp', { project: 'p' }, /needs "secret"/],
      ['vault', { path: 'a', kv_version: 3 }, /1 or 2/],
    ] as const)
      assert.throws(
        () => cleanReference(p, r),
        (e: Error) => e instanceof SecretReferenceError && why.test(e.message),
        `${p} ${JSON.stringify(r)}`,
      );
    assert.equal(describeReference('vault', { path: 'app/db', field: 'pw' }), 'secret/app/db #pw');
  });

  it('saves a reference through the API and the settings form, and lists it without a value', async () => {
    let r = await put('DB_PASSWORD', {
      provider: 'vault',
      reference: { path: 'app/db', field: 'password' },
    });
    assert.equal(r.statusCode, 200, r.body);
    r = await put('BAD_ONE', { provider: 'vault', reference: { path: '../x' } });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /\.\./);
    r = await put('BAD_TWO', { provider: 'ftp', reference: {} });
    assert.equal(r.statusCode, 400);
    const row = (
      await ctx.db.query(
        `SELECT ciphertext, provider, reference FROM secrets WHERE name = 'DB_PASSWORD'`,
      )
    ).rows[0];
    assert.equal(row.ciphertext, null);
    assert.equal(row.provider, 'vault');
    assert.deepEqual(row.reference, { path: 'app/db', field: 'password' });
    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/org/secrets',
      headers: admin,
    });
    const mine = list.json().secrets.find((s: any) => s.name === 'DB_PASSWORD');
    assert.equal(mine.provider, 'vault');
    assert.deepEqual(mine.reference, { path: 'app/db', field: 'password' });
    const f = await ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets/external',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'aws_key',
        provider: 'aws',
        ref_secret_id: 'prod/key',
        ref_region: 'eu-west-1',
        ref_json_key: '',
      }),
    });
    assert.equal(f.statusCode, 302);
    assert.match(String(f.headers.location), /ok=/);
    assert.deepEqual(
      (await ctx.db.query(`SELECT reference FROM secrets WHERE name = 'AWS_KEY'`)).rows[0]
        .reference,
      {
        secret_id: 'prod/key',
        region: 'eu-west-1',
      },
    );
    const page = await ctx.app.inject({ method: 'GET', url: '/secrets', headers: ADMIN });
    assert.match(page.body, /AWS_KEY/);
    assert.match(page.body, /HashiCorp Vault/);
    assert.match(page.body, /fetched by the agent/);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/settings/secrets/external',
          headers: { ...VIEWER, ...form },
          payload: enc({ name: 'X', provider: 'env', ref_variable: 'X' }),
        })
      ).statusCode,
      403,
    );
    const audit = (
      await ctx.db.query(
        `SELECT target, detail FROM audit_log WHERE action = 'secret.save' AND target = 'AWS_KEY'`,
      )
    ).rows[0];
    assert.match(audit.detail, /aws/);
  });

  it('hands the agent the reference and keeps the placeholder, instead of a value', async () => {
    const mk = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: admin,
      payload: {
        name: 'uses external',
        type: 'http',
        target: 'https://x.test/{{secret.DB_PASSWORD}}',
        interval_seconds: 30,
        config: { body_contains: 'k={{secret.AWS_KEY}}' },
      },
    });
    assert.equal(mk.statusCode, 201, mk.body);
    await scheduleTick(ctx.db);
    let job: any;
    for (let i = 0; i < 10 && !job; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      if (r.json().check.slug === 'uses-external') job = r.json();
    }
    assert.ok(job, 'job leased');
    assert.equal(job.check.target, 'https://x.test/{{secret.DB_PASSWORD}}');
    assert.equal(job.check.config.body_contains, 'k={{secret.AWS_KEY}}');
    assert.ok(!job.check.missing_secrets);
    assert.deepEqual(job.check.external_secrets, {
      DB_PASSWORD: { provider: 'vault', reference: { path: 'app/db', field: 'password' } },
      AWS_KEY: { provider: 'aws', reference: { secret_id: 'prod/key', region: 'eu-west-1' } },
    });
    assert.ok(!job.check.env);
  });

  it('is never readable by the control plane, and replacing it with a value (or back) is clean', async () => {
    const { values, missing, external } = await loadSecretValues(
      ctx.db,
      ctx.cfg,
      (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id,
      ['DB_PASSWORD'],
    );
    assert.equal(values.size, 0);
    assert.deepEqual(missing, ['DB_PASSWORD']);
    assert.ok(external.has('DB_PASSWORD'));
    const r = await put('DB_PASSWORD', { value: 'now-stored-here' });
    assert.equal(r.statusCode, 200, r.body);
    let row = (
      await ctx.db.query(
        `SELECT ciphertext, provider, reference FROM secrets WHERE name = 'DB_PASSWORD'`,
      )
    ).rows[0];
    assert.ok(row.ciphertext && row.provider === null && row.reference === null);
    assert.equal(
      (await put('DB_PASSWORD', { provider: 'env', reference: { variable: 'DB_PASSWORD' } }))
        .statusCode,
      200,
    );
    row = (
      await ctx.db.query(`SELECT ciphertext, provider FROM secrets WHERE name = 'DB_PASSWORD'`)
    ).rows[0];
    assert.equal(row.ciphertext, null);
    assert.equal(row.provider, 'env');
    // the database refuses a row that is neither
    await assert.rejects(
      ctx.db.query(
        `UPDATE secrets SET provider = NULL, reference = NULL WHERE name = 'DB_PASSWORD'`,
      ),
    );
  });
});
