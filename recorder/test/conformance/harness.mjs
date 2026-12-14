// The pieces the conformance suite is made of: the recorder as a person drives it, a real recording session (the process the app runs on an agent), the
// control plane's own save and deploy code, and the agent's own browser runner. Nothing here is a stand-in for the thing being tested.
import { createRequire } from 'node:module';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.resolve(here, '..', '..', '..');
export const testsDir = path.join(root, 'tests');
const require = createRequire(import.meta.url);
const pw = require(process.env.PLAYWRIGHT_PATH || path.join(testsDir, 'node_modules', 'playwright'));
export const { chromium } = pw;
/** Whether another engine (firefox, webkit) can start on this machine: installed, with its system libraries. A case that needs one that cannot is skipped and says why. */
export async function engineStarts(name) {
  try {
    await (await pw[name].launch()).close();
    return null;
  } catch (e) {
    return String(e.message).split('\n')[0].slice(0, 160);
  }
}
export const runtime = await import(path.join(testsDir, 'vantageprobe-steps.ts'));
export const cp = {
  ...(await import(path.join(root, 'controlplane', 'dist', 'src', 'builder.js'))),
  ...(await import(path.join(root, 'controlplane', 'dist', 'src', 'testrepo.js'))),
};

const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const coreJs = read('recorder', 'core.js');
const watchJs = read('recorder', 'watch.js');
// the page-side glue the agent injects beside the watcher: taken from the agent's own file, so the two cannot drift apart
const glueJs = Function('return ' + /const glue = (`[\s\S]*?`);\s*\/\/ <\/page-glue>/.exec(read('agent', 'record.mjs'))[1])();

// how the agent names the frame a step happened in: its own function, taken from its own file
const frameChain = Function('return ' + /const frameChain = (async function[\s\S]*?\n\});\n\/\/ <\/frame-chain>/.exec(read('agent', 'record.mjs'))[1])();

// how the agent finds the frame under a point of the picture: its own function, taken from its own file
export const frameAt = Function('return ' + /const frameAt = (async function[\s\S]*?\n\});\n\/\/ <\/frame-at>/.exec(read('agent', 'record.mjs'))[1])();

