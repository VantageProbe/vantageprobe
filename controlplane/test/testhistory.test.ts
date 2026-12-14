import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';
import { stepChanges } from '../src/stepsdiff';
import { ROUTES } from '../src/audit/describe';

const steps = (...s: object[]) => JSON.stringify(s);

describe('what changed in a no-code test', () => {
  it('says which steps were added, removed and changed, and does not call a moved step changed', () => {
    const before = steps(
      { action: 'goto', value: 'https://shop.test' },
      { action: 'click', name: 'Accept cookies', targets: ['css=#ok'] },
      { action: 'click', name: 'Buy', targets: ['role=button[name="Buy"]'] },
    );
    const after = steps(
      { action: 'goto', value: 'https://shop.test' },
      { action: 'fill', name: 'Search', targets: ['label=Search'], value: 'boots' },
      { action: 'click', name: 'Accept cookies', targets: ['css=#ok'] },
      { action: 'click', name: 'Buy', targets: ['role=button[name="Buy now"]'], timeout: 5 },
    );
    assert.deepEqual(
      stepChanges(before, after).map((c) => [c.kind, c.n, c.text]),
      [
        ['added', 2, 'Type into field · Search'],
        ['changed', 4, 'Click · Buy'],
      ],
    );
    assert.deepEqual(stepChanges(before, after)[1].what, ['targets', 'time limit']);
    assert.deepEqual(
      stepChanges(after, before).map((c) => c.kind),
      ['removed', 'changed'],
    );
  });

  it('reads a whole new or deleted test as steps, and an unreadable one as nothing', () => {
    const one = steps({ action: 'goto', value: 'https://a.test' });
    assert.deepEqual(
      stepChanges('', one).map((c) => c.kind),
      ['added'],
    );
    assert.deepEqual(
      stepChanges(one, '').map((c) => c.kind),
      ['removed'],
    );
    assert.deepEqual(stepChanges('not json', 'also not'), []);
    assert.deepEqual(stepChanges(one, one), []);
  });
});

describe('deleting a test is recorded', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  const settle = () => new Promise((r) => setTimeout(r, 150));
  const audit = async (action: string) =>
    (
      await ctx.db.query(
        'SELECT actor, target, detail, outcome FROM audit_log WHERE action = $1 ORDER BY id',
        [action],
      )
    ).rows;

  it('writes who deleted which test, and nothing for a delete that was refused', async () => {
    await post('/tests/new', { path: 'gone.spec.ts' });
    await settle();
    await post('/tests/new', { path: 'kept.spec.ts' });
    await ctx.db.query(
      `INSERT INTO checks (name, slug, type, target, interval_seconds, config, all_agents) VALUES ('Uses kept','uk','browser','https://x.test',300,'{"spec":"kept.spec.ts"}',true)`,
    );
    const refused = await post('/tests/delete', { path: 'kept.spec.ts' });
    assert.equal(refused.statusCode, 409);
    assert.match(refused.body, /cannot be deleted/);
    await settle();
    assert.deepEqual(await audit('tests.delete'), [], 'nothing was deleted, so nothing is logged');
    assert.equal((await post('/tests/delete', { path: 'gone.spec.ts' })).statusCode, 200);
    await settle();
    const rows = await audit('tests.delete');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, 'gone.spec.ts');
    assert.equal(rows[0].outcome, 'success');
    assert.ok(rows[0].actor);
  });

  it('writes a rollback with the test and the version', async () => {
    await post('/tests/save', {
      path: 'kept.spec.ts',
      content: '// one\n',
      do: 'deploy',
      message: 'one',
    });
    await post('/tests/save', {
      path: 'kept.spec.ts',
      content: '// two\n',
      do: 'deploy',
      message: 'two',
    });
    const older = /name="commit" value="([0-9a-f]+)"/.exec(
      (await ctx.app.inject({ method: 'GET', url: '/tests?file=kept.spec.ts', headers: ADMIN }))
        .body,
    );
    assert.ok(older);
    await post('/tests/rollback', { commit: older![1], path: 'kept.spec.ts' });
    await settle();
    const rows = await audit('tests.rollback');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].target, 'kept.spec.ts');
    assert.match(rows[0].detail, /^to [0-9a-f]+$/);
  });
});

describe('every change made from a page is in the audit log', () => {
  // A page that changes something must be listed in audit/describe.ts. These are the ones that are deliberately not, and why.
  const EXEMPT: Record<string, string> = {
    'POST /login': 'recorded by the sign-in code, with failures',
    'POST /login/2fa': 'recorded by the sign-in code',
    'POST /logout': "ends the visitor's own session; nothing is changed for the team",
    'POST /forgot': 'recorded as password.reset_requested',
    'POST /reset/:token': 'recorded as a password reset',
    'POST /org/switch': 'changes which team the visitor looks at, not anything in it',
    'POST /scim/tokens': 'recorded as scim.token_created',
    'POST /scim/tokens/:id/revoke': 'recorded as scim.token_revoked',
    'POST /alerts/channels/preview': 'renders a message; sends and stores nothing',
    'POST /ui/assistant': 'a read-only question to the assistant; nothing is stored or changed',
    'POST /checks/:id/live/cancel': 'stops a run that is in progress; no setting changes',
    'POST /tests/record': 'opens a recording browser session that ends by itself',
    'POST /tests/record/start': 'opens a recording browser session that ends by itself',
    'POST /tests/record/:id/choice': 'a click inside a recording session',
    'POST /tests/record/:id/input': 'a key or click inside a recording session',
    'POST /tests/record/:id/inspect': 'looks at the page in a recording session',
    'POST /tests/record/:id/probe': 'looks at the page in a recording session',
    'POST /tests/record/:id/remove': 'edits the steps of a recording that is not saved yet',
    'POST /tests/record/:id/edit': 'edits the steps of a recording that is not saved yet',
    'POST /tests/record/:id/reset': 'opens a clean browser in a recording session',
    'POST /tests/record/:id/flush':
      'asks a recording session to record what it holds, and answers with the steps so far',
    'POST /tests/record/:id/run': 'tries steps in a recording session',
    'POST /tests/record/:id/stop': 'ends a recording session',
  };
  it('has an entry, or a reason, for each place a page sends a change', () => {
    const dir = path.resolve(__dirname, '..', '..', 'src');
    const found = new Set<string>();
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts')))
      for (const m of fs
        .readFileSync(path.join(dir, f), 'utf8')
        .matchAll(/\bui\.(post|put|delete|patch)\(\s*['`]([^'`]+)['`]/g))
        found.add(`${m[1].toUpperCase()} ${m[2]}`);
    assert.ok(found.size > 80, 'the pages were found');
    const missing = [...found].filter((r) => !ROUTES[r] && !EXEMPT[r]).sort();
    assert.deepEqual(missing, [], 'these routes change something but are not in the audit log');
    const stale = Object.keys(EXEMPT).filter((r) => !found.has(r) || ROUTES[r]);
    assert.deepEqual(stale, [], 'these exemptions are no longer needed');
  });
});
