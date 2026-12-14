#!/usr/bin/env node
// VantageProbe CLI: checks as code and CI mode. No dependencies; needs Node 18+.
//
//   vantageprobe export  [-f vantageprobe.json]          write the team's checks, variables and environments to a file
//   vantageprobe diff    [-f vantageprobe.json]          show what apply would change (exit 1 if there is drift with --exit-code)
//   vantageprobe apply   [-f vantageprobe.json] [--prune] create and update to match the file (--prune also deletes what the file lacks)
//   vantageprobe run     [slug ...] [--tag t] [--timeout 300]   run checks now, wait for results, exit 1 if any failed (CI)
//   vantageprobe deploy-tests <dir>                  upload a tests folder and deploy it
//   vantageprobe change --title "deploy v1.4.2" [--kind deploy|config|incident|other] [--tag t | --group g | --check slug] [--link url] [--at time]
//                                                record a change: it is drawn on charts, attached to alerts and gated
//                                                (--gate waits for its release gate, as below)
//   vantageprobe gate <change-id> [--before 60] [--after 30] [--min-runs 5] [--timeout s]
//                                                release gate: wait until the runs after the change are judged against the runs
//                                                before it; exit 0 if no check got worse, 1 if one did, 3 if there were too few runs
//
// Connection: VANTAGEPROBE_URL and VANTAGEPROBE_TOKEN (an API token), or --url and --token.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const bool = (n) => { const i = args.indexOf(n); if (i < 0) return false; args.splice(i, 1); return true; };
const cmd = args.shift();
const file = flag('-f', flag('--file', 'vantageprobe.json'));
const base = (flag('--url', process.env.VANTAGEPROBE_URL) || '').replace(/\/+$/, '');
const token = flag('--token', process.env.VANTAGEPROBE_TOKEN);
const prune = bool('--prune'), exitCode = bool('--exit-code'), json = bool('--json');
const tag = flag('--tag'), timeout = Number(flag('--timeout', '300'));

