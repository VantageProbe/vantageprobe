#!/usr/bin/env node
// Measures how many results per second the control plane accepts, over real HTTP, with agents leasing jobs and posting results the way
// the Go agent does (including alert evaluation on every result).
//
//   createdb vantageprobe_bench
//   cd controlplane && npx tsc -p . && cd ..
//   DATABASE_URL=postgresql://user:pw@localhost/vantageprobe_bench node deploy/ingest-bench.mjs --agents 200 --seconds 20
//   add --requests 500 to send browser-style results that each carry 500 network requests,
//   --replicas 3 starts three real control plane processes on the same database and spreads the agents across them,
//   and --batch 20 to have agents that run 20 checks at a time: they ask for up to 20 jobs, and send the results together, compressed.
//   --one-by-one makes them ask for one job at a time, as older agents do
//
// It writes fake agents, checks and results to the database it is given, so it refuses any database whose name does not contain "bench"
// or "scale". The agents are simulated in this process: it measures the control plane and Postgres, not agent hardware.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'controlplane');
const require = createRequire(path.join(root, 'package.json'));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? Number(process.argv[i + 1]) : d; };
const AGENTS = arg('agents', 100), SECONDS = arg('seconds', 15), CHECKS = arg('checks', 300), POOL = arg('pool', 20), FAIL = arg('fail-pct', 3), REQS = arg('requests', 0), BATCH = arg('batch', 1), REPLICAS = arg('replicas', 0);
const ONE = process.argv.includes('--one-by-one');
const ROLE = process.argv.includes('--role') ? process.argv[process.argv.indexOf('--role') + 1] : 'main';
const url = process.env.DATABASE_URL;
if (!url) { console.error('set DATABASE_URL to a scratch database'); process.exit(2); }
if (!/bench|scale/i.test(new URL(url).pathname)) { console.error('refusing: the database name must contain "bench" or "scale"'); process.exit(2); }

Object.assign(process.env, { ADMIN_PASSWORD: 'bench-password-1', SECRETS_KEY: 'ab'.repeat(32), ARTIFACT_DIR: '/tmp/vantageprobe-bench-art', TESTS_REPO_DIR: '/tmp/vantageprobe-bench-tests', PUBLIC_URL: 'http://127.0.0.1', DB_POOL_MAX: String(POOL), AGENT_RATE_PER_MIN: '0', MAX_REQUESTS_PER_RUN: '3000' });
const { connect, migrate } = require(path.join(root, 'dist/src/db.js'));
const { loadConfig } = require(path.join(root, 'dist/src/config.js'));
const { buildApp } = require(path.join(root, 'dist/src/app.js'));
const { Listener } = require(path.join(root, 'dist/src/listener.js'));
const { JobWake } = require(path.join(root, 'dist/src/wake.js'));
const { systemDns } = require(path.join(root, 'dist/src/ipinfo.js'));


