import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  enc,
  form,
  makeApp,
  addCheckVia,
  AGENT_AUTH,
  type TestCtx,
} from './helpers';
import { scheduleTick } from '../src/scheduler';
import { sha256 } from '../src/auth';
import { decryptSecret, encryptSecret, scrubValues, secretRefs } from '../src/secrets';
import { assertHas } from './dom';

const KEY = Buffer.from('ab'.repeat(32), 'hex');

describe('secret manager', () => {
  let ctx: TestCtx;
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
  const tokenFor = async (org: string, role: string) => {
    const t = `cs_test_${org}_${role}`;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = $1), $2, $3, $4, 'test') ON CONFLICT DO NOTHING`,
      [org, `t-${role}`, sha256(t), role],
    );
    return { authorization: `Bearer ${t}` };
  };
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('encrypts, binds the ciphertext to its name, and finds references', () => {
    const c = encryptSecret(KEY, 'TOKEN', 'hunter2-value');
    assert.ok(!c.includes('hunter2'));
    assert.equal(decryptSecret(KEY, 'TOKEN', c), 'hunter2-value');
    assert.throws(() => decryptSecret(KEY, 'OTHER', c));
    assert.throws(() => decryptSecret(Buffer.alloc(32, 1), 'TOKEN', c));
    const refs = secretRefs('https://x/{{ secret.a_b }}', {
      steps: [{ headers: { h: 'Bearer {{secret.TOKEN}}' } }],
      secrets: 'DB_PASS, other',
    });
    assert.deepEqual([...refs].sort(), ['A_B', 'DB_PASS', 'OTHER', 'TOKEN']);
    assert.equal(
      JSON.stringify(scrubValues({ e: 'bad hunter2-value "q" end', n: [1] }, ['hunter2-value'])),
      '{"e":"bad *** \\"q\\" end","n":[1]}',
    );
  });

  it('saves from Settings, never shows the value, and stores it encrypted', async () => {
    const r = await post('/settings/secrets', { name: 'api_token', value: 'sup3r-secret-value' });
    assert.equal(r.statusCode, 302);
    assert.match(String(r.headers.location), /ok=Secret%20API_TOKEN%20saved/);
    const page = await ctx.app.inject({ method: 'GET', url: '/secrets', headers: ADMIN });
    assert.match(page.body, /API_TOKEN/);
    assert.ok(!page.body.includes('sup3r-secret-value'));
    const row = (await ctx.db.query(`SELECT ciphertext FROM secrets WHERE name = 'API_TOKEN'`))
      .rows[0];
    assert.ok(!row.ciphertext.includes('sup3r'));
    assert.match(
      (await post('/settings/secrets', { name: '1bad name', value: 'x' })).headers
        .location as string,
      /err=/,
    );
    assert.equal(
      (await post('/settings/secrets', { name: 'NOPE', value: 'x' }, VIEWER)).statusCode,
      403,
    );
    const audit = (
      await ctx.db.query(`SELECT target, detail FROM audit_log WHERE action = 'secret.save'`)
    ).rows[0];
    assert.equal(audit.target, 'API_TOKEN');
    assert.ok(!JSON.stringify(audit).includes('sup3r'));
  });

  it('refuses checks that use a secret that does not exist, accepts ones that do', async () => {
    const admin = await tokenFor('main', 'admin');
    const make = (name: string, url: string, extra: Record<string, unknown> = {}) =>
      ctx.app.inject({
        method: 'POST',
        url: '/api/v1/org/checks',
        headers: admin,
        payload: {
          name,
          type: 'api',
          target: 'api',
          interval_seconds: 30,
          config: {
            steps: JSON.stringify([
              {
                name: 's',
                method: 'GET',
                url,
                headers: { authorization: 'Bearer {{secret.API_TOKEN}}' },
              },
            ]),
            ...extra,
          },
        },
      });
    const bad = await make('uses missing', 'https://x.test/{{secret.NO_SUCH}}');
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /Unknown secret: NO_SUCH/);
    assert.equal((await make('uses token', 'https://x.test/a')).statusCode, 201);
  });

  it('fills the value in only when an agent leases the job, and scrubs it from the result', async () => {
    await scheduleTick(ctx.db);
    const jobs: any[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      jobs.push(r.json());
    }
    const job = jobs.find((j) => j.check.slug === 'uses-token');
    assert.ok(job, 'job leased');
    assert.equal(job.check.config.steps[0].headers.authorization, 'Bearer sup3r-secret-value');
    assert.ok(!job.check.missing_secrets);
    // the stored check still holds the placeholder
    assert.match(
      (await ctx.db.query(`SELECT config::text AS c FROM checks WHERE slug = 'uses-token'`)).rows[0]
        .c,
      /\{\{secret\.API_TOKEN\}\}/,
    );
    const post = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'failed',
        started_at: new Date().toISOString(),
        duration_ms: 5,
        error: 'step s: 401 for Bearer sup3r-secret-value',
        data: { api_steps: [{ name: 's', request_url: 'https://x.test/?k=sup3r-secret-value' }] },
      },
    });
    assert.equal(post.statusCode, 200);
    const run = (
      await ctx.db.query(`SELECT error, extra::text AS extra FROM runs WHERE job_id = $1`, [
        job.job_id,
      ])
    ).rows[0];
    assert.equal(run.error, 'step s: 401 for Bearer ***');
    assert.ok(!JSON.stringify(run).includes('sup3r-secret-value'));
  });

  it('reports a deleted secret to the agent instead of running with an empty value', async () => {
    const admin = await tokenFor('main', 'admin');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'DELETE',
          url: '/api/v1/org/secrets/API_TOKEN',
          headers: admin,
        })
      ).statusCode,
      200,
    );
    await ctx.db.query(
      `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
    );
    await scheduleTick(ctx.db);
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: AGENT_AUTH,
    });
    assert.deepEqual(r.json().check.missing_secrets, ['API_TOKEN']);
  });

  it('lists names through the API, keeps teams apart, and keeps viewers read-only', async () => {
    const main = await tokenFor('main', 'admin'),
      viewer = await tokenFor('main', 'viewer');
    const put = await ctx.app.inject({
      method: 'PUT',
      url: '/api/v1/org/secrets/DB_PASS',
      headers: main,
      payload: { value: 'pw-1234' },
    });
    assert.equal(put.statusCode, 200);
    const list = (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/org/secrets', headers: viewer })
    ).json();
    assert.deepEqual(
      list.secrets.map((s: any) => s.name),
      ['DB_PASS'],
    );
    assert.ok(!JSON.stringify(list).includes('pw-1234'));
    assert.equal(
      (
        await ctx.app.inject({
          method: 'PUT',
          url: '/api/v1/org/secrets/X',
          headers: viewer,
          payload: { value: 'v' },
        })
      ).statusCode,
      403,
    );
    await post('/settings/orgs', { name: 'Other Team' });
    const other = await tokenFor('other-team', 'admin');
    assert.deepEqual(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/secrets', headers: other })).json()
        .secrets,
      [],
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'DELETE',
          url: '/api/v1/org/secrets/DB_PASS',
          headers: other,
        })
      ).statusCode,
      404,
    );
    // the other team cannot make a check that uses main's secret
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: other,
      payload: {
        name: 'steal',
        type: 'http',
        target: 'https://x.test/{{secret.DB_PASS}}',
        interval_seconds: 30,
      },
    });
    assert.equal(r.statusCode, 400);
  });

  it('is off without SECRETS_KEY', async () => {
    const c2 = await makeApp({ secretsKey: '' });
    try {
      const r = await c2.app.inject({
        method: 'POST',
        url: '/settings/secrets',
        headers: { ...ADMIN, ...form },
        payload: enc({ name: 'A', value: 'b' }),
      });
      assert.match(String(r.headers.location), /SECRETS_KEY/);
    } finally {
      await c2.close();
    }
  });
});

