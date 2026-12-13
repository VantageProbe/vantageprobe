import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isTestShot } from '../src/pages.runblocks';

describe('pictures listed as screenshots', () => {
  it('keeps the ones a test or step took and leaves out filmstrip frames', () => {
    assert.equal(isTestShot('test-results/case/login-after.png'), true);
    assert.equal(isTestShot('test-results/case/99-failure.png'), true);
    assert.equal(isTestShot('test-results/case/film-0000900-0.jpg'), false);
    assert.equal(isTestShot('film-0001250-1.jpg'), false);
  });
});
