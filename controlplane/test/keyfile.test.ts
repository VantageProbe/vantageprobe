import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureBootstrapToken, ensureSecretsKey, keyFilePath } from '../src/keyfile';
import { secretsKey } from '../src/secrets';
import { freshDb, testConfig } from './helpers';
import type { ScopedPool } from '../src/db';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-key-'));
const bare = () => testConfig({ secretsKey: '' });

describe('the key that encrypts team secrets', () => {
  let db: ScopedPool;
  before(async () => {
    db = await freshDb();
  });
  after(async () => {
    await db.end();
  });
  const empty = async () => {
    await db.query('DELETE FROM secrets');
    await db.query('DELETE FROM users');
    await db.query("DELETE FROM orgs WHERE slug <> 'main'");
  };

  it("is the environment's when it is set, and nothing is written", async () => {
    const dir = tmp();
    const cfg = testConfig({ secretsKey: 'cd'.repeat(32) });
    assert.equal((await ensureSecretsKey(db, cfg, dir)).source, 'env');
    assert.equal(cfg.secretsKey, 'cd'.repeat(32));
    assert.equal(fs.existsSync(keyFilePath(dir)), false);
  });

  it('is made on the first start, kept private, and the same one is used next time', async () => {
    await empty();
    const dir = tmp();
    const cfg = bare();
    const r = await ensureSecretsKey(db, cfg, dir);
    assert.equal(r.source, 'generated');
    assert.match(cfg.secretsKey, /^[0-9a-f]{64}$/);
    assert.ok(secretsKey(cfg), 'the rest of the app accepts it');
    assert.equal(fs.statSync(keyFilePath(dir)).mode & 0o777, 0o600);
    assert.match(r.message, /Back that file up/);
    assert.ok(!r.message.includes(cfg.secretsKey), 'the key is never printed');
    const again = bare();
    assert.equal((await ensureSecretsKey(db, again, dir)).source, 'file');
    assert.equal(again.secretsKey, cfg.secretsKey);
  });

  it('is not made again by a second replica starting at the same moment', async () => {
    await empty();
    const dir = tmp();
    const cfgs = [bare(), bare(), bare(), bare()];
    const out = await Promise.all(cfgs.map((c) => ensureSecretsKey(db, c, dir)));
    assert.equal(out.filter((o) => o.source === 'generated').length, 1);
    assert.equal(new Set(cfgs.map((c) => c.secretsKey)).size, 1, 'they all use one key');
    assert.match(cfgs[0].secretsKey, /^[0-9a-f]{64}$/);
  });

  it('is never made for a database that already holds encrypted data', async () => {
    await empty();
    const org = (await db.query(`SELECT id FROM orgs LIMIT 1`)).rows[0].id;
    await db.query(
      `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1, 'TOKEN', 'v1:x', 'a', 'a')`,
      [org],
    );
    const dir = tmp();
    const cfg = bare();
    const r = await ensureSecretsKey(db, cfg, dir);
    assert.equal(r.source, 'missing-data');
    assert.equal(cfg.secretsKey, '');
    assert.equal(
      fs.existsSync(keyFilePath(dir)),
      false,
      'a new key would silently orphan what is there',
    );
    assert.match(r.message, /unreadable/);
    await db.query('DELETE FROM secrets');
    await db.query(
      `INSERT INTO users (username, password_hash, totp_enabled) VALUES ('t', 'x', true)`,
    );
    assert.equal(
      (await ensureSecretsKey(db, bare(), tmp())).source,
      'missing-data',
      'two-factor seeds count too',
    );
  });

  it('says so, and stays off, when the file is damaged or the folder cannot be written', async () => {
    await empty();
    const dir = tmp();
    fs.writeFileSync(keyFilePath(dir), 'not a key');
    const cfg = bare();
    const r = await ensureSecretsKey(db, cfg, dir);
    assert.equal(r.source, 'none');
    assert.equal(cfg.secretsKey, '');
    assert.equal(fs.readFileSync(keyFilePath(dir), 'utf8'), 'not a key', 'it is not overwritten');
    const blocked = path.join(tmp(), 'a-file');
    fs.writeFileSync(blocked, 'x');
    const r2 = await ensureSecretsKey(db, bare(), path.join(blocked, 'data'));
    assert.equal(r2.source, 'none');
    assert.match(r2.message, /could not be saved/);
  });
});

describe('the token of the agent beside the control plane', () => {
  const file = () => path.join(tmp(), 'bootstrap', 'agent-token');
  it("is the environment's when set, and nothing is written", () => {
    const f = file();
    const cfg = testConfig({ bootstrapAgentToken: 'syn_mine', bootstrapTokenFile: f });
    assert.equal(ensureBootstrapToken(cfg).source, 'env');
    assert.equal(cfg.bootstrapAgentToken, 'syn_mine');
    assert.equal(fs.existsSync(f), false);
  });
  it('is nothing at all when neither a token nor a file is named', () => {
    const cfg = testConfig({ bootstrapAgentToken: '', bootstrapTokenFile: '' });
    assert.equal(ensureBootstrapToken(cfg).source, 'none');
    assert.equal(cfg.bootstrapAgentToken, '');
  });
  it('is made once, saved for the agent to read, and the same one is used after a restart', () => {
    const f = file();
    const a = testConfig({ bootstrapAgentToken: '', bootstrapTokenFile: f });
    const r = ensureBootstrapToken(a);
    assert.equal(r.source, 'generated');
    assert.match(a.bootstrapAgentToken, /^syn_[0-9a-f]{48}$/);
    assert.equal(
      fs.readFileSync(f, 'utf8').trim(),
      a.bootstrapAgentToken,
      'the agent reads the same token',
    );
    assert.ok(!r.message.includes(a.bootstrapAgentToken), 'and it is not printed');
    const b = testConfig({ bootstrapAgentToken: '', bootstrapTokenFile: f });
    assert.equal(ensureBootstrapToken(b).source, 'file');
    assert.equal(b.bootstrapAgentToken, a.bootstrapAgentToken);
  });
  it('is left alone when the file holds something else', () => {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'syn_short\n');
    const cfg = testConfig({ bootstrapAgentToken: '', bootstrapTokenFile: f });
    const r = ensureBootstrapToken(cfg);
    assert.equal(r.source, 'none');
    assert.equal(cfg.bootstrapAgentToken, '');
    assert.equal(fs.readFileSync(f, 'utf8'), 'syn_short\n');
  });
});