describe('secrets on browser checks', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'LOGIN_PW', value: 'pw-value-123' }),
    });
  });
  after(async () => {
    await ctx.close();
  });
  const create = async (config: Record<string, unknown>, name = 'b1') => {
    const t = `cs_b_${name}`;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), $1, $2, 'admin', 't') ON CONFLICT DO NOTHING`,
      [t, sha256(t)],
    );
    return ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: { authorization: `Bearer ${t}` },
      payload: { name, type: 'browser', target: 'https://x.test', interval_seconds: 60, config },
    });
  };
  it('keeps the secrets option, normalised, and hands the values to the agent as environment variables', async () => {
    const r = await create({ spec: 'a.spec.ts', secrets: ['login_pw', 'LOGIN_PW'] });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(
      (await ctx.db.query(`SELECT config->>'secrets' AS s FROM checks WHERE name = 'b1'`)).rows[0]
        .s,
      'LOGIN_PW',
    );
    await ctx.db.query(`UPDATE checks SET all_agents = true`);
    await ctx.db.query(`UPDATE agents SET browser = true`); // browser checks only go to agents that can run them
    await scheduleTick(ctx.db);
    const job = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    assert.deepEqual(job.check.env, {
      VANTAGEPROBE_ENV: 'default',
      VANTAGEPROBE_SECRET_LOGIN_PW: 'pw-value-123',
    });
    assert.ok(!job.check.missing_secrets);
  });
  it('refuses bad or unknown secret names', async () => {
    assert.match(
      (await create({ spec: 'a.spec.ts', secrets: 'bad-name!' }, 'b2')).json().error,
      /not a valid secret name/,
    );
    assert.match(
      (await create({ spec: 'a.spec.ts', secrets: 'NOT_DEFINED' }, 'b3')).json().error,
      /Unknown secret: NOT_DEFINED/,
    );
  });
  it('can be set in the check form too', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Form browser',
        type: 'browser',
        target: 'https://x.test',
        interval_seconds: '60',
        cfg_spec: 'f.spec.ts',
        cfg_secrets: 'login_pw',
        all_agents: 'on',
      }),
    });
    assert.equal(r.statusCode, 302);
    assert.equal(
      (await ctx.db.query(`SELECT config->>'secrets' AS s FROM checks WHERE name = 'Form browser'`))
        .rows[0].s,
      'LOGIN_PW',
    );
    const edit = await ctx.app.inject({
      method: 'GET',
      url: String(r.headers.location) + '/edit',
      headers: ADMIN,
    });
    assertHas(edit.body, '[name="cfg_secrets"][value="LOGIN_PW"]');
  });
});

describe('secret key rotation', () => {
  it('reads secrets saved under an old key, and re-encrypts them under the new one', async () => {
    const {
      rotateSecrets,
      loadSecretValues,
      encryptSecret: enc2,
      decryptSecret: dec2,
    } = await import('../src/secrets');
    const ctx = await makeApp();
    try {
      const oldKey = 'cd'.repeat(32),
        org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
      await ctx.db.query(
        `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1,'OLD_ONE',$2,'t','t'), ($1,'LOST',$3,'t','t')`,
        [
          org,
          enc2(Buffer.from(oldKey, 'hex'), 'OLD_ONE', 'old-value'),
          enc2(Buffer.alloc(32, 9), 'LOST', 'x'),
        ],
      );
      const none = await loadSecretValues(ctx.db, ctx.cfg, org, ['OLD_ONE']);
      assert.deepEqual(none.missing, ['OLD_ONE'], 'without the old key it cannot be read');
      const cfg = { ...ctx.cfg, secretsKeyPrevious: oldKey };
      assert.equal(
        (await loadSecretValues(ctx.db, cfg, org, ['OLD_ONE'])).values.get('OLD_ONE'),
        'old-value',
        'readable straight away with the old key listed',
      );
      assert.deepEqual(await rotateSecrets(ctx.db, cfg), { rotated: 1, unreadable: 1 });
      const ct = (await ctx.db.query(`SELECT ciphertext FROM secrets WHERE name = 'OLD_ONE'`))
        .rows[0].ciphertext;
      assert.equal(
        dec2(Buffer.from(ctx.cfg.secretsKey, 'hex'), `${org}:OLD_ONE`, ct),
        'old-value',
        'bound to the team and the name',
      );
      assert.deepEqual(
        await rotateSecrets(ctx.db, cfg),
        { rotated: 0, unreadable: 1 },
        'idempotent',
      );
      assert.equal(
        (await loadSecretValues(ctx.db, ctx.cfg, org, ['OLD_ONE'])).values.get('OLD_ONE'),
        'old-value',
        'the old key is no longer needed',
      );
    } finally {
      await ctx.close();
    }
  });
});

describe('what a secret is bound to', () => {
  it('does not read a ciphertext copied from another team, and re-binds old ones at start-up', async () => {
    const { rotateSecrets, loadSecretValues, putSecret, secretAad } = await import(
      '../src/secrets'
    );
    const ctx = await makeApp();
    try {
      const key = Buffer.from(ctx.cfg.secretsKey, 'hex');
      const main = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
      const other = (
        await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other','Other') RETURNING id`)
      ).rows[0].id;
      await putSecret(ctx.db, ctx.cfg, main, 'SHARED_NAME', 'main-value', 't');
      const ct = (await ctx.db.query(`SELECT ciphertext FROM secrets WHERE org_id = $1`, [main]))
        .rows[0].ciphertext;
      // someone with write access to the database copies it under the other team
      await ctx.db.query(
        `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1,'SHARED_NAME',$2,'t','t')`,
        [other, ct],
      );
      const got = await loadSecretValues(ctx.db, ctx.cfg, other, ['SHARED_NAME']);
      assert.deepEqual(got.missing, ['SHARED_NAME'], "the copy does not read as the other team's");
      assert.equal(
        (await loadSecretValues(ctx.db, ctx.cfg, main, ['SHARED_NAME'])).values.get('SHARED_NAME'),
        'main-value',
      );
      // a secret saved before the team was part of the binding is read, then re-bound
      await ctx.db.query(`UPDATE secrets SET ciphertext = $2 WHERE org_id = $1`, [
        main,
        encryptSecret(key, 'SHARED_NAME', 'legacy-value'),
      ]);
      assert.equal(
        (await loadSecretValues(ctx.db, ctx.cfg, main, ['SHARED_NAME'])).values.get('SHARED_NAME'),
        'legacy-value',
      );
      assert.equal((await rotateSecrets(ctx.db, ctx.cfg)).rotated, 1);
      const after = (await ctx.db.query(`SELECT ciphertext FROM secrets WHERE org_id = $1`, [main]))
        .rows[0].ciphertext;
      assert.equal(decryptSecret(key, secretAad(main, 'SHARED_NAME'), after), 'legacy-value');
    } finally {
      await ctx.close();
    }
  });
});