// ---- client role: simulated agents in their own process, so the control plane's CPU is measured on its own ----
if (ROLE === 'client') {
  const bases = process.argv[process.argv.indexOf('--base') + 1].split(','), from = arg('from', 0), to = arg('to', AGENTS), until = arg('until', 0);
  const tokens2 = Array.from({ length: AGENTS }, (_, i) => `syn_bench_${i}_${'x'.repeat(24)}`);
  const L = { lease: [], post: [] }; let ok = 0, bad = 0; const E = {};
  const dbc = connect(url, 4);
  // by number, as the tokens are: an agent asks for the jobs queued under its own id
  const aid = (await dbc.query(`SELECT id FROM agents WHERE name LIKE 'ib-%' ORDER BY substr(name, 4)::int`)).rows.map((r) => r.id);
  const cid = (await dbc.query(`SELECT id FROM checks WHERE slug LIKE 'ib-%'`)).rows.map((r) => r.id);
  const note = (k) => { E[k] = (E[k] ?? 0) + 1; };
  const zlib = await import('node:zlib');
  const mkBody = (job) => { const failed = Math.random() * 100 < FAIL; return { job_id: job.job_id, status: failed ? 'failed' : 'passed', started_at: new Date().toISOString(), duration_ms: 120 + Math.floor(Math.random() * 300), error: failed ? 'connect: connection refused' : undefined,
    steps: { dns: 12, connect: 30, tls: 40, ttfb: 90, download: 20 }, data: { status_code: failed ? 0 : 200, bytes: 18000 },
    ...(REQS ? { requests: Array.from({ length: REQS }, (_, q) => ({ url: `https://cdn${q % 7}.example.com/asset/${q}.js`, method: 'GET', status: 200, resourceType: 'script', startMs: q * 3, dnsMs: 1, connectMs: 2, sslMs: 3, waitMs: 20, receiveMs: 5, totalMs: 31, bytes: 1200 + q, step: 'Open' })) } : {}) }; };
  // Stands in for the scheduler: queues what the agents want in one statement for all of them, like a scheduling round does.
  let wanted = []; let queueing = false;
  const queued = (rows) => new Promise((done, fail) => { wanted.push({ rows, done, fail }); if (!queueing) void queueAll(); });
  async function queueAll() {
    queueing = true;
    while (wanted.length) {
      const now = wanted; wanted = []; const rows = now.flatMap((w) => w.rows);
      try { await dbc.query(`INSERT INTO jobs (check_id, agent_id) SELECT * FROM unnest($1::uuid[], $2::uuid[]) ON CONFLICT DO NOTHING`, [rows.map((r) => r[0]), rows.map((r) => r[1])]); for (const w of now) w.done(); } catch (e) { for (const w of now) w.fail(e); }
    }
    queueing = false;
  }
  async function w(i) {
    const base = bases[i % bases.length];   // agents are spread over the control plane replicas
    let one = ONE;
    const h = { authorization: `Bearer ${tokens2[i]}`, 'content-type': 'application/json' }; let n = 0;
    while (Date.now() < until) {
      const jobs = [];
      await queued(Array.from({ length: BATCH }, () => [cid[(i * 7 + n++) % cid.length], aid[i]]));
      while (jobs.length < BATCH) {
        const t = process.hrtime.bigint();
        const r = await (one ? fetch(`${base}/jobs/next?wait=0`, { headers: h }) : fetch(`${base}/jobs/next`, { method: 'POST', headers: h, body: JSON.stringify({ room: { check: BATCH - jobs.length } }) })); L.lease.push(Number(process.hrtime.bigint() - t) / 1e6);
        if (r.status === 404 && !one) { one = true; continue; } // a control plane from before that hands out one at a time
        if (r.status !== 200) { if (r.status !== 204) { bad++; note('lease' + r.status); } break; }
        const got = await r.json(); jobs.push(...(got.jobs ?? [got]));
      }
      if (!jobs.length) continue;
      if (BATCH > 1) {
        const raw = Buffer.from(JSON.stringify({ results: jobs.map(mkBody) })); const z = zlib.gzipSync(raw);
        const t = process.hrtime.bigint();
        const p = await fetch(`${base}/results/batch`, { method: 'POST', headers: { ...h, 'content-encoding': 'gzip' }, body: z }); L.post.push(Number(process.hrtime.bigint() - t) / 1e6);
        if (p.status !== 200) { bad += jobs.length; note('batch' + p.status); continue; }
        for (const o of (await p.json()).results) { if (o.status === 'ok') ok++; else { bad++; note('item-' + o.status + ' ' + (o.error || '')); } }
      } else {
        for (const job of jobs) {
          const t = process.hrtime.bigint();
          const p = await fetch(`${base}/results`, { method: 'POST', headers: h, body: JSON.stringify(mkBody(job)) }); L.post.push(Number(process.hrtime.bigint() - t) / 1e6);
          if (p.status === 200) ok++; else { bad++; note('post' + p.status + ' ' + (await p.text()).slice(0, 60)); }
        }
      }
    }
  }
  await Promise.all(Array.from({ length: to - from }, (_, k) => w(from + k)));
  await dbc.end();
  process.stdout.write(JSON.stringify({ ok, bad, E, lease: L.lease, post: L.post }));
  process.exit(0);
}
const cfg = loadConfig(); cfg.databaseUrl = url;
const db = connect(url, POOL); await migrate(db);
const org = (await db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
await db.query('DELETE FROM jobs'); await db.query('DELETE FROM agents WHERE name LIKE $1', ['ib-%']); await db.query('DELETE FROM checks WHERE slug LIKE $1', ['ib-%']);
const tokens = Array.from({ length: AGENTS }, (_, i) => `syn_bench_${i}_${'x'.repeat(24)}`);
for (let i = 0; i < AGENTS; i++) await db.query(`INSERT INTO agents (name, site, token_hash, last_seen, org_id) VALUES ($1,$2,$3,now(),$4)`, [`ib-${i}`, `site-${i % 50}`, sha(tokens[i]), org]);
for (let i = 0; i < CHECKS; i++) await db.query(`INSERT INTO checks (slug, name, type, target, interval_seconds, timeout_seconds, org_id, all_agents) VALUES ($1,$1,'http',$2,60,30,$3,false)`, [`ib-${i}`, `https://example.com/${i}`, org]);
const ch = (await db.query(`INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('ib-hook','webhook','http://127.0.0.1:9/',$1) ON CONFLICT (name) DO UPDATE SET url = EXCLUDED.url RETURNING id`, [org])).rows[0].id;
await db.query(`DELETE FROM alert_rules WHERE name = 'ib-rule'`);
await db.query(`INSERT INTO alert_rules (name, kind, threshold, consecutive, channel_id, org_id) VALUES ('ib-rule','consecutive_failures',0,3,$1,$2)`, [ch, org]);

let stopServers = async () => {}; let base;
if (REPLICAS > 0) {
  // Real control plane processes (the same server.js a deployment runs), one per replica, all on this database: the throughput of the system, not of one process.
  const { spawn: sp } = await import('node:child_process');
  const procs = []; const bases = [];
  for (let r = 0; r < REPLICAS; r++) {
    const port = 18400 + r;
    const c = sp(process.execPath, [path.join(root, 'dist/src/server.js')], { env: { ...process.env, PORT: String(port), DATABASE_URL: url, DB_POOL_MAX: String(POOL), LOG_LEVEL: 'error' }, stdio: ['ignore', 'ignore', 'inherit'] });
    procs.push(c); bases.push(`http://127.0.0.1:${port}/api/v1/agent`);
  }
  for (const b of bases) { for (let i = 0; ; i++) { try { if ((await fetch(b.replace('/api/v1/agent', '/readyz'))).ok) break; } catch { /* starting */ } if (i > 100) throw new Error('a replica did not start'); await new Promise((r) => setTimeout(r, 200)); } }
  base = bases.join(',');
  stopServers = async () => { for (const c of procs) c.kill('SIGTERM'); await new Promise((r) => setTimeout(r, 500)); };
  var line = { stop() {} }; var app = { close: async () => {} };
} else {
  var line = new Listener(url);
  var app = buildApp({ db, cfg, dns: systemDns, fetch: async () => new Response('ok'), wake: new JobWake(line) });
  line.start();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}/api/v1/agent`;
}

const t0 = Date.now(); const until = t0 + SECONDS * 1000;
const { spawn } = await import('node:child_process');
const procs = arg('clients', 2);
const outs = await Promise.all(Array.from({ length: procs }, (_, k) => new Promise((resolve) => {
  const from = Math.floor(AGENTS * k / procs), to = Math.floor(AGENTS * (k + 1) / procs);
  const c = spawn(process.execPath, [process.argv[1], '--role', 'client', '--base', base, '--from', from, '--to', to, '--until', until, '--agents', AGENTS, '--fail-pct', FAIL, '--checks', CHECKS, '--requests', REQS, '--batch', BATCH, ...(ONE ? ['--one-by-one'] : [])], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = ''; c.stdout.on('data', (d) => { buf += d; }); c.on('close', () => resolve(JSON.parse(buf || '{"ok":0,"bad":0,"E":{},"lease":[],"post":[]}')));
})));
const secs = (Date.now() - t0) / 1000;
const done = outs.reduce((a, o) => a + o.ok, 0), errors = outs.reduce((a, o) => a + o.bad, 0);
const lat = { lease: outs.flatMap((o) => o.lease), post: outs.flatMap((o) => o.post) };
const errs = {}; for (const o of outs) for (const [k, v] of Object.entries(o.E)) errs[k] = (errs[k] ?? 0) + v;
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
console.log(`\n${AGENTS} simulated agents in ${procs} client processes, ${CHECKS} checks, database pool ${POOL}, ${FAIL}% of results failing, ${SECONDS} s${BATCH > 1 ? `, ${BATCH} checks at a time` : ''}${ONE ? ', jobs asked for one by one' : ''}`);
console.log(`results accepted: ${done}  (${(done / secs).toFixed(0)} per second)   errors: ${errors}`);
console.log(`result POST latency   p50 ${pct(lat.post, 0.5).toFixed(1)} ms   p95 ${pct(lat.post, 0.95).toFixed(1)} ms   p99 ${pct(lat.post, 0.99).toFixed(1)} ms`);
console.log(`job lease latency     p50 ${pct(lat.lease, 0.5).toFixed(1)} ms   p95 ${pct(lat.lease, 0.95).toFixed(1)} ms   p99 ${pct(lat.lease, 0.99).toFixed(1)} ms`);
if (Object.keys(errs).length) console.log('error detail:', errs);
console.log(REPLICAS > 0 ? `(${REPLICAS} control plane process${REPLICAS > 1 ? 'es' : ''} on this machine, all sharing Postgres, which runs here too: results per second is what they sustain together on this machine)` : '(the control plane runs as one process in this script: results per second is what ONE replica sustains on this machine, alongside Postgres)');
line.stop(); await app.close(); await stopServers(); await db.end();