export const scripts = `${coreJs}\n${watchJs}\n`;
export const chromePath = process.env.CHROMIUM_PATH || process.env.MONITOR_CHROME_PATH;
export const launch = () => chromium.launch(chromePath ? { executablePath: chromePath, args: ['--no-sandbox'] } : {});
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A tiny web server for the offline fixtures: /<name> serves fixtures/<name>.html, and a few endpoints the fixtures use. */
export async function serveFixtures(dir) {
  const hits = [];
  const srv = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x');
    if (u.pathname === '/hit') {
      hits.push(u.searchParams.get('v'));
      return r.end('ok');
    }
    if (u.pathname === '/slow') return setTimeout(() => r.end('slow'), Number(u.searchParams.get('ms')) || 800);
    const f = path.join(dir, u.pathname.replace(/^\//, '').replace(/[^\w.-]/g, '') + (u.pathname.includes('.') ? '' : '.html'));
    if (!fs.existsSync(f)) {
      r.statusCode = 404;
      return r.end('not found');
    }
    r.setHeader('content-type', f.endsWith('.html') ? 'text/html' : 'application/octet-stream');
    r.end(fs.readFileSync(f));
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { base: `http://127.0.0.1:${srv.address().port}`, hits, close: () => srv.close() };
}

/**
 * The recorder as the app runs it in a page: the same watcher and glue, with real mouse and keyboard events (so they are trusted, as a person's are).
 * Returns what a person can do, and the steps recorded so far.
 */
export async function startRecorder(browser, { viewport = { width: 1200, height: 900 } } = {}) {
  const context = await browser.newContext({ viewport });
  const steps = [];
  await context.exposeBinding('__vantageprobeStep', async (source, st) => {
    if (source.frame !== source.page.mainFrame()) {
      const chain = await frameChain(source.frame);
      if (!chain) return;
      for (const f of ['targets', 'via', 'to']) if (Array.isArray(st[f])) st[f] = st[f].map((t) => `${chain.join(' >>> ')} >>> ${t}`);
    }
    steps.push(st);
  });
  await context.exposeBinding('__vantageprobeChoice', () => undefined);
  await context.addInitScript({ content: `${scripts};${glueJs}` });
  const page = await context.newPage();
  // a link that opens a new tab is followed in this one, as the agent's session does
  context.on('page', async (popup) => {
    if (popup === page) return;
    try {
      await popup.waitForLoadState('domcontentloaded', { timeout: 10000 });
      const to = popup.url();
      await popup.close();
      if (/^https?:/i.test(to)) await page.goto(to, { waitUntil: 'domcontentloaded' });
    } catch {
      /* the popup went away */
    }
  });
  page.on('dialog', (d) => d.accept().catch(() => undefined));
  const centre = async (loc) => {
    const b = await loc.first().boundingBox();
    if (!b) throw new Error('nothing to point at');
    return [b.x + b.width / 2, b.y + b.height / 2];
  };
  const r = {
    page,
    context,
    steps,
    async goto(url) {
      steps.push({ action: 'goto', name: 'Open the page', value: url });
      await page.goto(url, { waitUntil: 'domcontentloaded' });
    },
    async settle(ms = 1300) {
      await page.waitForTimeout(ms); // typed text is recorded after a pause
    },
    /** Choose an option of a native drop-down the way the app does: the page is told which one. */
    async chooseNative(select, label) {
      const [x, y] = await centre(select);
      await select.click();
      await page.evaluate(([px, py, l]) => window.__vantageprobePick && window.__vantageprobePick(px, py, l), [x, y, label]);
    },
    /** The "Add a check" click on an element. */
    async check(kind, loc) {
      const [x, y] = await centre(loc);
      // in the frame under the point, as the agent does
      const at = await frameAt(page, x, y);
      await at.frame.evaluate(([what, px, py]) => window.__vantageprobeAssert(what, px, py), [kind, at.x, at.y]);
    },
    /** The Hover mode: the pointer is put on the element, and the step is added. */
    async hover(loc) {
      const [x, y] = await centre(loc);
      // the element is read where it is in the picture, then the pointer goes there (the page may move things once it does)
      await page.evaluate(([px, py]) => window.__vantageprobeAssert('hover', px, py), [x, y]);
      await page.mouse.move(x, y);
    },
    async checkUrl() {
      await page.evaluate(() => window.__vantageprobeAssert('url', 0, 0));
    },
    /** A real file on disk to choose in a file picker. */
    file(name, body = 'x') {
      const f = path.join(tmp('conf-file-'), name);
      fs.writeFileSync(f, body);
      return f;
    },
    close: () => context.close(),
  };
  return r;
}

/** A recording session as the agent runs it: record.mjs, spoken to over its standard input and output, as the control plane relays it. */
export class Session {
  static async start(url, { width = 1200, height = 900, cwd, env: extraEnv = {} } = {}) {
    const dir = tmp('conf-session-');
    fs.writeFileSync(path.join(dir, 'watch.js'), scripts);
    fs.copyFileSync(path.join(testsDir, 'vantageprobe-steps.ts'), path.join(dir, 'vantageprobe-steps.ts'));
    fs.symlinkSync(path.join(testsDir, 'node_modules'), path.join(dir, 'node_modules'));
    const child = spawn(process.execPath, [path.join(root, 'agent', 'record.mjs'), url, String(width), String(height), path.join(dir, 'watch.js')], {
      env: { ...process.env, ...extraEnv, VANTAGEPROBE_TESTS_DIR: testsDir, VANTAGEPROBE_RUNTIME_DIR: dir, ...(chromePath ? { MONITOR_CHROME_PATH: chromePath } : {}) },
      stdio: ['pipe', 'pipe', 'inherit'],
      ...(cwd ? { cwd } : {}),
    });
    const s = new Session(child, dir);
    await s.until((m) => m.t === 'ready' || m.t === 'error', 60000);
    if (s.errors.length) throw new Error(`the session could not start: ${s.errors[0]}`);
    return s;
  }
  constructor(child, dir) {
    this.child = child;
    this.dir = dir;
    this.msgs = [];
    this.errors = [];
    this.waiters = [];
    this.n = 0;
    this.flushId = 0;
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      let m;
      try {
        m = JSON.parse(l);
      } catch {
        return;
      }
      if (m.t === 'frame') return;
      if (m.t === 'error') this.errors.push(m.message);
      this.msgs.push(m);
      for (const w of [...this.waiters]) if (w.pred(m)) w.ok(m);
    });
    child.on('exit', () => {
      for (const w of this.waiters) w.ok(null);
    });
  }
  until(pred, ms = 60000) {
    const old = this.msgs.find(pred);
    if (old) return Promise.resolve(old);
    return new Promise((ok, no) => {
      const t = setTimeout(() => no(new Error('the session did not answer in time')), ms);
      const w = { pred, ok: (m) => (clearTimeout(t), this.waiters.splice(this.waiters.indexOf(w), 1), ok(m)) };
      this.waiters.push(w);
    });
  }
  send(o) {
    this.child.stdin.write(JSON.stringify(o) + '\n');
  }
  /** Run steps in the session's browser, as ▶ and ▶▶ do. Returns how each step went, and how the run ended. */
  async run(steps, { from = 0, to, fresh = false, timeout = 120000 } = {}) {
    const run = ++this.n;
    const body = cp.validateSteps(JSON.parse(JSON.stringify(steps)));
    this.send({ t: 'run', run, steps: body, from, to: to ?? body.length - 1, ...(fresh ? { fresh: true } : {}) });
    const done = await this.until((m) => m.t === 'result' && m.result.k === 'done' && m.result.run === run, timeout);
    const per = {};
    for (const m of this.msgs) if (m.t === 'result' && m.result.k === 'step' && m.result.run === run) per[m.result.i] = m.result; // the last word on each step
    return { ok: done.result.ok, error: done.result.error, steps: per };
  }
  /** ◎: what each target finds on the page as it stands. */
  async probe(targets, { hidden = false, box = false } = {}) {
    const n = ++this.n;
    this.send({ t: 'probe', n, targets, hidden, box });
    const m = await this.until((x) => x.t === 'result' && x.result.k === 'probe' && x.result.n === n, 60000);
    return m.result.rows;
  }
  // ---- what a person does in the picture, sent the way the control plane sends it: real mouse and keyboard events at the place the element is ----
  /** What the recording has produced so far. */
  get recorded() {
    return this.msgs.filter((m) => m.t === 'step').map((m) => m.step);
  }
  /** Where an element is on the page being shown, found by a target (◎ says), as the middle of its box. */
  async point(target) {
    for (let k = 0; k < 40; k++) {
      const rows = await this.probe([target], { box: true });
      const b = rows[0]?.box;
      if (b) return [b.x + b.width / 2, b.y + b.height / 2];
      await sleep(250);
    }
    throw new Error(`there is nothing to point at for ${target}`);
  }
  async click(target) {
    const [x, y] = await this.point(target);
    this.mark = this.msgs.length; // a page this click opens reports its address while the click is still being made
    this.send({ t: 'mouse', type: 'move', x, y });
    this.send({ t: 'mouse', type: 'down', x, y, button: 'left', clicks: 1 });
    this.send({ t: 'mouse', type: 'up', x, y, button: 'left', clicks: 1 });
    await sleep(120);
  }
  async type(text) {
    this.send({ t: 'type', text });
    await sleep(80);
  }
  async press(key) {
    this.send({ t: 'press', key });
    await sleep(80);
  }
  async hover(target) {
    const [x, y] = await this.point(target);
    this.send({ t: 'assert', what: 'hover', x, y });
    await sleep(150);
  }
  async check(kind, target) {
    const [x, y] = await this.point(target);
    this.send({ t: 'assert', what: kind, x, y });
    await sleep(150);
  }
  /** Wait for the page being shown to be at an address. */
  async waitUrl(re, ms = 15000) {
    const from = this.mark ?? this.msgs.length;
    const seen = () => this.msgs.slice(from).find((m) => m.t === 'nav' && re.test(m.url));
    for (const t = Date.now() + ms; Date.now() < t; await sleep(100)) if (seen()) return;
    throw new Error(`the page never went to ${re}`);
  }
  /** What Finish does: the browser records what it is holding and says when it has (the steps are all reported by then). */
  async flush() {
    const id = ++this.flushId;
    this.send({ t: 'flush', n: id });
    await this.until((m) => m.t === 'flushed' && m.id === id, 15000);
  }
  async stop() {
    this.stopped = true;
    try {
      this.send({ t: 'stop' });
    } catch {
      /* gone */
    }
    await Promise.race([new Promise((r) => this.child.on('exit', r)), sleep(5000)]);
    this.child.kill('SIGKILL');
  }
}