describe('refusing the old binding', () => {
  it('reads nothing saved before the team was part of the binding once SECRETS_LEGACY_READ is off, and start-up re-binds it', async () => {
    const { rotateSecrets, loadSecretValues, putSecret } = await import('../src/secrets');
    const ctx = await makeApp();
    try {
      const key = Buffer.from(ctx.cfg.secretsKey, 'hex');
      const main = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
      await putSecret(ctx.db, ctx.cfg, main, 'OLD_ONE', 'x', 't');
      await ctx.db.query(
        `UPDATE secrets SET ciphertext = $2 WHERE org_id = $1 AND name = 'OLD_ONE'`,
        [main, encryptSecret(key, 'OLD_ONE', 'legacy-value')],
      );
      const strict = { ...ctx.cfg, secretsLegacyRead: false };
      assert.deepEqual((await loadSecretValues(ctx.db, strict, main, ['OLD_ONE'])).missing, [
        'OLD_ONE',
      ]);
      // the start-up pass is what moves it to the new form, whether or not SECRETS_KEY_PREVIOUS is set
      assert.equal(ctx.cfg.secretsKeyPrevious, '');
      assert.equal((await rotateSecrets(ctx.db, strict)).rotated, 1);
      assert.equal(
        (await loadSecretValues(ctx.db, strict, main, ['OLD_ONE'])).values.get('OLD_ONE'),
        'legacy-value',
      );
    } finally {
      await ctx.close();
    }
  });
});

describe('how many checks use a secret', () => {
  it('counts exact names: not a longer name that starts the same, and _ is not a wildcard', async () => {
    const { putSecret, listSecrets } = await import('../src/secrets');
    const ctx = await makeApp();
    try {
      const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
      for (const n of ['API', 'API_KEY', 'A_I', 'ABI'])
        await putSecret(ctx.db, ctx.cfg, org, n, 'v', 't');
      await addCheckVia(ctx, { name: 'one', target: 'https://x.test/{{secret.API_KEY}}' });
      await addCheckVia(ctx, { name: 'two', target: 'https://x.test/{{secret.API}}/y' });
      const used = Object.fromEntries(
        (await listSecrets(ctx.db, org)).map((r) => [r.name, r.used_by]),
      );
      assert.deepEqual(used, { A_I: 0, ABI: 0, API: 1, API_KEY: 1 });
    } finally {
      await ctx.close();
    }
  });
});
