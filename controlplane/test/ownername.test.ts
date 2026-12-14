import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shortOwner } from '../src/ownername';

describe('the readable name of an address owner', () => {
  it('keeps the company, not the registry handle, the legal form or the country', () => {
    assert.equal(shortOwner('GOOGLE - Google LLC'), 'Google');
    assert.equal(shortOwner('GOOGLE - Google LLC, US'), 'Google');
    assert.equal(shortOwner('AKAMAI-ASN1 - Akamai International B.V., NL'), 'Akamai International');
    assert.equal(shortOwner('Telia Company AB'), 'Telia');
    assert.equal(shortOwner('Cloudflare, Inc.'), 'Cloudflare');
  });

  it('leaves a name that is already short and plain as it is', () => {
    assert.equal(shortOwner('Comcast'), 'Comcast');
    assert.equal(shortOwner('COMCAST-7922'), 'COMCAST-7922');
    assert.equal(shortOwner('Deutsche Telekom AG'), 'Deutsche Telekom');
  });

  it('never ends up with nothing, and cuts a long name with an ellipsis', () => {
    assert.equal(shortOwner('LLC'), 'LLC');
    assert.equal(shortOwner(''), '');
    assert.equal(shortOwner(null), '');
    const long = shortOwner(
      'EXAMPLE-NET - The Extraordinarily Long Network Operator Name Inc.',
      22,
    );
    assert.equal(long.length, 22);
    assert.ok(long.endsWith('…'));
  });
});