/** Save and deploy as the control plane does: validate the steps, write the steps file and the generated spec into the tests repository, commit. */
export async function createRepo() {
  const seed = tmp('conf-seed-');
  for (const f of ['vantageprobe-steps.ts', 'monitor-fixture.ts', 'quality.ts', 'playwright.config.ts', 'package.json', 'tsconfig.json']) fs.copyFileSync(path.join(testsDir, f), path.join(seed, f));
  process.env.TESTS_SEED_DIR = seed;
  const repoDir = tmp('conf-repo-');
  const repo = new cp.TestRepo(repoDir);
  await repo.init();
  return repo;
}
export async function saveAndDeploy(repo, id, steps, files = {}) {
  for (const [f, body] of Object.entries(files)) await repo.write(f, body);
  const clean = cp.validateSteps(JSON.parse(JSON.stringify(steps)));
  await repo.write(`${id}.steps.json`, JSON.stringify(clean, null, 2) + '\n');
  await repo.write(`${id}.spec.ts`, cp.generateSpec(id, clean));
  return clean;
}
/** What an agent does with a deploy: download the committed tree and unpack it beside its Playwright install. */
export async function unpackDeployed(repo, message) {
  await repo.deploy(message, 'conformance');
  const tarball = tmp('conf-agent-tar-');
  fs.writeFileSync(path.join(tarball, 'tests.tar.gz'), await repo.archive());
  const agentDir = tmp('conf-agent-tests-');
  execFileSync('tar', ['-xzf', path.join(tarball, 'tests.tar.gz'), '-C', agentDir]);
  fs.symlinkSync(path.join(testsDir, 'node_modules'), path.join(agentDir, 'node_modules'));
  return agentDir;
}
/** The agent's own runner, on what was deployed. */
export async function runOnAgent(agentDir, manifest) {
  const mf = path.join(tmp('conf-manifest-'), 'manifest.json');
  fs.writeFileSync(mf, JSON.stringify(manifest, null, 2));
  // asynchronously: the offline fixtures are served from this process, and the agent's browser needs them while it runs
  await promisify(execFile)('go', ['test', '-run', '^TestConformanceDeployed$', '-count=1', '.'], {
    cwd: path.join(root, 'agent'),
    env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', AGENT_CONFORMANCE_DIR: agentDir, AGENT_CONFORMANCE_MANIFEST: mf, MONITOR_VIDEO: 'off', ...(chromePath ? { MONITOR_CHROME_PATH: chromePath } : {}) },
    timeout: 20 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(fs.readFileSync(path.join(path.dirname(mf), 'results.json'), 'utf8'));
}
