import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, detectRls, provisionRuntimeRole } from '../src/db';
import { freshDb, TEST_DB } from './helpers';

test('the runtime role is made from DATABASE_URL, owns nothing, and keeps team isolation', async (t) => {
  const owner = await freshDb();
  const name = `vp_rt_${process.pid}`;
  const u = new URL(TEST_DB);
  u.username = name;
  u.password = 'p@ss w/ord:1'; // awkward characters, URL-encoded by the URL object
  t.after(async () => {
    await owner.query(`DROP OWNED BY ${name}`).catch(() => {});
    await owner.query(`DROP ROLE IF EXISTS ${name}`);
    await owner.end();
  });
  assert.equal(await provisionRuntimeRole(owner, u.toString()), name);
  assert.equal(await provisionRuntimeRole(owner, u.toString()), name); // again: a no-op that keeps the password in step
  const rt = connect(u.toString());
  t.after(() => rt.end());
  assert.equal((await rt.query('SELECT 1 FROM roles LIMIT 1')).rowCount !== undefined, true);
  assert.equal(await detectRls(rt), true);
  await assert.rejects(rt.query('CREATE TABLE sneaky (id int)'), /permission denied/);
  await assert.rejects(rt.query('DROP TABLE checks'), /must be owner|permission denied/);
  await assert.rejects(rt.query('CREATE ROLE other'), /permission denied/);
});

test('a runtime user name that is not plain is refused', async () => {
  const owner = await freshDb();
  try {
    await assert.rejects(provisionRuntimeRole(owner, 'postgres://Bad-Name:pw@h/db'), /lower-case/);
    await assert.rejects(
      provisionRuntimeRole(owner, 'postgres://ok_name@h/db'),
      /needs a password/,
    );
  } finally {
    await owner.end();
  }
});
