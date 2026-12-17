import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers';
import { hashPassword, verifyPassword } from '../src/users';

describe('password sign-in over HTTP Basic', () => {
  it('answers a flood of wrong passwords with 429', async () => {
    const ctx = await makeApp();
    try {
      const bad = 'Basic ' + Buffer.from('nobody:wrong').toString('base64');
      const codes: number[] = [];
      for (let i = 0; i < 80; i++)
        codes.push(
          (
            await ctx.app.inject({
              method: 'GET',
              url: '/checks',
              headers: { authorization: bad },
            })
          ).statusCode,
        );
      assert.equal(codes[0], 401);
      assert.ok(codes.includes(429), 'the flood is answered with 429');
    } finally {
      await ctx.close();
    }
  });

  it('hashes without holding up the event loop', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 2);
    const hashes = await Promise.all([
      hashPassword('a-long-enough-pw1'),
      hashPassword('a-long-enough-pw2'),
    ]);
    clearInterval(timer);
    assert.ok(ticks >= 3, `the loop ticked ${ticks} times while two hashes were computed`);
    assert.equal(await verifyPassword('a-long-enough-pw1', hashes[0]), true);
    assert.equal(await verifyPassword('wrong', hashes[0]), false);
  });
});
