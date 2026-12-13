import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STARTER, getRepo, orgTestsDir } from '../src/testrepo';
import { DEMO_SPEC, DEMO_SPEC_SOURCE, removeDemoSpec, seedDemoSpec } from '../src/demo/spec';

// The tests VantageProbe writes for people (the starter of a new test, the demo's checkout test) must load with the real
// fixture: they once asked for fixtures it does not have, and every run of them failed before opening a page.
const TESTS = path.resolve(__dirname, '../../../tests');
const CLI = path.join(TESTS, 'node_modules/@playwright/test/cli.js');
const RUNTIME = [
  'monitor-fixture.ts',
  'vantageprobe-steps.ts',
  'quality.ts',
  'playwright.config.ts',
  'tsconfig.json',
  'package.json',
];

describe('specs VantageProbe writes', () => {
  it(
    'load with the real test fixture',
    { skip: !fs.existsSync(CLI) && 'tests/node_modules is not installed' },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-specs-'));
      try {
        for (const f of RUNTIME) fs.copyFileSync(path.join(TESTS, f), path.join(dir, f));
        fs.symlinkSync(path.join(TESTS, 'node_modules'), path.join(dir, 'node_modules'));
        fs.writeFileSync(path.join(dir, 'starter.spec.ts'), STARTER);
        fs.writeFileSync(path.join(dir, 'checkout-flow.spec.ts'), DEMO_SPEC_SOURCE);
        const out = await new Promise<string>((resolve) =>
          execFile(
            process.execPath,
            [CLI, 'test', '--list'],
            { cwd: dir, timeout: 60_000 },
            (_e, so, se) => resolve(`${so}\n${se}`),
          ),
        );
        assert.doesNotMatch(out, /unknown parameter/i, out);
        assert.match(out, /Total: 2 tests in 2 files/, out);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('read the target from the variable the agent sets', () => {
    // The agent hands the check's target to the test in one environment variable; a test reading another one
    // silently goes to its fallback address instead.
    const agent = fs.readFileSync(path.resolve(__dirname, '../../../agent/browser.go'), 'utf8');
    const sets = [...agent.matchAll(/"(MONITOR_[A-Z_]+)="\+j\.Check\.Target/g)].map((m) => m[1]);
    assert.deepEqual(sets, ['MONITOR_BASE_URL']);
    for (const spec of [STARTER, DEMO_SPEC_SOURCE]) {
      const read = [...spec.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]);
      assert.deepEqual(read, ['MONITOR_BASE_URL']);
    }
  });

  it('put right the demo test an earlier version wrote, and leave a changed one alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-demo-'));
    try {
      const repo = await getRepo(orgTestsDir(dir, 'main'));
      const old = DEMO_SPEC_SOURCE.replace(
        'async ({ page, monitor }) => {\n  const { timed, shot } = monitor;\n',
        'async ({ page, timed, shot }) => {\n',
      ).replaceAll('MONITOR_BASE_URL', 'CHECK_TARGET');
      await repo.write(DEMO_SPEC, old);
      await repo.deploy('old demo', 'test');
      assert.equal(await seedDemoSpec(dir), true);
      assert.equal(await repo.readDeployed(DEMO_SPEC), DEMO_SPEC_SOURCE);
      assert.equal(await seedDemoSpec(dir), false, 'a second start changes nothing');

      await repo.write(DEMO_SPEC, `${old}// mine\n`);
      await repo.deploy('changed by a person', 'test');
      assert.equal(await seedDemoSpec(dir), false);
      assert.equal(await removeDemoSpec(dir), false, "a changed test is not the demo's to remove");
      assert.match(await repo.read(DEMO_SPEC), /\/\/ mine/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
