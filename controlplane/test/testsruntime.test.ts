import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeApp, type TestCtx } from './helpers';
import { upgradeTestRuntimes } from '../src/scheduler';
import { forgetRepo, getRepo } from '../src/testrepo';

// A fixture from before page quality: it reports locator fallbacks, but never imports quality.ts, so its runs have no quality.
const OLD_FIXTURE = `import { test as base } from '@playwright/test';
// reports fallbacks
export const test = base;
`;

describe('every team’s tests repository is brought up to date when the leader starts', () => {
  let ctx: TestCtx;
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  before(async () => {
    ctx = await makeApp();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-runtime-'));
    ctx.cfg.testsDir = dir;
    forgetRepo(dir);
    const repo = await getRepo(dir);
    await repo.write('monitor-fixture.ts', OLD_FIXTURE);
    await repo.deploy('old fixture', 'someone');
    // a draft someone is working on must stay a draft
    await repo.write('shop.spec.ts', '// half written\n');
  });
  after(async () => {
    forgetRepo(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    await ctx.close();
  });

  it('replaces a fixture older than page quality, adds quality.ts, and commits only those', async () => {
    const done = await upgradeTestRuntimes(ctx.db, ctx.cfg);
    assert.deepEqual(done, ['main']);
    const fixture = fs.readFileSync(path.join(dir, 'monitor-fixture.ts'), 'utf8');
    assert.match(fixture, /from '\.\/quality'/);
    assert.ok(fs.existsSync(path.join(dir, 'quality.ts')));
    // committed, so agents receive them with their next sync
    const committed = git('show', '--name-only', '--format=%s', 'HEAD');
    assert.match(committed, /^VantageProbe: bring .*monitor-fixture\.ts/);
    assert.match(committed, /quality\.ts/);
    assert.doesNotMatch(committed, /shop\.spec\.ts/);
    // the draft is still a draft
    assert.match(git('status', '--porcelain'), /\?\? shop\.spec\.ts/);
  });

  it('leaves a repository that is already current alone', async () => {
    const head = git('rev-parse', 'HEAD');
    assert.deepEqual(await upgradeTestRuntimes(ctx.db, ctx.cfg), []);
    assert.equal(git('rev-parse', 'HEAD'), head);
  });
});
