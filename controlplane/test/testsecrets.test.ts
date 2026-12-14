import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { secretNamesIn, secretsInTest, stepsFileOf } from '../src/testsecrets';
import { resolveJob } from '../src/variables';
import { getRepo, orgTestsDir } from '../src/testrepo';

describe('what a test says about secrets', () => {
  it('finds a secret named in a step and one read in code, in any letter case', () => {
    assert.deepEqual(
      [
        ...secretNamesIn(
          '{"value":"{{secret.qa_password}}"} {{ secret.API_KEY }} process.env.VANTAGEPROBE_SECRET_Token',
        ),
      ].sort(),
      ['API_KEY', 'QA_PASSWORD', 'TOKEN'],
    );
    assert.deepEqual([...secretNamesIn('{{var.baseUrl}} {{capture.ORDER}} plain text')], []);
  });

  it('pairs a generated test with the steps it was made from', () => {
    assert.equal(stepsFileOf('login.spec.ts'), 'login.steps.json');
    assert.equal(stepsFileOf('checkout.spec.js'), 'checkout.steps.json');
    assert.equal(stepsFileOf('hand-written.ts'), null);
  });

  it('reads both files of a test', async () => {
    const files: Record<string, string> = {
      'a.spec.ts': 'process.env.VANTAGEPROBE_SECRET_DB_PASS',
      'a.steps.json': '[{"value":"{{secret.PW}}"}]',
    };
    assert.deepEqual(
      [...(await secretsInTest(async (p) => files[p] ?? null, 'a.spec.ts'))].sort(),
      ['DB_PASS', 'PW'],
    );
    assert.deepEqual([...(await secretsInTest(async () => null, 'a.spec.ts'))], []);
  });
});

describe('a secret named in a deployed test reaches its run', () => {
  let ctx: TestCtx;
  let org: string;
  const put = (name: string, value: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/settings/secrets',
      headers: { ...ADMIN, ...form },
      payload: enc({ name, value }),
    });
  const lease = async (spec: string) =>
    resolveJob(ctx.db, ctx.cfg, org, {
      type: 'browser',
      target: 'https://x.test',
      config: { spec },
      environment_id: null,
    });

  before(async () => {
    ctx = await makeApp({ secretsKey: 'a'.repeat(64) });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    await addCheckVia(ctx, { name: 'Anchor', slug: 'anchor' });
  });
  after(async () => {
    await ctx.close();
  });

  it('delivers it with nothing listed on the check, once the test is deployed', async () => {
    assert.equal((await put('QA_PASSWORD', 'hunter2hunter2')).statusCode, 302);
    const repo = await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'));
    await repo.write(
      'login.steps.json',
      '[{"action":"fill","value":"{{secret.QA_PASSWORD}}","targets":["label=Password"]}]',
    );
    await repo.write('login.spec.ts', '// generated');
    // a draft is not what agents run: nothing is delivered until it is deployed
    assert.equal((await lease('login.spec.ts')).env.VANTAGEPROBE_SECRET_QA_PASSWORD, undefined);
    await repo.deploy('Add login', 'admin', '');
    const s = await lease('login.spec.ts');
    assert.equal(s.env.VANTAGEPROBE_SECRET_QA_PASSWORD, 'hunter2hunter2');
    assert.deepEqual(s.missing, []);
  });

  it('reports a name that is not defined yet, and still honours a list on the check', async () => {
    const repo = await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'));
    await repo.write('other.steps.json', '[{"value":"{{secret.NOT_THERE}}"}]');
    await repo.write('other.spec.ts', '// generated');
    await repo.deploy('Add other', 'admin', '');
    assert.deepEqual((await lease('other.spec.ts')).missing, ['NOT_THERE']);
    await put('EXTRA_KEY', 'extra-value-1234');
    const s = await resolveJob(ctx.db, ctx.cfg, org, {
      type: 'browser',
      target: 'https://x.test',
      config: { spec: 'other.spec.ts', secrets: 'EXTRA_KEY' },
      environment_id: null,
    });
    assert.equal(s.env.VANTAGEPROBE_SECRET_EXTRA_KEY, 'extra-value-1234');
  });

  it('does nothing for other check types, and for a test that names no secret', async () => {
    const repo = await getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'));
    await repo.write('plain.steps.json', '[{"action":"goto","value":"/"}]');
    await repo.write('plain.spec.ts', '// generated');
    await repo.deploy('Add plain', 'admin', '');
    const s = await lease('plain.spec.ts');
    assert.deepEqual(
      Object.keys(s.env).filter((k) => k.startsWith('VANTAGEPROBE_SECRET_')),
      [],
    );
    const http = await resolveJob(ctx.db, ctx.cfg, org, {
      type: 'http',
      target: 'https://x.test',
      config: { spec: 'login.spec.ts' },
      environment_id: null,
    });
    assert.equal(
      http.env.VANTAGEPROBE_SECRET_QA_PASSWORD,
      undefined,
      'only browser checks run a test',
    );
  });

  it('shows the secrets a test uses on the check form, defined or not', async () => {
    const q = (spec: string) =>
      ctx.app.inject({
        method: 'GET',
        url: `/checks/spec-settings?spec=${spec}&timeout=60`,
        headers: ADMIN,
      });
    const ok = (await q('login.spec.ts')).body;
    assert.match(ok, /Secrets this test uses/);
    assert.match(ok, /chip ok[^>]*>QA_PASSWORD/);
    const bad = (await q('other.spec.ts')).body;
    assert.match(bad, /NOT_THERE · not defined yet/);
    assert.doesNotMatch((await q('plain.spec.ts')).body, /Secrets this test uses/);
  });

  it('the editor says which secrets a test names and whether they exist', async () => {
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/tests/builder?name=login', headers: ADMIN })
    ).body;
    assert.match(page, /id="secpanel"/);
    const info = /<script type="application\/json" id="secinfo">([^<]*)</.exec(page)?.[1] ?? '{}';
    const j = JSON.parse(info);
    assert.ok(j.names.includes('QA_PASSWORD'));
    assert.equal(j.canAdd, true);
    assert.doesNotMatch(page, /list secret names in the check/);
  });
});
