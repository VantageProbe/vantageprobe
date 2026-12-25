/* eslint-disable @typescript-eslint/no-explicit-any */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { createRequire } from 'node:module';
import { AGENT_AUTH } from '../helpers';

// What agent/record.go does, in a few lines, so the control plane and the editor can be tested with the real browser process (agent/record.mjs): take the
// session the page asked for, run record.mjs, send its pictures, steps and results up, and pass what the person does down. The Go version has its own test.
const repo = path.resolve(__dirname, '..', '..', '..', '..');

/** A folder with the test runtime in it and Playwright to run it, as an agent's tests folder is: the runtime is read from the repository, Playwright from wherever it is installed. */
export function runtimeFolder(opts: { stale?: boolean } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-'));
  const current = fs.readFileSync(path.join(repo, 'tests', 'vantageprobe-steps.ts'), 'utf8');
  // `stale`: the copy an agent has when it was last written before the editor could run just one step: it ignores the range and runs everything
  const copy = opts.stale
    ? current
        .replace('if (i < (range.from ?? 0)) continue;', '')
        .replace('if (i > (range.to ?? Infinity)) break;', '')
    : current;
  fs.writeFileSync(path.join(dir, 'vantageprobe-steps.ts'), copy);
  let modules = path.join(repo, 'tests', 'node_modules');
  try {
    modules = path.resolve(
      path.dirname(createRequire(__filename).resolve('@playwright/test/package.json')),
      '..',
      '..',
    );
  } catch {
    /* the repository's own tests folder has it */
  }
  fs.symlinkSync(modules, path.join(dir, 'node_modules'));
  return dir;
}

export interface Relay {
  stop(): void;
  child?: ChildProcess;
}

export function playAgent(base: string, testsDir: string): Relay {
  let stopped = false;
  const relay: Relay = {
    // asked politely first, so the browser it opened is closed with it (a killed process leaves the browser holding its pipes, and the test run never ends)
    stop: () => {
      stopped = true;
      const child = relay.child;
      if (!child || child.exitCode !== null) return;
      child.stdin?.write('{"t":"stop"}\n');
      setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    },
  };
  const api = (p: string, init: any = {}) =>
    fetch(`${base}/api/v1/agent${p}`, {
      ...init,
      headers: { ...AGENT_AUTH, 'content-type': 'application/json' },
    });
  void (async () => {
    let rec: any;
    while (!rec && !stopped) {
      const r = await api('/jobs/next?wait=2').catch(() => undefined);
      if (r?.status === 200) rec = (await r.json()).record;
    }
    if (!rec || stopped) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-e2e-'));
    fs.writeFileSync(path.join(dir, 'watch.js'), rec.scripts);
    // the runner the control plane ships with the session, found next to Playwright through the tests folder's modules, as record.go does
    fs.writeFileSync(path.join(dir, 'vantageprobe-steps.ts'), rec.runtime);
    fs.symlinkSync(path.join(testsDir, 'node_modules'), path.join(dir, 'node_modules'));
    const child = spawn(
      process.execPath,
      [
        path.join(repo, 'agent', 'record.mjs'),
        rec.url,
        String(rec.width),
        String(rec.height),
        path.join(dir, 'watch.js'),
      ],
      {
        env: {
          ...process.env,
          VANTAGEPROBE_TESTS_DIR: testsDir,
          VANTAGEPROBE_RUNTIME_DIR: dir,
          // the network and sign-ins the control plane sent, as record.go passes them
          VANTAGEPROBE_PROXY: rec.proxy ?? '',
          VANTAGEPROBE_PROXY_PAC: rec.proxy_pac ?? '',
          VANTAGEPROBE_PROXY_BYPASS: rec.proxy_bypass ?? '',
          VANTAGEPROBE_PROXY_AUTH: rec.proxy_auth ?? '',
          VANTAGEPROBE_SITE_AUTH: rec.site_auth ?? '',
        },
      },
    );
    relay.child = child;
    let frame = '';
    let steps: any[] = [];
    let results: any[] = [];
    let choice: any;
    let url = '';
    let flushed = 0;
    let notice: any;
    let failed = '';
    readline.createInterface({ input: child.stdout! }).on('line', (l) => {
      const m = JSON.parse(l);
      if (m.t === 'frame') frame = m.jpeg;
      if (m.t === 'step') steps.push(m.step);
      if (m.t === 'nav') url = m.url;
      if (m.t === 'choice') choice = m.choice;
      if (m.t === 'result') results.push(m.result);
      if (m.t === 'flushed') flushed = m.id;
      if (m.t === 'notice') notice = { kind: m.kind, text: m.message };
      if (m.t === 'error') failed = m.message;
    });
    child.on('exit', () => {
      // a browser that could not start says why, as record.go reports it
      if (failed)
        void api(`/record/${rec.id}/state`, {
          method: 'POST',
          body: JSON.stringify({ status: 'failed', error: failed, notice }),
        }).catch(() => undefined);
    });
    void (async () => {
      while (!stopped && child.exitCode === null) {
        const body = { frame, add_steps: steps, url, choice, results, flushed, notice };
        notice = undefined;
        frame = '';
        steps = [];
        results = [];
        url = '';
        flushed = 0;
        choice = undefined;
        const sent = await api(`/record/${rec.id}/state`, {
          method: 'POST',
          body: JSON.stringify(body),
        }).catch(() => undefined);
        // not delivered: kept for the next try, in front of what arrived meanwhile, as record.go does
        if (!sent?.ok) {
          frame ||= body.frame;
          steps = [...body.add_steps, ...steps];
          results = [...body.results, ...results];
          url ||= body.url;
          choice ??= body.choice;
          notice ??= body.notice;
          flushed = Math.max(flushed, body.flushed);
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    })();
    void (async () => {
      let after = 0;
      while (!stopped && child.exitCode === null) {
        const r = await api(`/record/${rec.id}/inputs?after=${after}&wait=3`).catch(
          () => undefined,
        );
        if (!r) continue;
        const j: any = await r.json();
        if (j.end) return void child.stdin!.write('{"t":"stop"}\n');
        for (const e of j.events) {
          after = Math.max(after, e.id);
          child.stdin!.write(`${JSON.stringify(e)}\n`);
        }
      }
    })();
  })();
  return relay;
}
