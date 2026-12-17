import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureInitialAdmin,
  firstRunNotice,
  forgetInitialCache,
  generatePassword,
  hasInitialPassword,
  initialPasswordFile,
} from '../src/firstrun';
import { verifyPassword } from '../src/users';
import { basic, enc, form, freshDb, makeApp, testConfig, type TestCtx } from './helpers';
import type { ScopedPool } from '../src/db';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-first-'));

describe('the generated password', () => {
  it('is long, readable and different every time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = generatePassword();
      assert.match(p, /^[a-zA-Z2-9]{6}(-[a-zA-Z2-9]{6}){3}$/);
      assert.doesNotMatch(p, /[0O1lI]/, 'nothing that is mistaken for something else when typed');
      seen.add(p);
    }
    assert.equal(seen.size, 200);
  });
  it('uses the whole alphabet, not a few characters of it', () => {
    const all = new Set(Array.from({ length: 400 }, generatePassword).join('').replace(/-/g, ''));
    assert.ok(all.size > 45, `${all.size} distinct characters in 9600`);
  });
});

describe('the first start', () => {
  let db: ScopedPool;
  before(async () => {
    db = await freshDb();
  });
  after(async () => {
    await db.end();
  });
  const fresh = async () => {
    await db.query('DELETE FROM users');
    forgetInitialCache();
  };

  it('makes the administrator with a password that works, and says where it is kept', async () => {
    await fresh();
    const dir = tmp();
    const f = await ensureInitialAdmin(db, testConfig({ adminPassword: '' }), dir);
    assert.ok(f);
    assert.equal(f.username, 'admin');
    const u = (await db.query('SELECT * FROM users')).rows;
    assert.equal(u.length, 1);
    assert.equal(u[0].superadmin, true);
    assert.equal(u[0].initial_password, true);
    assert.ok(
      await verifyPassword(f.password, u[0].password_hash),
      'the printed password is the one stored',
    );
    assert.notEqual(u[0].password_hash, f.password, 'and only its hash is stored');
    const file = initialPasswordFile(dir);
    assert.equal(f.file, file);
    assert.match(fs.readFileSync(file, 'utf8'), new RegExp(f.password));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only its owner can read it');
    const notice = firstRunNotice(f);
    assert.ok(notice.includes(f.password) && notice.includes(file));
    assert.ok(
      notice.split('\n').every((l) => l.length === notice.split('\n')[0].length),
      'a clean box',
    );
  });

  it('still says so when the file cannot be written, instead of hiding the password', async () => {
    await fresh();
    const blocked = path.join(tmp(), 'is-a-file');
    fs.writeFileSync(blocked, 'x');
    const f = await ensureInitialAdmin(
      db,
      testConfig({ adminPassword: '' }),
      path.join(blocked, 'data'),
    );
    assert.ok(f);
    assert.equal(f.file, null);
    assert.match(firstRunNotice(f), /could not be saved to a file: write it down now/);
  });

  it('does nothing when the environment sets the password, when sign-in is not by password, or when people already exist', async () => {
    await fresh();
    assert.equal(
      await ensureInitialAdmin(db, testConfig({ adminPassword: 'chosen-by-you' }), tmp()),
      null,
    );
    assert.equal(
      await ensureInitialAdmin(db, testConfig({ adminPassword: '', authMode: 'header' }), tmp()),
      null,
    );
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
    await db.query(`INSERT INTO users (username, password_hash) VALUES ('someone', 'x')`);
    assert.equal(
      await ensureInitialAdmin(db, testConfig({ adminPassword: '' }), tmp()),
      null,
      'an install with people in it is never touched',
    );
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 1);
  });

  it('makes one administrator when several replicas start together, and only one of them has a password to print', async () => {
    await fresh();
    const dirs = [tmp(), tmp(), tmp(), tmp()];
    const got = await Promise.all(
      dirs.map((d) => ensureInitialAdmin(db, testConfig({ adminPassword: '' }), d)),
    );
    assert.equal(got.filter(Boolean).length, 1);
    assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 1);
  });

  it('remembers who still has the generated password, and asks the database again after a few seconds', async () => {
    await fresh();
    await ensureInitialAdmin(db, testConfig({ adminPassword: '' }), tmp());
    const id = (await db.query('SELECT id FROM users')).rows[0].id;
    const t0 = 1_000_000;
    assert.equal(await hasInitialPassword(db, id, t0), true);
    await db.query('UPDATE users SET initial_password = false');
    assert.equal(await hasInitialPassword(db, id, t0 + 5_000), true, 'not asked every page');
    assert.equal(
      await hasInitialPassword(db, id, t0 + 20_000),
      false,
      'but asked again soon, so other replicas catch up',
    );
  });
});

describe('signing in with the generated password', () => {
  let ctx: TestCtx;
  let pw = '';
  let dir = '';
  before(async () => {
    dir = tmp();
    process.env.DATA_DIR = dir;
    ctx = await makeApp({ adminPassword: '', bootstrapAgentToken: '' });
    const rows = (await ctx.db.query('SELECT username FROM users')).rows;
    assert.deepEqual(
      rows.map((r) => r.username),
      ['admin'],
      'the app made it at start-up',
    );
    pw = /password: (\S+)/.exec(fs.readFileSync(initialPasswordFile(dir), 'utf8'))![1];
  });
  after(async () => {
    delete process.env.DATA_DIR;
    await ctx.close();
  });

  it('never lets an empty password in', async () => {
    for (const p of ['', ' ', 'admin'])
      assert.equal(
        (await ctx.app.inject({ method: 'GET', url: '/checks', headers: basic('admin', p) }))
          .statusCode,
        401,
        `"${p}"`,
      );
  });

  it('works, and until it is changed every page asks for a new one', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/checks', headers: basic('admin', pw) });
    assert.equal(r.statusCode, 200);
    assert.match(r.body, /Change your password/);
    assert.match(r.body, /href="\/settings\?tab=account"/);
  });

  it('is gone once the person chooses their own: no banner, no file, the old one refused', async () => {
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/settings/password',
      headers: { ...basic('admin', pw), ...form, origin: 'http://cp.test', host: 'cp.test' },
      payload: enc({ current: pw, next: 'a-better-one-9X!' }),
    });
    assert.ok(r.statusCode < 400, String(r.statusCode));
    forgetInitialCache();
    const after = await ctx.app.inject({
      method: 'GET',
      url: '/checks',
      headers: basic('admin', 'a-better-one-9X!'),
    });
    assert.equal(after.statusCode, 200);
    assert.doesNotMatch(after.body, /Change your password/);
    assert.equal(
      fs.existsSync(initialPasswordFile(dir)),
      false,
      'the file that held the generated password is deleted',
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/checks', headers: basic('admin', pw) }))
        .statusCode,
      401,
    );
  });
});
