import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { failureReason, runError } from '../src/failurereason';

describe('what kind of failure a message is', () => {
  const cases: [string, string][] = [
    ['dial tcp: lookup nope.example: no such host', 'Unknown host'],
    ['connect: connection refused', 'Connection refused'],
    ['context deadline exceeded', 'Timed out'],
    ['read tcp: connection reset by peer', 'Connection reset'],
    [
      'tls: failed to verify certificate: x509: certificate has expired',
      'TLS or certificate problem',
    ],
    ['unexpected status 503', 'Unexpected status'],
    ['status = 200 failed', 'Unexpected status'],
    ['expected the order confirmation', 'A check did not pass'],
    ['HTTP 503 from https://api.example.com/health', 'Unexpected status'],
    ['origin changed: announced by AS64999, expected AS20940', 'Route origin changed'],
    [
      'extra origin: announced by AS20940, AS64999, expected only AS20940 (possible hijack)',
      'Route origin changed',
    ],
  ];
  for (const [msg, kind] of cases)
    it(`calls "${msg}" ${kind}`, () => assert.equal(failureReason(msg), kind));
  it('says nothing for a message it does not know, and for none', () => {
    assert.equal(failureReason('something odd'), null);
    assert.equal(failureReason(''), null);
  });
  it('names the phase a timeout happened in', () => {
    assert.equal(failureReason('timeout', 'connect'), 'Timed out (connect)');
  });
  it('takes a database sign-in refusal for what it is, not a refused connection', () => {
    assert.equal(
      failureReason('login refused: password authentication failed', 'login'),
      'Sign-in refused',
    );
    assert.equal(failureReason('login refused: x', 'connect'), 'Connection refused');
    assert.equal(
      failureReason('the query failed: relation "x" does not exist', 'query'),
      'Query failed',
    );
    assert.equal(failureReason('i/o timeout', 'login'), 'Timed out (login)');
  });
  it('leads the red line with the kind, and keeps the message whole', () => {
    const out = String(runError('lookup x: no such host'));
    assert.match(out, /<b>Unknown host\.<\/b> lookup x: no such host/);
    assert.equal(runError(null), '');
  });
});
