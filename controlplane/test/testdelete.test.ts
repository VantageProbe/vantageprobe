import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { filesOfTest, getRepo, orgTestsDir } from '../src/testrepo';
import { assertHas } from './dom';

describe('deleting a test', () => {
  let ctx: TestCtx;
  const post = (url: string, payload: Record<string, string>, headers = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const repo = () => getRepo(orgTestsDir(ctx.cfg.testsDir, 'main'));
  const names = async () => (await (await repo()).files()).map((f) => f.path);
  const steps = JSON.stringify([{ action: 'goto', value: '/' }]);

  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('knows which files make up a test', () => {
    const all = ['a.spec.ts', 'a.steps.json', 'b.spec.ts', 'vantageprobe-steps.ts'];
    assert.deepEqual(filesOfTest('a.spec.ts', all), ['a.spec.ts', 'a.steps.json']);
    assert.deepEqual(filesOfTest('a.steps.json', all), ['a.steps.json', 'a.spec.ts']);
    assert.deepEqual(
      filesOfTest('b.spec.ts', all),
      ['b.spec.ts'],
      'a hand-written test stands alone',
    );
    assert.deepEqual(filesOfTest('helpers/page.ts', all), ['helpers/page.ts']);
  });

  it('builds the tests tarball once per commit and again after a deploy', async () => {
    const r = await repo();
    const one = await r.archive();
    const two = await r.archive();
    assert.equal(two, one, 'the same commit is answered from what was built, not built again');
    const [a, b] = await Promise.all([r.archive(), r.archive()]);
    assert.equal(a, one);
    assert.equal(b, one);
    await post('/tests/builder', { name: 'Archive cache', steps });
    await r.deploy('Add a test', 'tester');
    const three = await r.archive();
    assert.notEqual(three, one, 'a new commit gets a new tarball');
    assert.ok(three.length > 20, 'and it is a real archive');
  });

  it('offers Delete on a test, and on the no-code editor', async () => {
    await post('/tests/builder', { name: 'Checkout', steps });
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/tests?file=checkout.spec.ts', headers: ADMIN })
    ).body;
    assertHas(page, 'button[formaction="/tests/delete"]', 'Delete');
    assert.match(
      page,
      /data-confirm-title="Delete checkout\?"[^>]*data-confirm="checkout\.spec\.ts and checkout\.steps\.json are removed/,
      'it says what goes',
    );
    const builder = (
      await ctx.app.inject({ method: 'GET', url: '/tests/builder?name=checkout', headers: ADMIN })
    ).body;
    assertHas(builder, 'form[action="/tests/delete"] button', 'Delete this test');
    const runtime = (
      await ctx.app.inject({
        method: 'GET',
        url: '/tests?file=vantageprobe-steps.ts',
        headers: ADMIN,
      })
    ).body;
    assert.doesNotMatch(
      runtime,
      /formaction="\/tests\/delete"/,
      'the runtime files cannot be deleted',
    );
  });

  it('removes a no-code test and its steps file together, as a draft that Discard brings back', async () => {
    const r = await post('/tests/delete', { path: 'checkout.steps.json' });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Deleted checkout\.steps\.json and checkout\.spec\.ts/);
    const left = await names();
    assert.ok(!left.includes('checkout.spec.ts') && !left.includes('checkout.steps.json'));
    const dirty = await (await repo()).dirty();
    assert.equal(
      dirty['checkout.spec.ts'],
      undefined,
      'never deployed, so there is nothing to show',
    );
    // deployed, then deleted: the deletion is a draft until it is deployed
    await post('/tests/builder', { name: 'Checkout', steps });
    const dep = await (await repo()).deploy('add checkout', 'admin');
    assert.equal(dep.changed, true, 'the test was committed');
    assert.deepEqual(await (await repo()).dirty(), {}, 'and nothing is left over');
    await post('/tests/delete', { path: 'checkout.spec.ts' });
    assert.deepEqual(
      (await names()).filter((n) => n.startsWith('checkout')),
      [],
    );
    assert.equal((await (await repo()).dirty())['checkout.spec.ts'], 'deleted');
    await post('/tests/discard', {});
    assert.ok((await names()).includes('checkout.spec.ts'), 'Discard brings it back');
    await post('/tests/delete', { path: 'checkout.spec.ts' });
    await (await repo()).deploy('remove checkout', 'admin');
    assert.deepEqual(
      (await names()).filter((n) => n.startsWith('checkout')),
      [],
    );
  });

  it('will not delete a test a check still runs, and says which checks', async () => {
    await post('/tests/builder', { name: 'Signup', steps });
    await addCheckVia(ctx, {
      name: 'Signup journey',
      slug: 'signup',
      type: 'browser',
      target: 'https://x.example.com',
      cfg_spec: 'signup.spec.ts',
    });
    const r = await post('/tests/delete', { path: 'signup.spec.ts' });
    assert.match(r.body, /cannot be deleted while a check runs it: Signup journey/);
    assert.ok((await names()).includes('signup.spec.ts'), 'nothing was removed');
    assert.ok((await names()).includes('signup.steps.json'));
    await ctx.db.query(`DELETE FROM checks WHERE slug = 'signup'`);
    assert.equal((await post('/tests/delete', { path: 'signup.steps.json' })).statusCode, 200);
    assert.ok(!(await names()).includes('signup.spec.ts'));
  });

  it('leaves the files every test depends on alone, and does not delete what is not there', async () => {
    const r = await post('/tests/delete', { path: 'vantageprobe-steps.ts' });
    assert.match(r.body, /is part of what makes tests run here/);
    assert.ok((await names()).includes('vantageprobe-steps.ts'));
    assert.match(
      (await post('/tests/delete', { path: 'nothing.spec.ts' })).body,
      /That file does not exist/,
    );
    assert.match(
      (await post('/tests/delete', { path: '../../etc/passwd' })).body,
      /That file does not exist/,
    );
  });

  it('is for people who may edit tests', async () => {
    await post('/tests/builder', { name: 'Keep me', steps });
    const r = await post('/tests/delete', { path: 'keep-me.spec.ts' }, VIEWER);
    assert.equal(r.statusCode, 403);
    assert.ok((await names()).includes('keep-me.spec.ts'));
  });
});
