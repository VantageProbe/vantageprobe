// Runs the compiled unit tests as N shards at once, each against a database of its own, and fails when any shard fails.
// Usage: node test/shards.mjs [N]   (after tsc; TEST_DATABASE_URL names a database whose user may create databases)
// The test files of one shard still run one at a time, as they share their shard's database.
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import pg from 'pg';

const n = Math.max(1, Number(process.argv[2] ?? process.env.TEST_SHARDS ?? 3));
const base = process.env.TEST_DATABASE_URL;
if (!base) {
  console.error('TEST_DATABASE_URL is not set');
  process.exit(2);
}
const files = readdirSync('dist/test')
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => `dist/test/${f}`);

const admin = new pg.Client({ connectionString: base });
await admin.connect();
// the restricted role is shared by every database of the server: made once here, so shards migrating together do not race to make it
await admin.query(
  `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vantageprobe_app') THEN CREATE ROLE vantageprobe_app NOLOGIN; END IF; END $$`,
);
const urls = [];
for (let i = 1; i <= n; i++) {
  const name = `${new URL(base).pathname.slice(1)}_shard${i}`;
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount)
    await admin.query(`CREATE DATABASE "${name}"`);
  const u = new URL(base);
  u.pathname = `/${name}`;
  urls.push(u.toString());
}
await admin.end();

const started = Date.now();
const results = await Promise.all(
  urls.map(
    (url, k) =>
      new Promise((resolve) => {
        const shard = `${k + 1}/${n}`;
        const child = spawn(
          process.execPath,
          ['--test', '--test-concurrency=1', `--test-shard=${shard}`, ...files],
          { env: { ...process.env, TEST_DATABASE_URL: url }, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (out += d));
        child.on('close', (code) => resolve({ shard, code, out }));
      }),
  ),
);
// each shard's report in one piece, so the output reads like one run per shard
let failed = 0;
for (const r of results) {
  console.log(
    `\n===== shard ${r.shard}: ${r.code === 0 ? 'passed' : `failed (exit ${r.code})`} =====`,
  );
  console.log(r.out.trimEnd());
  if (r.code !== 0) failed++;
}
const summary = results.map((r) => {
  const pick = (k) => Number((r.out.match(new RegExp(`^# ${k} (\\d+)`, 'm')) ?? [])[1] ?? 0);
  return { pass: pick('pass'), fail: pick('fail') };
});
// the failures again at the very end, where a CI log is read first
for (const r of results)
  for (const m of r.out.matchAll(/^\s*not ok \d+ - (.*)$/gm))
    console.log(`failed in shard ${r.shard}: ${m[1]}`);
console.log(
  `\n${n} shards, ${files.length} files, ${summary.reduce((a, s) => a + s.pass, 0)} passed, ${summary.reduce((a, s) => a + s.fail, 0)} failed, in ${Math.round((Date.now() - started) / 1000)} s`,
);
// exitCode, not process.exit(): exiting at once cuts off what is still being written to a pipe, and a CI log then ends in the middle of a shard
process.exitCode = failed ? 1 : 0;
