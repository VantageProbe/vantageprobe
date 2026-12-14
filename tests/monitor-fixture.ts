// Reusable synthetic-monitoring fixture for Playwright.
// Every test that imports { test } from here automatically gets:
//   - step timing (monitor.timed), screenshots (monitor.shot), page perf (monitor.capturePerf)
//   - network / console error collection
//   - a failure screenshot and a metrics row appended to metrics/runs.jsonl,
//     written in fixture teardown so it also happens on timeouts
import { test as base, type Page } from '@playwright/test';
import { appendFile, mkdir } from 'node:fs/promises';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { addRequest, auditPage, blockingTime, checkBudgets, newWeight, parseBudgets, perfScore, siteOf, type A11yIssue, type PageAudit, type ScorePart, type Vitals } from './quality';

export { expect } from '@playwright/test';

export type RunStatus = 'passed' | 'failed';
export type TimingRecord = { step: string; ms: number };
export type TimedStep = <T>(name: string, fn: () => Promise<T>) => Promise<T>;
export type MonitorMeta = { id: string; name: string; suite: string; target: string };
export type Monitor = {
  timed: TimedStep;
  shot: (name: string) => Promise<void>;
  /** Record navigation timing + paint metrics for the current page under a label. */
  capturePerf: (label: string) => Promise<void>;
  /** Targets the no-code runtime found through a fallback locator; reported on the run (see vantageprobe-steps.ts). */
  fallbacks: Array<{ step: string; primary: string; used: string; index: number }>;
  /** Which target found each step's element (see vantageprobe-steps.ts). */
  picked: (p: { step: string; used: string; index: number; matches: number }) => void;
  /** A group of steps that were timed together. */
  group: (g: { group: string; steps: number; ms: number }) => void;
};

// Every request of the page load is kept up to this many (a busy page makes a few hundred; a long journey several thousand). MONITOR_MAX_REQUESTS changes it.
const MAX_REQUESTS = Math.max(100, Number(process.env.MONITOR_MAX_REQUESTS) || 3000);
type NetEvent = { url: string; status?: number; failure?: string };

const AGENT_ID = process.env.MONITOR_AGENT_ID ?? os.hostname();
const AGENT_SITE = process.env.MONITOR_AGENT_SITE ?? 'unknown';
const BASE_RUN_ID =
  process.env.MONITOR_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, '-');
const MAX_EVENTS = 25;
const OUT_DIR = process.env.MONITOR_OUT_DIR ?? '.';
// 'all' keeps every step screenshot; 'failure' only keeps the failure screenshot (saves disk).
const SCREENSHOTS = process.env.MONITOR_SCREENSHOTS ?? 'all';

// Set by the agent for an on-demand run that a person is watching: the steps so far and a small picture of the page, about once a second.
const LIVE_DIR = process.env.MONITOR_LIVE_DIR;
const writeLive = (name: string, data: string | Buffer) => {
  if (!LIVE_DIR) return;
  try {
    const tmp = path.join(LIVE_DIR, `${name}.tmp`);
    writeFileSync(tmp, data);
    renameSync(tmp, path.join(LIVE_DIR, name));   // readers never see half a file
  } catch {
    // The live view is best effort and must never affect the run.
  }
};

// A small picture of the page after every step (a filmstrip for the run timeline). On for on-demand runs and for checks that opt in;
// the time it takes is left out of every timing the run reports.
const FILM = process.env.MONITOR_FILM === '1';
// Visual comparison: every screenshot a test takes is kept, and drawn the same way each time (no animation frames, no blinking caret).
const VISUAL = process.env.MONITOR_VISUAL === '1';
const MAX_FRAMES = 24;

// Quality of every page the test reaches: accessibility problems, a performance score and page weight, against the check's budgets
// (see quality.ts). On unless the check turns it off; the time it takes is left out of every timing the run reports.
const QUALITY = process.env.MONITOR_QUALITY !== '0';
const BUDGETS = parseBudgets(process.env.MONITOR_BUDGETS);
const MAX_AUDITS = 8;

