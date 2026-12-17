import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loopGuard } from '../src/scheduler';

describe('loopGuard', () => {
  it('does not start a loop again while the last run is still going', async () => {
    let calls = 0;
    const tick = loopGuard(() => true)('slow', () => {
      calls++;
      return new Promise(() => {}); // never finishes
    });
    for (let i = 0; i < 5; i++) tick();
    assert.equal(calls, 1);
  });

  it('starts it again once the run has finished, even after a failure', async () => {
    let calls = 0;
    const errs = console.error;
    console.error = () => {};
    try {
      const tick = loopGuard(() => true)('flaky', async () => {
        calls++;
        throw new Error('x');
      });
      tick();
      await new Promise((r) => setTimeout(r, 10));
      tick();
      await new Promise((r) => setTimeout(r, 10));
    } finally {
      console.error = errs;
    }
    assert.equal(calls, 2);
  });

  it('does nothing while this replica is not the leader', () => {
    let calls = 0;
    loopGuard(() => false)('x', async () => void calls++)();
    assert.equal(calls, 0);
  });
});
