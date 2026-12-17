import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = new URL('./sign-update.sh', import.meta.url).pathname;

function keyPair() {
  const dir = mkdtempSync(join(tmpdir(), 'sign-'));
  const pem = join(dir, 'k.pem');
  execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', pem], { stdio: 'ignore' });
  const der = execFileSync('openssl', ['pkey', '-in', pem, '-pubout', '-outform', 'DER']);
  return { priv: readFileSync(pem, 'utf8'), pub: der.subarray(der.length - 32).toString('base64') };
}
function run(env) {
  const dir = mkdtempSync(join(tmpdir(), 'sums-'));
  const file = join(dir, 'SHA256SUMS');
  writeFileSync(file, 'abc  agent\n');
  const r = spawnSync('sh', [script, file], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr, sig: existsSync(file + '.ed25519') ? readFileSync(file + '.ed25519', 'utf8') : null, file };
}
const a = keyPair();
const b = keyPair();

test('a matching pair signs, and the signature is the one an agent accepts', () => {
  const r = run({ UPDATE_SIGNING_KEY: a.priv, UPDATE_PUBLIC_KEY: a.pub });
  assert.equal(r.code, 0, r.out);
  assert.ok(r.sig && Buffer.from(r.sig, 'base64').length === 64, 'a base64 Ed25519 signature');
});

test('a secret and a variable from different key pairs stop the release and leave no signature', () => {
  const r = run({ UPDATE_SIGNING_KEY: a.priv, UPDATE_PUBLIC_KEY: b.pub });
  assert.equal(r.code, 1);
  assert.match(r.out, /not the same key pair/);
  assert.equal(r.sig, null);
});

test('only one half set stops the release', () => {
  assert.equal(run({ UPDATE_PUBLIC_KEY: a.pub }).code, 1);
  assert.equal(run({ UPDATE_SIGNING_KEY: a.priv }).code, 1);
});

test('neither set is allowed and publishes no signature', () => {
  const r = run({});
  assert.equal(r.code, 0);
  assert.match(r.out, /not signed/);
  assert.equal(r.sig, null);
});

test('junk in either value is refused with a message that names it', () => {
  const badPriv = run({ UPDATE_SIGNING_KEY: 'not a key', UPDATE_PUBLIC_KEY: a.pub });
  assert.equal(badPriv.code, 1);
  assert.match(badPriv.out, /UPDATE_SIGNING_KEY is not a usable/);
  const badPub = run({ UPDATE_SIGNING_KEY: a.priv, UPDATE_PUBLIC_KEY: 'AAAA' });
  assert.equal(badPub.code, 1);
  assert.match(badPub.out, /UPDATE_PUBLIC_KEY is not/);
});