// Request and response headers of every request, for the request detail panel. On for on-demand runs and checks that opt in. Values that
// are credentials never leave this machine: the names stay, the values do not.
const HEADERS = process.env.MONITOR_HEADERS === '1';
const SENSITIVE = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$|token|secret|passw|session|credential|signature|bearer/i;
const redactHeaders = (h: Record<string, string> | undefined): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {}).slice(0, 60)) {
    const name = k.toLowerCase().slice(0, 100);
    let value = String(v);
    if (name === 'cookie') value = value.split(/;\s*/).map((c) => `${c.split('=')[0]}=[redacted]`).join('; ');
    else if (name === 'set-cookie') value = value.split('\n').map((c) => c.replace(/^([^=;]+)=[^;]*/, '$1=[redacted]')).join('\n');
    else if (SENSITIVE.test(name)) value = `[redacted, ${value.length} characters]`;
    out[name] = value.slice(0, 600);
  }
  return out;
};

const stripQuery = (url: string) => url.split('?')[0].slice(0, 200);

export const test = base.extend<{ monitor: Monitor; monitorMeta: MonitorMeta }>({
  monitorMeta: [
    { id: 'unknown', name: 'unknown', suite: 'default', target: '' },
    { option: true },
  ],

  monitor: [
    async ({ page, monitorMeta }, use, testInfo) => {
      // Hosts to block in Firefox and WebKit (Chromium blocks them in its name lookup): stopped in the browser, never sent. Same as blockHosts in vantageprobe-steps.ts.
      const block = (process.env.VANTAGEPROBE_BLOCK ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
      const bctx = page.context() as ReturnType<Page['context']> & { __panoBlock?: boolean };
      if (block.length && !bctx.__panoBlock) {
        bctx.__panoBlock = true;
        await bctx.route(
          (u) => block.some((h) => (h.startsWith('*.') ? u.hostname.toLowerCase().endsWith(h.slice(1)) : u.hostname.toLowerCase() === h)),
          (r) => r.abort('blockedbyclient'),
        );
      }
      const timings: TimingRecord[] = [];
      const runStart = performance.now();
      // The lists keep the first few events of each kind; the totals count them all, so "failed requests" is the real number and not the length of a list that stops filling.
      const net = {
        requests: 0,
        failed: [] as NetEvent[],
        httpErrors: [] as NetEvent[],
        failedTotal: 0,
        httpErrorsTotal: 0,
      };
      const requests: Array<Record<string, unknown>> = [];
      const weight = newWeight();
      const thirdHosts = new Set<string>();
      let firstParty: string | undefined;
      const audits: Array<PageAudit & { vitals: Vitals; score?: number; parts?: ScorePart[] }> = [];
      const audited = new Set<string>();
      let qualityMs = 0;
      let currentStep = '';
      let failedStep = ''; // the first step that threw: where the run stopped, for the plain-language explanation
      const epoch0 = Date.now();
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const navigation: Record<string, unknown> = {};
      // Core Web Vitals that only exist as the page lives: layout shifts (CLS, the worst 5 s window) and the slowest interaction (INP).
      await page.addInitScript(() => {
        const w = window as unknown as { __pano?: { cls: number; inp: number; lt: Array<{ start: number; ms: number }> } };
        if (w.__pano) return;
        const st = { cls: 0, inp: 0, lt: [] as Array<{ start: number; ms: number }> };
        w.__pano = st;
        try {
          // Long tasks (over 50 ms on the main thread), for total blocking time. Chromium only.
          new PerformanceObserver((l) => {
            for (const e of l.getEntries()) if (st.lt.length < 1000) st.lt.push({ start: e.startTime, ms: e.duration });
          }).observe({ type: 'longtask', buffered: true });
        } catch { /* not supported */ }
        try {
          let sv = 0, first = 0, last = 0;
          new PerformanceObserver((l) => {
            for (const e of l.getEntries() as unknown as Array<{ value: number; startTime: number; hadRecentInput: boolean }>) {
              if (e.hadRecentInput) continue;
              if (sv && e.startTime - last < 1000 && e.startTime - first < 5000) sv += e.value; else { sv = e.value; first = e.startTime; }
              last = e.startTime;
              if (sv > st.cls) st.cls = sv;
            }
          }).observe({ type: 'layout-shift', buffered: true });
        } catch { /* not supported */ }
        try {
          const byId = new Map<number, number>();
          new PerformanceObserver((l) => {
            // An interaction is the longest of its events; the page's INP is its worst interaction, ignoring one of the highest for every 50 interactions (about the 98th percentile).
            for (const e of l.getEntries() as unknown as Array<{ interactionId?: number; duration: number }>) {
              if (!e.interactionId) continue;
              if (e.duration > (byId.get(e.interactionId) ?? 0)) byId.set(e.interactionId, e.duration);
            }
            const sorted = [...byId.values()].sort((a, b) => b - a);
            if (sorted.length) st.inp = sorted[Math.min(Math.floor(sorted.length / 50), sorted.length - 1)];
          }).observe({ type: 'event', buffered: true, durationThreshold: 16 } as PerformanceObserverInit);
        } catch { /* not supported */ }
      });
      const cap = <T>(list: T[], item: T) => {
        if (list.length < MAX_EVENTS) list.push(item);
      };

      page.on('request', () => {
        net.requests += 1;
      });
      page.on('requestfailed', (r) => {
        net.failedTotal += 1;
        cap(net.failed, { url: stripQuery(r.url()), failure: r.failure()?.errorText });
      });
      // Waterfall: one record per finished request, timed relative to the start of the run.
      page.on('requestfinished', async (r) => {
        if (QUALITY) {
          // Every request counts towards the page weight, also those past the waterfall's limit.
          try {
            const host = new URL(r.url()).hostname;
            if (!firstParty && r.resourceType() === 'document' && r.frame() === page.mainFrame()) firstParty = siteOf(host);
            const sz = await r.sizes().catch(() => undefined);
            if (sz) addRequest(weight, { resourceType: r.resourceType(), bytes: sz.responseBodySize + sz.responseHeadersSize, host }, firstParty, thirdHosts);
          } catch {
            /* data: and blob: addresses carry no weight on the wire */
          }
        }
        if (requests.length >= MAX_REQUESTS) return;
        try {
          const t = r.timing();
          const phase = (a: number, b: number) => (a >= 0 && b >= 0 && b >= a ? Math.round(b - a) : 0);
          const resp = await r.response();
          const sizes = await r.sizes().catch(() => undefined);
          const end = t.responseEnd >= 0 ? t.responseEnd : 0;
          const reqHeaders = HEADERS ? redactHeaders(await r.allHeaders().catch(() => r.headers())) : undefined;
          const resHeaders = HEADERS && resp ? redactHeaders(await resp.allHeaders().catch(() => resp.headers())) : undefined;
          requests.push({
            reqHeaders,
            resHeaders,
            step: currentStep || undefined,
            url: stripQuery(r.url()),
            method: r.method(),
            status: resp?.status(),
            resourceType: r.resourceType(),
            startMs: Math.max(0, Math.round(t.startTime - epoch0)),
            blockedMs: (() => {
              // from the request being created to the first thing it did on the network: waiting for a free connection or a turn in the queue
              const first = [t.domainLookupStart, t.connectStart, t.requestStart].find((x) => x >= 0);
              return first !== undefined ? Math.round(first) : 0;
            })(),
            dnsMs: phase(t.domainLookupStart, t.domainLookupEnd),
            connectMs: phase(t.connectStart, t.secureConnectionStart >= 0 ? t.secureConnectionStart : t.connectEnd),
            sslMs: t.secureConnectionStart >= 0 ? phase(t.secureConnectionStart, t.connectEnd) : 0,
            waitMs: phase(t.requestStart, t.responseStart),
            receiveMs: phase(t.responseStart, t.responseEnd),
            totalMs: Math.round(end),
            bytes: sizes ? sizes.responseBodySize + sizes.responseHeadersSize : undefined,
          });
        } catch {
          /* a request that disappears mid-collection is not worth failing the run */
        }
      });
      page.on('response', (r) => {
        if (r.status() >= 400) {
          net.httpErrorsTotal += 1;
          cap(net.httpErrors, { url: stripQuery(r.url()), status: r.status() });
        }
      });
      page.on('console', (m) => {
        if (m.type() === 'error') cap(consoleErrors, m.text().slice(0, 300));
      });
      page.on('pageerror', (e) => cap(pageErrors, String(e).slice(0, 300)));

      const stepSpans: Array<{ step: string; startMs: number; ms: number }> = [];
      let filmMs = 0;       // time spent taking filmstrip pictures: never part of a measurement
      let frames = 0;
      const film = async () => {
        if (!FILM || frames >= MAX_FRAMES || page.isClosed()) return;
        const t0 = performance.now();
        try {
          const at = Math.max(0, Date.now() - epoch0);
          const file = testInfo.outputPath(`film-${String(at).padStart(7, '0')}-${frames}.jpg`);
          await page.screenshot({ path: file, type: 'jpeg', quality: 45, timeout: 4_000 });
          frames++;
        } catch {
          // A page that is mid-navigation or closing simply has no picture for this step.
        } finally {
          filmMs += performance.now() - t0;
        }
      };
      // The quality of the page the test is on, once per address: run after a step and at the end, outside every timing.
      const audit = async () => {
        if (!QUALITY || audits.length >= MAX_AUDITS || page.isClosed()) return;
        let key: string;
        try {
          const u = new URL(page.url());
          if (!/^https?:$/.test(u.protocol)) return;
          key = u.origin + u.pathname;
        } catch {
          return;
        }
        if (audited.has(key)) return;
        audited.add(key);
        const t0 = performance.now();
        try {
          const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), 5000))]);
          const found = await within(page.evaluate(auditPage));
          const v = await within(
            page.evaluate(async () => {
              const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime;
              const lcp = await new Promise<number | undefined>((resolve) => {
                let value: number | undefined;
                try {
                  new PerformanceObserver((list) => {
                    for (const e of list.getEntries()) value = e.startTime;
                  }).observe({ type: 'largest-contentful-paint', buffered: true });
                } catch {
                  /* not supported */
                }
                setTimeout(() => resolve(value), 100);
              });
              const pano = (window as unknown as { __pano?: { cls: number; lt: Array<{ start: number; ms: number }> } }).__pano;
              return { fcp, lcp, cls: pano?.cls, lt: pano && typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask') ? pano.lt : undefined };
            }),
          );
          if (!found) return;
          const vitals: Vitals = {
            fcpMs: v?.fcp !== undefined ? Math.round(v.fcp) : undefined,
            lcpMs: v?.lcp !== undefined ? Math.round(v.lcp) : undefined,
            cls: v?.cls !== undefined ? Math.round(v.cls * 10000) / 10000 : undefined,
            tbtMs: v?.lt ? blockingTime(v.lt, v.fcp) : undefined,
          };
          const scored = perfScore(vitals, (page.viewportSize()?.width ?? 1280) < 800 ? 'mobile' : 'desktop');
          audits.push({ ...found, vitals, score: scored?.score, parts: scored?.parts });
        } catch {
          // A page that navigates away mid-audit is audited at the next stop; quality never fails a run.
        } finally {
          qualityMs += performance.now() - t0;
        }
      };
      const live: Array<{ step: string; state: 'running' | 'done' | 'failed'; ms: number; error?: string }> = [];
      const publishSteps = () => writeLive('steps.json', JSON.stringify(live));
      let frameTimer: ReturnType<typeof setInterval> | undefined;
      let framing = false;
      if (LIVE_DIR) {
        frameTimer = setInterval(async () => {
          // a picture is taken only while someone watches: the agent puts a file called watch here for as long as they do
          if (framing || page.isClosed() || !existsSync(path.join(LIVE_DIR, 'watch'))) return;
          framing = true;
          try {
            writeLive('frame.jpg', await page.screenshot({ type: 'jpeg', quality: 55, timeout: 2_500 }));
          } catch {
            // Mid-navigation or closing: the next tick tries again.
          } finally {
            framing = false;
          }
        }, 1000);
      }

      const timed: TimedStep = (name, fn) =>
        base.step(name, async () => {
          currentStep = name;
          const stepStart = performance.now();
          const startAt = Math.max(0, Date.now() - epoch0);
          const entry: (typeof live)[number] = { step: name, state: 'running', ms: 0 };
          live.push(entry);
          publishSteps();
          let failure: string | undefined;
          try {
            return await fn();
          } catch (e) {
            // The person watching sees which step failed and why: the first line, without colour codes (the agent removes credentials).
            failure = String((e as Error)?.message ?? e).replace(/\x1b\[[0-9;]*m/g, '').split('\n')[0].trim().slice(0, 300);
            failedStep ||= name;
            throw e;
          } finally {
            const ms = Math.round(performance.now() - stepStart);
            timings.push({ step: name, ms });
            stepSpans.push({ step: name, startMs: startAt, ms });
            entry.state = failure === undefined ? 'done' : 'failed';
            if (failure) entry.error = failure;
            entry.ms = ms;
            publishSteps();
            await film();
            await audit();
          }
        });

      const takeShot = async (name: string) => {
        // Saved as a real file in the test's output folder so the control plane can list it, and attached for the HTML report.
        const file = testInfo.outputPath(`${name}.png`);
        await page.screenshot({ path: file, fullPage: true, timeout: 10_000, ...(VISUAL ? { animations: 'disabled' as const, caret: 'hide' as const } : {}) });
        await testInfo.attach(name, { path: file, contentType: 'image/png' });
      };
      const shot = async (name: string) => {
        if (SCREENSHOTS === 'failure' && !VISUAL && !name.startsWith('99-')) return;
        await takeShot(name);
      };

      const capturePerf = async (label: string) => {
        try {
          navigation[label] = await page.evaluate(async () => {
            const nav = performance.getEntriesByType('navigation')[0] as
              | PerformanceNavigationTiming
              | undefined;
            const fcp = performance.getEntriesByName('first-contentful-paint')[0]
              ?.startTime;
            const lcp = await new Promise<number | undefined>((resolve) => {
              let value: number | undefined;
              try {
                new PerformanceObserver((list) => {
                  for (const e of list.getEntries()) value = e.startTime;
                }).observe({ type: 'largest-contentful-paint', buffered: true });
              } catch {
                // LCP not supported in this browser.
              }
              setTimeout(() => resolve(value), 150);
            });
            const r = (n: number | undefined) =>
              n === undefined ? undefined : Math.round(n);
            const pano = (window as unknown as { __pano?: { cls: number; inp: number; lt: Array<{ start: number; ms: number }> } }).__pano;
            return {
              clsValue: pano ? Math.round(pano.cls * 10000) / 10000 : undefined,
              inpMs: pano && pano.inp > 0 ? Math.round(pano.inp) : undefined,
              url: location.pathname,
              ttfbMs: r(nav?.responseStart),
              domContentLoadedMs: r(nav?.domContentLoadedEventEnd),
              loadMs: nav?.loadEventEnd ? r(nav.loadEventEnd) : undefined,
              fcpMs: r(fcp),
              lcpMs: r(lcp),
            };
          });
        } catch {
          // Perf capture is best effort and must never fail the check.
        }
      };

      const fallbacks: Monitor['fallbacks'] = [];
      const selectors: Array<Parameters<Monitor['picked']>[0]> = [];
      const groups: Array<Parameters<Monitor['group']>[0]> = [];
      await use({ timed, shot, capturePerf, fallbacks, picked: (p) => void (selectors.length < 400 && selectors.push(p)), group: (g) => void groups.push(g) });
      // A spec that never called capturePerf still gets the vitals of the page it ended on.
      if (Object.keys(navigation).length === 0) await Promise.race([capturePerf('last page'), new Promise((r) => setTimeout(r, 2000))]);

      // ---- teardown: runs on pass, fail and timeout ----
      if (frameTimer) clearInterval(frameTimer);
      if (testInfo.status === 'skipped') return;
      await audit(); // the page it ended on
      const failed = testInfo.status !== testInfo.expectedStatus;
      if (failed) {
        // Always keep what the page looked like at the moment of failure.
        await takeShot('99-failure').catch(() => undefined);
      }
      const runStatus: RunStatus = failed ? 'failed' : 'passed';
      const qualityOf = () => {
        // Problems of the same kind on several pages are added up; each page keeps its own list.
        const byRule = new Map<string, A11yIssue & { pages: number }>();
        for (const a of audits)
          for (const i of a.issues) {
            const m = byRule.get(i.rule);
            if (m) {
              m.count += i.count;
              m.pages++;
              for (const s of i.samples) if (m.samples.length < 3) m.samples.push(s);
            } else byRule.set(i.rule, { ...i, samples: [...i.samples], pages: 1 });
          }
        const issues = [...byRule.values()];
        const serious = issues.filter((i) => i.impact === 'critical' || i.impact === 'serious').reduce((s, i) => s + i.count, 0);
        const scores = audits.map((a) => a.score).filter((x): x is number => x !== undefined);
        const score = scores.length ? Math.min(...scores) : undefined;
        const budgets = checkBudgets(BUDGETS, weight, score, audits.length ? serious : undefined);
        return {
          form: (page.isClosed() ? 1280 : (page.viewportSize()?.width ?? 1280)) < 800 ? 'mobile' : 'desktop',
          score,
          a11y: { issues, total: issues.reduce((s, i) => s + i.count, 0), serious },
          weight,
          budgets,
          over: budgets.filter((b) => b.over).map((b) => b.text),
          pages: audits.map((a) => ({ url: a.url, title: a.title, score: a.score, parts: a.parts, vitals: a.vitals, issues: a.issues, checked: a.checked, truncated: a.truncated })),
        };
      };

      const total = Math.round(performance.now() - runStart - filmMs - qualityMs);
      const summary = [...timings, { step: 'TOTAL', ms: total }];
      console.log(`\n${monitorMeta.name} timings`);
      console.table(summary);

      const metric = {
        schemaVersion: 2,
        runId: `${BASE_RUN_ID}-${monitorMeta.id}`,
        timestamp: new Date().toISOString(),
        agent: { id: AGENT_ID, hostname: os.hostname(), site: AGENT_SITE },
        test: {
          id: monitorMeta.id,
          name: monitorMeta.name,
          suite: monitorMeta.suite,
          target: monitorMeta.target,
        },
        project: testInfo.project.name,
        status: runStatus,
        expectedStatus: testInfo.expectedStatus,
        retry: testInfo.retry,
        durationMs: total,
        steps: Object.fromEntries(summary.map((s) => [s.step, s.ms])),
        stepSpans,
        artifacts: {
          report: `${BASE_RUN_ID}/html/index.html`,
          results: `${BASE_RUN_ID}/test-results`,
        },
        // ---- additive fields (existing consumers can ignore these) ----
        rawStatus: testInfo.status,
        network: net,
        requests,
        console: { errors: consoleErrors, pageErrors },
        navigation,
        fallbacks,
        selectors,
        groups,
        quality: QUALITY ? qualityOf() : undefined,
        // Where it stopped and Playwright's whole message (which element it waited for, what it expected and what it found), so the
        // control plane can say in plain words what went wrong. The agent removes credentials and secret values before sending it.
        failure: failed
          ? {
              step: failedStep || currentStep || undefined,
              // eslint-disable-next-line no-control-regex
              detail: (testInfo.errors[0]?.message ?? '').replace(/\u001b\[[0-9;]*m/g, '').slice(0, 2000),
              url: (() => {
                try {
                  const u = new URL(page.url());
                  return u.protocol === 'about:' ? undefined : `${u.origin}${u.pathname}`;
                } catch {
                  return undefined;
                }
              })(),
            }
          : undefined,
        error: failed
          ? (testInfo.errors[0]?.message ?? '')
              // eslint-disable-next-line no-control-regex
              .replace(/\u001b\[[0-9;]*m/g, '')
              .split('\n')[0]
              .slice(0, 300)
          : undefined,
      };

      await testInfo.attach('monitor-metrics.json', {
        body: JSON.stringify(metric, null, 2),
        contentType: 'application/json',
      });
      const metricsDirectory = path.resolve(OUT_DIR, 'metrics');
      await mkdir(metricsDirectory, { recursive: true });
      await appendFile(
        path.join(metricsDirectory, 'runs.jsonl'),
        `${JSON.stringify(metric)}\n`,
        'utf8',
      );
    },
    { auto: true },
  ],
});

export type { Page };
