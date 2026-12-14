import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { everyLabel } from '../src/pages.checks';

describe('how often a check runs, as the form says it', () => {
  it('counts in the right unit, one without an s', () => {
    assert.deepEqual([30, 60, 90, 300, 3600, 7200].map(everyLabel), [
      '30 seconds',
      '1 minute',
      '1.5 minutes',
      '5 minutes',
      '1 hour',
      '2 hours',
    ]);
  });
});
