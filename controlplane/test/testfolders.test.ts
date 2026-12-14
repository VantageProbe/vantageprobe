import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { groupFiles } from '../src/testpages';

describe('the tests list', () => {
  it('puts a test’s spec and steps in one folder and keeps support files apart', () => {
    const f = (path: string) => ({ path, spec: /\.spec\./.test(path) });
    const g = groupFiles(
      [
        'checkout.spec.ts',
        'checkout.steps.json',
        'login.spec.ts',
        'vantageprobe-steps.ts',
        'monitor-fixture.ts',
      ].map(f),
    );
    assert.deepEqual(
      g.map((x) => [x.name, x.files.length, x.support]),
      [
        ['checkout', 2, false],
        ['login', 1, false],
        ['Support files', 2, true],
      ],
    );
  });
});
