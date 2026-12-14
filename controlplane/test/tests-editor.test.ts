import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';

describe('test editor and deploy', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const post = (url: string, payload: Record<string, string>, h = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...h, ...form }, payload: enc(payload) });
  const get = (url: string, h: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers: h });

  it('starts empty and creates a spec from the starter template', async () => {
    assert.match((await get('/tests')).body, /No tests yet/);
    const r = await post('/tests/new', { path: 'checkout.spec.ts' });
    assert.equal(r.statusCode, 302);
    const p = await get('/tests?file=checkout.spec.ts');
    assert.match(p.body, /home page loads/);
    assert.match(p.body, /new/);
  });

  it('rejects unsafe file names', async () => {
    for (const path of ['../x.spec.ts', '/etc/passwd.ts', '.hidden.ts', 'a b.ts', 'x.sh']) {
      const r = await post('/tests/new', { path });
      assert.notEqual(r.statusCode, 302, path);
    }
  });

  it('keeps drafts away from agents until deploy, then serves the commit with an ETag', async () => {
    const before = await get('/api/v1/agent/tests', AGENT_AUTH);
    assert.equal(before.statusCode, 200);
    const etag1 = String(before.headers.etag);
    await post('/tests/save', { path: 'checkout.spec.ts', content: '// draft v2\n', do: 'save' });
    assert.equal(
      (await get('/api/v1/agent/tests', { ...AGENT_AUTH, 'if-none-match': etag1 })).statusCode,
      304,
    );
    const d = await post('/tests/save', {
      path: 'checkout.spec.ts',
      content: '// live v2\n',
      do: 'deploy',
      message: 'Tighten checkout',
    });
    assert.match(d.body, /Deployed/);
    const after2 = await get('/api/v1/agent/tests', { ...AGENT_AUTH, 'if-none-match': etag1 });
    assert.equal(after2.statusCode, 200);
    assert.notEqual(after2.headers.etag, etag1);
    assert.ok(after2.rawPayload.length > 20);
  });

  it('shows the history of the open test, not of every test, and rolls only that test back', async () => {
    // a second test, deployed on its own, must not appear in the first one's history
    await post('/tests/new', { path: 'search.spec.ts' });
    await post('/tests/save', {
      path: 'search.spec.ts',
      content: '// search v1\n',
      do: 'deploy',
      message: 'Add search',
    });
    await post('/tests/save', {
      path: 'checkout.spec.ts',
      content: '// live v3\n',
      do: 'deploy',
      message: 'Third version',
    });
    await post('/tests/save', { path: 'checkout.spec.ts', content: '// draft v4\n', do: 'save' });
    const mine = (await get('/tests?file=checkout.spec.ts')).body;
    assert.match(mine, /History of checkout/);
    assert.match(mine, /Tighten checkout/);
    assert.doesNotMatch(mine, /Add search/, 'another test deploy is not this test history');
    assert.match(mine, /draft v4/);
    // the draft is listed with what changed, whichever file is open
    assert.match((await get('/tests?file=search.spec.ts')).body, /checkout\.spec\.ts<\/b>/);
    assert.match(mine, /Waiting to deploy/);
    await post('/tests/discard', {});

    const row =
      /name="commit" value="([0-9a-f]+)"[^>]*><input type="hidden" name="path" value="checkout.spec.ts"/.exec(
        mine,
      );
    assert.ok(row, 'an older version of checkout can be rolled back to');
    // a draft of the other test stays a draft through a rollback of this one
    await post('/tests/save', { path: 'search.spec.ts', content: '// search draft\n', do: 'save' });
    const rb = await post('/tests/rollback', { commit: row![1], path: 'checkout.spec.ts' });
    assert.match(rb.body, /Rolled back checkout\.spec\.ts/);
    assert.match(
      (await get('/tests?file=checkout.spec.ts')).body,
      /\/\/ live v2/,
      'the file is back as it was',
    );
    const after = (await get('/tests?file=checkout.spec.ts')).body;
    assert.match(after, /Roll back checkout to /, 'the rollback is itself in the history, named');
    assert.match(after, /search\.spec\.ts<\/b>/, 'the other draft is still waiting');
    assert.match((await get('/tests?file=search.spec.ts')).body, /search draft/);
    // rolling back to where nothing differs says so instead of adding an empty version
    const again = await post('/tests/rollback', { commit: row![1], path: 'checkout.spec.ts' });
    assert.equal(again.statusCode, 409);
    assert.match(again.body, /already matches/);
    // a rollback is for one test
    assert.equal((await post('/tests/rollback', { commit: row![1] })).statusCode, 409);
    assert.equal(
      (await post('/tests/rollback', { commit: row![1], path: 'x.spec.ts' }, VIEWER)).statusCode,
      403,
    );
    await post('/tests/discard', {});
  });

  it('lists every draft, new and deleted ones too, and names the deploy after what it changed', async () => {
    await post('/tests/new', { path: 'cart.spec.ts' });
    await post('/tests/save', { path: 'search.spec.ts', content: '// search v2\n', do: 'save' });
    const waiting = (await get('/tests?file=cart.spec.ts')).body;
    assert.match(waiting, /cart\.spec\.ts<\/b>[\s\S]*New/, 'a new file shows');
    assert.match(waiting, /search\.spec\.ts<\/b>[\s\S]*Changed/);
    assert.match(waiting, /\+\/\/ search v2/);
    await post('/tests/delete', { path: 'search.spec.ts' });
    assert.match(
      (await get('/tests?file=cart.spec.ts')).body,
      /search\.spec\.ts<\/b>[\s\S]*Deleted/,
    );
    const d = await post('/tests/save', {
      path: 'cart.spec.ts',
      content: '// cart\n',
      do: 'deploy',
      message: '',
    });
    assert.match(d.body, /Deployed/);
    const hist = (await get('/tests?file=cart.spec.ts')).body;
    assert.match(hist, /Add cart\.spec\.ts; Delete search\.spec\.ts/);
  });

  it('is read-only for viewers and needs a token for agents', async () => {
    assert.equal((await post('/tests/new', { path: 'x.spec.ts' }, VIEWER)).statusCode, 403);
    assert.equal((await get('/tests', VIEWER)).statusCode, 200);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/api/v1/agent/tests' })).statusCode,
      401,
    );
  });

  it('lists checks that use the open spec', async () => {
    await post('/tests/save', { path: 'checkout.spec.ts', content: '// x', do: 'save' });
    await ctx.db.query(
      `INSERT INTO checks (name, slug, type, target, interval_seconds, config, all_agents) VALUES ('Checkout flow','parts','browser','https://x.test',300,'{"spec":"checkout.spec.ts"}',true)`,
    );
    assert.match((await get('/tests?file=checkout.spec.ts')).body, /Checkout flow/);
  });
});

describe('dashboards', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  it('renders empty, then with data, for each range', async () => {
    const empty = await ctx.app.inject({ method: 'GET', url: '/dashboards', headers: ADMIN });
    assert.equal(empty.statusCode, 200);
    const { addCheckVia, runCheck } = await import('./helpers');
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    await runCheck(ctx, 'site', { status: 'passed', duration_ms: 400 });
    await runCheck(ctx, 'site', { status: 'failed', error: 'boom', duration_ms: 900 });
    for (const range of ['24h', '7d', '30d']) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: `/dashboards?range=${range}`,
        headers: ADMIN,
      });
      assert.equal(r.statusCode, 200, range);
      assert.match(r.body, /Site/);
      assert.match(r.body, /boom/);
      assert.match(r.body, /50%/);
    }
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/dashboards?range=evil&check=x',
          headers: ADMIN,
        })
      ).statusCode,
      200,
    );
  });
});
