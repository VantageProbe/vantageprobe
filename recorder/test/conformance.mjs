// The recorder conformance suite. Every case goes through the whole life of a test: recorded (or written by hand), its generated targets inspected, counted with
// ◎, run with ▶ and ▶▶ in a real recording session, saved and deployed through the control plane's own code, executed by the agent's own browser runner, and
// the evidence the agent reports is read back. A bug found by a case gets a minimal offline case in conformance/cases/regressions.mjs, so it stays fixed.
//
// Run: node recorder/test/conformance.mjs   (needs the control plane built: cd controlplane && npx tsc -p . ; Go; Playwright with Chromium in tests/; Node 22.18+)
//   CONFORMANCE_ONLY=shop     run only the cases whose id or area contains this
//   CONFORMANCE_OFFLINE=1     skip the cases that need the network (playwright-playground.com)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRepo, engineStarts, launch, runOnAgent, serveFixtures, unpackDeployed } from './conformance/harness.mjs';
import { evidence, lifecycle } from './conformance/lifecycle.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PG = process.env.PLAYGROUND_URL || 'https://playwright-playground.com';
const only = process.env.CONFORMANCE_ONLY;

let cases = [];
for (const f of fs.readdirSync(path.join(here, 'conformance', 'cases')).filter((x) => x.endsWith('.mjs')).sort())
  cases.push(...(await import(path.join(here, 'conformance', 'cases', f))).default);
if (only) cases = cases.filter((c) => c.id.includes(only) || c.area.includes(only));
const ids = new Set();
for (const c of cases) {
  if (ids.has(c.id)) throw new Error(`two cases are called ${c.id}`);
  ids.add(c.id);
}

const browser = await launch();
let online = process.env.CONFORMANCE_OFFLINE !== '1';
if (online) {
  try {
    const p = await browser.newPage();
    await p.goto(PG, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await p.close();
  } catch (e) {
    console.log(`conformance: ${PG} is not reachable (${String(e.message).split('\n')[0]}); the cases that need it are skipped`);
    online = false;
  }
}
const fixtures = await serveFixtures(path.join(here, 'conformance', 'fixtures'));
const env = { pg: PG, fx: fixtures.base, hits: fixtures.hits };
// a case run in another engine (Firefox, WebKit) is skipped where that browser cannot start (CI runners without its system libraries)
const engines = {};
for (const e of new Set(cases.map((c) => c.engine).filter(Boolean))) {
  engines[e] = await engineStarts(e);
  if (engines[e]) console.log(`conformance: ${e} cannot start here (${engines[e]}); the cases that run in it are skipped`);
}
const runnable = cases.filter((c) => (online || !c.network) && !(c.engine && engines[c.engine]));
const skipped = cases.length - runnable.length;

const repo = await createRepo();
const results = [];
for (const c of runnable) {
  const began = Date.now();
  process.stdout.write(`  ${c.id} … `);
  const r = await lifecycle(c, env, browser, repo);
  r.ms = Date.now() - began;
  results.push([c, r]);
  const failed = Object.entries(r.stages).filter(([, v]) => v !== 'ok');
  if (process.env.CONFORMANCE_VERBOSE && r.steps.length) console.log('\n' + r.steps.map((x, i) => `      ${i + 1}. ${x.action} ${JSON.stringify(x.targets ?? [])}${x.value ? ' = ' + JSON.stringify(x.value) : ''}${x.via ? ' via ' + JSON.stringify(x.via) : ''}`).join('\n'));
  console.log(failed.length ? `FAIL (${failed.map(([k]) => k).join(', ')})` : `ok (${r.steps.length} steps, ${(r.ms / 1000).toFixed(1)} s)`);
}
await browser.close();

// the deployed half: the agent's own runner on what was deployed
const deployable = results.filter(([, r]) => r.stages.save === 'ok');
let reports = {};
if (deployable.length) {
  const agentDir = await unpackDeployed(repo, `conformance: ${deployable.length} tests`);
  console.log(`\nrunning ${deployable.length} deployed specs on the agent runner …`);
  reports = await runOnAgent(
    agentDir,
    deployable.map(([c, r]) => ({ id: c.id, spec: `${c.id}.spec.ts`, target: r.url, env: c.agent?.env ?? {}, config: c.agent?.config ?? {} })),
  );
}
fixtures.close();

let bad = 0;
console.log('\nconformance:');
for (const [c, r] of results) {
  const problems = Object.entries(r.stages).filter(([, v]) => v !== 'ok').map(([k, v]) => `${k}: ${v.replace(/^FAIL /, '')}`);
  if (r.stages.save === 'ok') problems.push(...evidence(c, r, reports[c.id], env).map((p) => `agent: ${p}`));
  if (problems.length) bad++;
  console.log(`  ${problems.length ? 'FAIL' : 'ok  '} ${c.area} / ${c.id}${r.notes.length ? `   [${r.notes.join('; ')}]` : ''}`);
  for (const p of problems) console.log(`         ${p}`);
}
console.log(`\nconformance: ${results.length - bad} of ${results.length} cases pass${skipped ? `, ${skipped} skipped (offline, or a browser engine that cannot start here)` : ''}`);
process.exit(bad ? 1 : 0);