const die = (msg, code = 2) => { console.error(`vantageprobe: ${msg}`); process.exit(code); };
const out = (s = '') => console.log(s);
if (!cmd || cmd === 'help' || cmd === '--help') { out(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n')); process.exit(cmd ? 0 : 2); }
if (!base || !token) die('set VANTAGEPROBE_URL and VANTAGEPROBE_TOKEN (or pass --url and --token)');

async function call(method, p, body, raw) {
  let res;
  try { res = await fetch(`${base}/api/v1/org${p}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined }); }
  catch (e) { die(`cannot reach ${base}: ${e.cause?.code ?? e.message}`); }
  if (res.status === 204) return null;
  const text = await res.text(); let data; try { data = text ? JSON.parse(text) : null; } catch { data = { error: text.slice(0, 200) }; }
  if (!res.ok && !raw) die(`${method} ${p}: ${res.status} ${data?.error ?? ''}`.trim());
  return raw ? { status: res.status, data } : data;
}

const KEEP = ['name', 'slug', 'type', 'target', 'interval_seconds', 'timeout_seconds', 'enabled', 'group', 'tags', 'environment', 'config', 'all_agents', 'sites'];
const clean = (c) => Object.fromEntries(KEEP.filter((k) => c[k] !== undefined && c[k] !== null && !(Array.isArray(c[k]) && !c[k].length) && !(k === 'config' && !Object.keys(c[k]).length)).map((k) => [k, c[k]]));

async function remote() {
  const list = (await call('GET', '/checks')).checks;
  const checks = [];
  for (const c of list) {
    const full = await call('GET', `/checks/${c.id}?format=source`);
    checks.push({ id: c.id, ...clean({ ...full, sites: full.all_agents ? undefined : full.sites }) });
  }
  const v = await call('GET', '/variables');
  const variables = {};
  for (const x of v.variables) variables[x.name] = { default: x.default, ...x.overrides };
  return { environments: v.environments.map((e) => e.name), variables, checks };
}

const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(v) { if (Array.isArray(v)) return v.map(sortKeys); if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])); return v; }
// What the file says, with the defaults the server fills in, so an unchanged check is not reported as changed.
const norm = (c) => ({ enabled: true, timeout_seconds: 60, tags: [], ...c, tags: [...(c.tags ?? [])].map((t) => String(t).toLowerCase()).sort(), config: c.config ?? {} });

function plan(local, live) {
  const ops = [];
  for (const e of local.environments ?? []) if (!live.environments.includes(e)) ops.push({ op: 'create', kind: 'environment', name: e });
  const liveBySlug = new Map(live.checks.map((c) => [c.slug, c]));
  const localSlugs = new Set();
  for (const c of local.checks ?? []) {
    if (!c.slug) die(`a check in ${file} has no "slug"`);
    localSlugs.add(c.slug);
    const cur = liveBySlug.get(c.slug);
    if (!cur) { ops.push({ op: 'create', kind: 'check', name: c.slug, body: c }); continue; }
    const a = norm(clean({ ...cur, id: undefined })), b = norm(clean(c));
    const fields = Object.keys({ ...a, ...b }).filter((k) => !same(a[k], b[k]));
    // fields the file leaves out are not managed, so they are not drift
    const managed = fields.filter((k) => k in c || (k === 'tags' && c.tags) || k === 'config' && c.config);
    if (managed.length) ops.push({ op: 'update', kind: 'check', name: c.slug, id: cur.id, body: c, fields: managed });
  }
  if (prune) for (const c of live.checks) if (!localSlugs.has(c.slug)) ops.push({ op: 'delete', kind: 'check', name: c.slug, id: c.id });
  for (const [name, vals] of Object.entries(local.variables ?? {})) {
    const cur = live.variables[name];
    for (const [env, value] of Object.entries(vals)) if (!cur || cur[env] !== value) ops.push({ op: cur && env in cur ? 'update' : 'create', kind: 'variable', name: env === 'default' ? name : `${name} [${env}]`, var: name, env, value });
    if (cur) for (const env of Object.keys(cur)) if (prune && !(env in vals)) ops.push({ op: 'delete', kind: 'variable', name: env === 'default' ? name : `${name} [${env}]`, var: name, env });
  }
  if (prune) {
    for (const name of Object.keys(live.variables)) if (!(name in (local.variables ?? {}))) ops.push({ op: 'delete', kind: 'variable', name, var: name, env: 'default' });
    for (const e of live.environments) if (!(local.environments ?? []).includes(e)) ops.push({ op: 'delete', kind: 'environment', name: e });
  }
  const order = { environment: 0, variable: 1, check: 2 };
  return ops.sort((x, y) => (x.op === 'delete') - (y.op === 'delete') || order[x.kind] - order[y.kind]);
}

const show = (ops) => { for (const o of ops) out(`${{ create: '+', update: '~', delete: '-' }[o.op]} ${o.kind} ${o.name}${o.fields ? `  (${o.fields.join(', ')})` : ''}`); };
const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { die(`cannot read ${file}: ${e.message}`); } };

async function apply(ops) {
  for (const o of ops) {
    if (o.kind === 'environment') { if (o.op === 'create') await call('POST', '/environments', { name: o.name }); else await call('DELETE', `/environments/${encodeURIComponent(o.name)}`); }
    else if (o.kind === 'variable') {
      const env = o.env === 'default' ? undefined : o.env;
      if (o.op === 'delete') await call('DELETE', `/variables/${o.var}${env ? `?environment=${encodeURIComponent(env)}` : ''}`);
      else await call('PUT', `/variables/${o.var}`, { value: o.value, ...(env ? { environment: env } : {}) });
    } else if (o.op === 'create') await call('POST', '/checks', o.body);
    else if (o.op === 'update') await call('PUT', `/checks/${o.id}`, o.body);
    else await call('DELETE', `/checks/${o.id}`);
    out(`  done: ${o.op} ${o.kind} ${o.name}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runChecks(slugs) {
  const all = (await call('GET', '/checks')).checks;
  const pick = all.filter((c) => (!slugs.length || slugs.includes(c.slug)) && (!tag || (c.tags ?? []).includes(tag)) && c.enabled);
  for (const s of slugs) if (!all.some((c) => c.slug === s)) die(`no check "${s}"`);
  if (!pick.length) die('no enabled checks match');
  const started = new Date(Date.now() - 1000).toISOString();
  for (const c of pick) await call('POST', `/checks/${c.id}/run`);
  out(`Running ${pick.length} check${pick.length === 1 ? '' : 's'}…`);
  const deadline = Date.now() + timeout * 1000; const seen = new Map(); const stable = new Map();
  while (Date.now() < deadline) {
    await sleep(2000);
    for (const c of pick) {
      const r = (await call('GET', `/checks/${c.id}/results?from=${encodeURIComponent(started)}&to=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}&limit=100`)).results;
      stable.set(c.id, r.length === (seen.get(c.id) ?? -1) && r.length > 0 ? (stable.get(c.id) ?? 0) + 1 : 0); seen.set(c.id, r.length); c.results = r;
    }
    if (pick.every((c) => (stable.get(c.id) ?? 0) >= 2)) break;   // every check has reported and nothing new arrived for two polls
  }
  let failed = 0, silent = 0;
  for (const c of pick) {
    const r = c.results ?? [];
    if (!r.length) { silent++; out(`? ${c.slug}: no result before the timeout`); continue; }
    const bad = r.filter((x) => x.status !== 'passed'); failed += bad.length ? 1 : 0;
    out(`${bad.length ? '✗' : '✓'} ${c.slug}: ${r.length - bad.length}/${r.length} agents passed${bad.length ? ` (${bad.map((x) => `${x.agent}: ${x.error ?? 'failed'}`).join('; ')})` : ''}`);
  }
  if (json) out(JSON.stringify(pick.map((c) => ({ slug: c.slug, results: c.results ?? [] })), null, 1));
  process.exit(failed || silent ? 1 : 0);
}

const explicitTimeout = process.argv.includes('--timeout');
async function gate(given) {
  const opts = [['before', '--before'], ['after', '--after'], ['min_runs', '--min-runs']].map(([k, n]) => [k, flag(n)]);
  const every = Math.max(1, Number(flag('--every', '30'))) * 1000;
  const id = given ?? args.find((a) => !a.startsWith('-'));
  if (!id) die('usage: vantageprobe gate <change-id> [--before 60] [--after 30] [--min-runs 5]');
  const q = new URLSearchParams();
  for (const [k, v] of opts) if (v !== undefined) q.set(k, v);
  let g = await call('GET', `/changes/${encodeURIComponent(id)}/gate?${q}`);
  const after = g.window.options.afterMin;
  // Long enough to see the whole window after the change, plus slack for the last runs to report.
  const deadline = Date.now() + (explicitTimeout ? timeout : Math.max(60, (Date.parse(g.change.ts) + after * 60000 - Date.now()) / 1000 + 600)) * 1000;
  let last = '';
  while (g.status === 'pending' && Date.now() < deadline) {
    if (g.summary !== last) { out(`… ${g.summary}`); last = g.summary; }
    await sleep(every);
    g = await call('GET', `/changes/${encodeURIComponent(id)}/gate?${q}`);
  }
  const mark = { pass: '✓', fail: '✗', pending: '?', inconclusive: '?' }[g.status];
  out(`${mark} ${g.change.title}: ${g.status === 'pending' ? 'still watching when the timeout ran out. ' : ''}${g.summary}`);
  for (const c of g.checks) if (c.verdict === 'regressed' || c.verdict === 'improved') out(`  ${c.verdict === 'regressed' ? '✗' : '↑'} ${c.slug}: ${c.reasons.join(' ')}`);
  out(`  ${base}/changes/${g.change.id}`);
  if (json) out(JSON.stringify(g, null, 1));
  process.exit(g.status === 'pass' ? 0 : g.status === 'fail' ? 1 : 3);
}

async function deployTests(dir) {
  if (!dir || !fs.existsSync(dir)) die('usage: vantageprobe deploy-tests <dir>');
  const files = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === 'node_modules' || e.name.startsWith('.')) continue; const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(dir);
  for (const f of files) { const rel = path.relative(dir, f).split(path.sep).join('/'); await call('PUT', '/tests/file', { path: rel, content: fs.readFileSync(f, 'utf8') }); out(`  uploaded ${rel}`); }
  const r = await call('POST', '/tests/deploy', { message: `Deploy ${files.length} file(s) from CI` });
  out(`Deployed${r?.commit ? ` as ${String(r.commit).slice(0, 8)}` : ''}.`);
}

switch (cmd) {
  case 'export': {
    const live = await remote();
    const doc = { environments: live.environments, variables: live.variables, checks: live.checks.map(({ id, ...c }) => c) };
    fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n'); out(`Wrote ${live.checks.length} checks, ${Object.keys(live.variables).length} variables to ${file}`); break;
  }
  case 'diff': case 'plan': {
    const ops = plan(load(), await remote());
    if (!ops.length) out('No changes. The team matches the file.'); else show(ops);
    process.exit(exitCode && ops.length ? 1 : 0);
  }
  case 'apply': {
    const ops = plan(load(), await remote());
    if (!ops.length) { out('No changes. The team matches the file.'); break; }
    show(ops); out(); await apply(ops); out(`Applied ${ops.length} change${ops.length === 1 ? '' : 's'}.`); break;
  }
  case 'run': await runChecks(args.filter((a) => !a.startsWith('-'))); break;
  case 'change': {
    const f = (n) => flag(n) || undefined;
    const wantGate = bool('--gate');
    const r = await call('POST', '/changes', { title: f('--title'), kind: f('--kind') || 'deploy', tag, group: f('--group'), check: f('--check'), url: f('--link'), detail: f('--detail'), ts: f('--at') });
    out(`Recorded change ${r.id}.`);
    if (wantGate) await gate(r.id);
    break;
  }
  case 'gate': await gate(); break;
  case 'deploy-tests': await deployTests(args[0]); break;
  default: die(`unknown command "${cmd}" (try: export, diff, apply, run, deploy-tests, change, gate)`);
}
