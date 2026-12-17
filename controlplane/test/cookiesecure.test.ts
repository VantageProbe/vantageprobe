import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cookieHeader } from '../src/auth';
import { testConfig } from './helpers';

describe('the Secure flag on cookies', () => {
  it('follows PUBLIC_URL, and also a request that arrived over https', () => {
    const none = testConfig({ publicUrl: '' });
    assert.ok(!/Secure/.test(cookieHeader(none, 'a', 'b')));
    assert.ok(
      /; Secure/.test(cookieHeader(none, 'a', 'b', undefined, true)),
      'https request, no PUBLIC_URL',
    );
    assert.ok(/; Secure/.test(cookieHeader(testConfig({ publicUrl: 'https://x.test' }), 'a', 'b')));
    assert.ok(!/Secure/.test(cookieHeader(testConfig({ publicUrl: 'http://x.test' }), 'a', 'b')));
  });
});
