// Runtime for tests built in the no-code editor (and handy in hand-written ones).
// A step names an action and one or more ways to find its target. When the first one no longer matches
// (a renamed button, a changed id), the next is tried, and the fallback that worked is reported on the run
// so you can fix the primary at your leisure instead of getting paged.
//
// vantageprobe-steps v1 -- generated tests import this file; do not rename it.
import { expect, test, type BrowserContext, type Download, type FrameLocator, type Locator, type Page, type Request, type Response } from '@playwright/test';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type Action =
  | 'goto' | 'click' | 'dblclick' | 'hover' | 'fill' | 'press' | 'select' | 'check' | 'uncheck' | 'upload' | 'dragTo' | 'dismissIfPresent' | 'capture'
  | 'waitText' | 'waitVisible' | 'waitHidden' | 'waitEnabled' | 'waitUrl' | 'waitMs'
  | 'assertText' | 'assertVisible' | 'assertHidden' | 'assertEnabled' | 'assertDisabled' | 'assertValue' | 'assertChecked' | 'assertUnchecked' | 'assertSelected' | 'assertUrl'
  | 'assertPopulated' | 'assertLoaded'
  | 'totp' | 'messageCode' | 'scroll' | 'assertScript' | 'request' | 'assertRequest' | 'assertDownload' | 'include'
  | 'screenshot';

export interface Step {
  action: Action;
  name?: string;
  /** Candidates in order of preference: "role=button[name=\"Add\"]", "text=Add", "label=Email", "placeholder=Search", "testid=add", "css=#add", "xpath=//button". For a check or an assertion this is the element whose state is read. */
  targets?: string[];
  /** URL or path (goto), text to type (fill), key (press), option (select), expected text/URL/value, milliseconds (waitMs), the name to keep a captured value under (capture), file paths in the tests folder (upload). {{var.NAME}}, {{secret.NAME}} and {{capture.NAME}} are filled in.
   * For assertPopulated: the fewest rows with data it must have (1 when empty). For assertLoaded: a pattern (regular expression) the value must match, such as `\d+` for a number; any real value when empty.
   * For screenshot: extra milliseconds to wait before the picture, on top of waiting for the page to be ready.
   * For select: one option, or several (a list that allows more than one) on lines of their own.
   * For totp: the authenticator key (base32, or an otpauth:// address), normally {{secret.NAME}}; the step types the current code.
   * For scroll: pixels down (negative: up), or top or bottom; with a target, the element is scrolled into view instead.
   * For assertScript: JavaScript run in the page that must come out true (an expression, or a body with return).
   * For request: "METHOD address" on the first line, then header lines (Name: value), a blank line and the body; it fails on a status of 400 or more.
   * For assertRequest: part of the address of a request the page makes (or /a pattern/), then the status it must answer with: "api/cart 200". Any status below 400 when left out.
   * For assertDownload: part of the downloaded file's name (any file when empty).
   * For include: the name of another test in this folder, whose steps run here (a shared sign-in). */
  value?: string;
  /** For check and uncheck: where to click when the element whose state is read is hidden behind a custom control (a styled box beside a hidden input). */
  via?: string[];
  /** For dragTo: where to drop. */
  to?: string[];
  /** Seconds this step may take, in place of the default. For dismissIfPresent, how long to wait for the dialog to show. */
  timeout?: number;
  /** How many more times to try the step when it fails (0 to 3). */
  retries?: number;
  /** A failure is noted on the run and the test goes on. */
  optional?: boolean;
  /** Take a screenshot when the step is done, kept like every other screenshot the test takes. */
  shot?: boolean;
  /** Steps in a row with the same group name are timed together as well as one by one ("Log in", "Checkout"). */
  group?: string;
}

export interface Fallback { step: string; primary: string; used: string; index: number }
/** Which target found a step's element, and how many it found: kept on the run so a page change shows up before it breaks anything. */
export interface Picked { step: string; used: string; index: number; matches: number; /** How long the step waited before its target was there to use. */ waitedMs?: number }
/** A run of steps that share a group name, timed together (milliseconds from the start of the run's first step, and how long it all took). */
export interface GroupTiming { group: string; steps: number; ms: number }
type Monitor = {
  timed: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
  shot: (name: string) => Promise<void>;
  capturePerf?: (label: string) => Promise<void>;
  fallbacks?: Fallback[];
  /** Called each time a step finds its element. */
  picked?: (p: Picked) => void;
  /** Called when a group of steps is done. */
  group?: (g: GroupTiming) => void;
};

const PRIMARY_PROBE_MS = 10_000;   // how long a step waits for its target to appear on a slow page
const STAGGER_MS = 700;            // each later candidate is allowed this much later than the one before it
const LOOSE_AFTER_MS = 1_000;      // a candidate's looser reading is allowed this long after the candidate itself

/** {{var.baseUrl}} -> process.env.VANTAGEPROBE_VAR_baseUrl (or its upper-case twin); {{secret.TOKEN}} -> VANTAGEPROBE_SECRET_TOKEN; {{capture.ORDER}} -> what an earlier capture step read. */
export function expand(s: string, captured?: ReadonlyMap<string, string>): string {
  return s.replace(/\{\{\s*(var|secret|capture)\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g, (_m, kind: string, name: string) => {
    if (kind === 'capture') {
      const c = captured?.get(name);
      if (c === undefined) throw new Error(`nothing was captured as ${name} yet (a capture step has to come before the step that uses it)`);
      return c;
    }
    const v = kind === 'var' ? process.env[`VANTAGEPROBE_VAR_${name}`] ?? process.env[`VANTAGEPROBE_VAR_${name.toUpperCase()}`] : process.env[`VANTAGEPROBE_SECRET_${name.toUpperCase()}`];
    if (v === undefined) throw new Error(`${kind} ${name} is not available to this test${kind === 'secret' ? ' (list it in the check\'s Secrets option)' : ''}`);
    return v;
  });
}

/**
 * One candidate string to a Playwright locator. Text is matched whole and exactly, as it was recorded: "Name" finds the Name field and not "Last name" or
 * "Username" (Playwright's own default is a case-insensitive substring match, which is how a step ends up in the wrong field). `exact: false` is the old,
 * looser reading, tried only when the exact one finds nothing, so a test written by hand with part of a label keeps working.
 */
export function locate(page: Page, cand: string, exact = true): Locator {
  // "role=button[name=\"Pay\"] >> nth=1": the second visible element with that name, for a name several elements share (counted in page order)
  const n = /^([\s\S]*?)\s*>>\s*nth=(\d+)$/.exec(cand);
  if (n) return locate(page, n[1], exact).locator('visible=true').nth(Number(n[2]));
  // "frame=iframe[name=\"pay\"] >>> role=button[name=\"Pay\"]": inside a frame; frames nest, left to right ("frame=#outer >>> frame=#inner >>> css=#ok")
  const parts = cand.split(/\s+>>>\s+/);
  let scope: Page | FrameLocator = page;
  for (const f of parts.slice(0, -1)) {
    const fm = /^frame=([\s\S]+)$/.exec(f);
    if (!fm) throw new Error(`bad frame in ${cand}; use frame=iframe[name="pay"] >>> role=button[name="Pay"]`);
    scope = scope.frameLocator(fm[1]);
  }
  const one = parts[parts.length - 1];
  const m = /^(role|text|label|placeholder|testid|css|xpath)=([\s\S]*)$/.exec(one);
  if (!m) return scope.locator(one);
  const [, kind, rest] = m;
  switch (kind) {
    case 'role': {
      const r = /^([a-z]+)(?:\[name=(?:"([^"]*)"|'([^']*)')\])?$/.exec(rest);
      if (!r) throw new Error(`bad role selector ${one}; use role=button[name="Add"]`);
      const name = r[2] ?? r[3];
      return scope.getByRole(r[1] as Parameters<Page['getByRole']>[0], name !== undefined ? { name, exact } : {});
    }
    case 'text': return scope.getByText(rest, { exact });
    case 'label': return scope.getByLabel(rest, { exact });
    case 'placeholder': return scope.getByPlaceholder(rest, { exact });
    case 'testid': return scope.getByTestId(rest);
    case 'xpath': return scope.locator(`xpath=${rest}`);
    default: return scope.locator(rest);
  }
}

const NET_SETTLE_MS = 5_000;   // how long a step that changed the page waits for the back-end calls it started to answer
const GOTO_LOAD_MS = 10_000;   // how long opening a page waits for its load event before the next step acts anyway
const SETTLE_QUIET_MS = 150;   // the page has to be still this long before the next step acts on it
const SETTLE_MAX_MS = 500;     // and a page that never stops changing (an animation, a clock) is not waited on for longer than this
/** The steps that change the page, after which it is given a moment to finish reacting: a click that lands while the page is still re-drawing from the last one is lost. */
const SETTLES = new Set(['goto', 'totp', 'messageCode', 'scroll', 'click', 'dblclick', 'fill', 'press', 'select', 'check', 'uncheck', 'dragTo', 'dismissIfPresent', 'upload']);
async function settle(page: Page, quiet = SETTLE_QUIET_MS, max = SETTLE_MAX_MS): Promise<void> {
  await page.evaluate(([quiet, max]) => new Promise<void>((done) => {
    let t: ReturnType<typeof setTimeout>;
    const end = () => { obs.disconnect(); clearTimeout(t); clearTimeout(cap); done(); };
    const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(end, quiet); });
    obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    t = setTimeout(end, quiet);
    const cap = setTimeout(end, max);
  }), [quiet, max] as const).catch(() => undefined);   // the page navigated away: nothing to wait for
}

const SHOT_LOAD_MS = 10_000;     // a screenshot waits this long for the page's load event
const SHOT_IDLE_MS = 3_000;      // ... and this long for its requests to go quiet (a page that polls forever is not waited on for longer)
const SHOT_PAINT_MS = 5_000;     // ... and this long for a page that is still blank to show something
const SHOT_QUIET_MS = 400;       // the page must have been still this long, for at most SHOT_STILL_MS
const SHOT_STILL_MS = 3_000;
/**
 * Gets the page ready for a screenshot: waits for load, a quiet network, fonts and images, first paint and a still page, each for a bounded
 * time (a page that never settles is captured as it is). A screenshot right after a click can come out blank.
 */
async function readyForShot(page: Page, extraMs = 0): Promise<void> {
  await page.waitForLoadState('load', { timeout: SHOT_LOAD_MS }).catch(() => undefined);
  await page.waitForLoadState('networkidle', { timeout: SHOT_IDLE_MS }).catch(() => undefined);
  await page.evaluate(async ([paintMs]) => {
    const cap = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
    const imgs = Array.from(document.images).filter((i) => !i.complete);
    await cap(Promise.all([document.fonts?.ready, ...imgs.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))]), 3_000);
    // a page with nothing on it yet (an app that has not rendered) gets a moment to draw something
    const shows = () => !!document.body && (document.body.innerText.trim().length > 0 || !!document.querySelector('img,canvas,svg,video,iframe,input'));
    const until = Date.now() + paintMs;
    while (!shows() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, [SHOT_PAINT_MS] as const).catch(() => undefined);
  await settle(page, SHOT_QUIET_MS, SHOT_STILL_MS);
  if (extraMs > 0) await page.waitForTimeout(Math.min(60_000, extraMs));
}

/** What shows a value is not there yet: nothing, or the words a page puts where a value will be. */
const NOT_A_VALUE = /^(loading|please wait|fetching|searching|no data|no results?|no items?|nothing to show|n\/a|na|nan|null|undefined|none|-+|–|—|\.+|…)[\s.…]*$/i;

/** In the page: how many rows with data an element holds (a table, a list, a Grafana panel), or, when it holds no rows, whether it shows any text. */
function readRows(root: Element, placeholder: string) {
  const none = new RegExp(placeholder, 'i');
  const real = (t: string | null | undefined) => { const x = String(t ?? '').replace(/\s+/g, ' ').trim(); return x !== '' && !none.test(x); };
  const rowSel = 'tbody tr, [role="row"], [role="listitem"], [role="option"], [role="treeitem"], li';
  const all = Array.from(root.querySelectorAll(rowSel));
  if (root.matches(rowSel)) all.unshift(root);
  const rows = all.filter((r) =>
    !r.querySelector(rowSel)                                                                  // the row itself, not what holds rows
    && !r.closest('thead')
    && !(r.querySelector('th,[role="columnheader"]') && !r.querySelector('td,[role="cell"],[role="gridcell"]'))   // not the header
    && r.getClientRects().length > 0
    && real((r as HTMLElement).innerText ?? r.textContent));
  const text = String((root as HTMLElement).innerText ?? root.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (all.length) return { kind: 'rows', rows: rows.length, text: text.slice(0, 80) };
  return { kind: 'text', rows: real(text) ? 1 : 0, text: text.slice(0, 80) };
}

/** In the page: what an element shows as its value (a field's value, or its text). */
const readValue = (e: Element) => String((e as HTMLInputElement).value ?? (e as HTMLElement).innerText ?? e.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Whether a candidate has a looser reading than the exact one (the others find the same elements either way). */
const hasLooseReading = (cand: string) => /^(role|text|label|placeholder)=/.test(cand.split(/\s+>>>\s+/).pop() ?? cand);

/**
 * The first candidate that finds exactly one visible element. A candidate that finds several is skipped, because acting on "the first" is how a test types
 * an email into a last-name field; if nothing finds one element, the step fails and says which candidates were ambiguous. Records when the target used
 * was not the first.
 *
 * Nothing waits on one candidate while another is already there. The page is looked at every 100 ms; the preferred target gets the first look, the next
 * one is allowed once STAGGER_MS has passed, and so on, so a target that never matches (a label read slightly differently than it was recorded) costs
 * under a second and not the whole wait. The whole step still has PRIMARY_PROBE_MS for a slow page.
 */
async function resolve(page: Page, monitor: Monitor, stepName: string, cands: string[], opt: ResolveOptions = {}): Promise<Locator> {
  const unreadable = new Map<string, string>();
  const found = await look(page, monitor, stepName, cands, { ...opt, unreadable });
  if (found) return found;
  if (opt.soft) throw new Error('unreachable');
  const list = cands.map((c) => expand(c, opt.captured)).filter(Boolean);
  const readable = list.filter((c) => !unreadable.has(c));
  // a target that is not a valid selector is skipped, never allowed to decide the step; when it is all there was, say so
  if (unreadable.size)
    throw new Error(`${stepName}: nothing on the page matched ${readable.length ? readable.join(', ') : 'its targets'}. Skipped because they are not valid selectors: ${[...unreadable].map(([c, why]) => `${c} (${why})`).join('; ')}.`);
  return locate(page, list[list.length - 1], true).first();   // never found: the action's own timeout and message say why
}

/** What a step needs from its targets. `hidden`: the element only has to be on the page (a checkbox a custom control hides). `soft`: nothing found is an answer (null), not an error. */
interface ResolveOptions { deadlineMs?: number; hidden?: boolean; soft?: boolean; captured?: ReadonlyMap<string, string>; unreadable?: Map<string, string> }

/** Whether an error says a selector could not be read at all (as opposed to the page changing under it). */
const notASelector = (message: string) => /while parsing|unexpected token|unknown engine|malformed|bad role selector|invalid selector/i.test(message);

async function look(page: Page, monitor: Monitor, stepName: string, cands: string[], opt: ResolveOptions): Promise<Locator | null> {
  const list = cands.map((c) => expand(c, opt.captured)).filter(Boolean);
  if (!list.length) throw new Error(`${stepName}: no target given`);
  const deadline = opt.deadlineMs ?? PRIMARY_PROBE_MS;
  const started = Date.now();
  const ambiguous = new Map<string, number>();
  // what one candidate finds right now: the exact reading, then (once allowed) the looser one
  const probe = async (i: number, since: number): Promise<{ n: number; found: Locator } | null> => {
    const readings = hasLooseReading(list[i]) && since >= LOOSE_AFTER_MS ? [true, false] : [true];
    let last: { n: number; found: Locator } | null = null;
    for (const exact of readings) {
      let base: Locator;
      try {
        base = locate(page, list[i], exact);
      } catch (e) {
        opt.unreadable?.set(list[i], String((e as Error).message).split('\n')[0]);
        return null;   // never matches: the targets after it are still tried
      }
      const found = opt.hidden ? base : base.locator('visible=true');
      const n = await found.count().catch((e: Error) => {
        if (notASelector(e.message)) opt.unreadable?.set(list[i], e.message.split('\n')[0]);
        return 0;
      });
      last = { n, found };
      if (n > 0) break;   // several: the looser reading would only find more
    }
    return last;
  };
  for (;;) {
    const elapsed = Date.now() - started;
    // every candidate that is allowed to match is asked at once: on a heavy page one role query can take a while, and asking them one after another
    // made the later ones wait for the earlier ones' answers as well as for their own turn
    const allowed = list.map((_, i) => i).filter((i) => elapsed - i * STAGGER_MS >= 0);
    const answers = await Promise.all(allowed.map((i) => probe(i, elapsed - i * STAGGER_MS)));
    for (const [k, i] of allowed.entries()) {
      const a = answers[k];
      if (!a) continue;
      if (a.n === 1) {
        if (i > 0) (monitor.fallbacks ??= []).push({ step: stepName, primary: cands[0], used: cands[i], index: i });
        monitor.picked?.({ step: stepName, used: cands[i], index: i, matches: 1, waitedMs: Date.now() - started });
        return a.found;
      }
      if (a.n > 1) ambiguous.set(cands[i], a.n);
    }
    if (elapsed >= deadline) break;
    await page.waitForTimeout(100);
  }
  if (ambiguous.size)
    throw new Error(`${stepName}: more than one element matches ${[...ambiguous].map(([c, n]) => `${c} (${n} matches)`).join(', ')}, so it is not clear which one is meant. Give the step a target that is only one of them (a label, a test id or a css path), or pick one by its position: add \` >> nth=0\` (the first), \` >> nth=1\` (the second) to the target, or record it again.`);
  return null;
}

/** Whether something is on the page within a short time, for steps that are fine without it. */
async function present(page: Page, monitor: Monitor, stepName: string, cands: string[], deadlineMs: number): Promise<Locator | null> {
  return look(page, monitor, stepName, cands, { deadlineMs, soft: true });
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slug = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'step';

/**
 * Makes a checkbox or radio checked (or not), however the page draws it. The element whose state is read may be a native input that a styled control
 * hides (display: none, zero size, covered): then the control is clicked instead, `via` first, then the label that belongs to the input, then what sits beside
 * it. Every try is scrolled to first and the answer is read back from the input, so a click that landed and changed nothing is not taken for success.
 */
async function setChecked(page: Page, monitor: Monitor, stepName: string, s: Step, want: boolean, deadlineMs: number | undefined, captured: ReadonlyMap<string, string>): Promise<void> {
  const input = await resolve(page, monitor, stepName, s.targets ?? [], { hidden: true, deadlineMs, captured });
  const checked = () => input.isChecked({ timeout: 1_000 });
  if ((await checked().catch(() => !want)) === want) return;
  await input.scrollIntoViewIfNeeded({ timeout: 1_000 }).catch(() => undefined);
  if (await input.isVisible().catch(() => false)) {
    try {
      await (want ? input.check({ timeout: 3_000 }) : input.uncheck({ timeout: 3_000 }));
    } catch {
      /* covered or not actionable: the control that draws it is next */
    }
    if ((await checked().catch(() => !want)) === want) return;
  }
  const controls: Locator[] = [];
  if (s.via?.length) {
    const via = await present(page, monitor, `${stepName} (control)`, s.via, 3_000);
    if (via) controls.push(via);
  }
  const id = await input.getAttribute('id').catch(() => null);
  if (id) controls.push(page.locator(`label[for="${id.replace(/"/g, '\\"')}"]`).first());
  controls.push(input.locator('xpath=ancestor::label[1]'), input.locator('xpath=following-sibling::*[1]'), input.locator('xpath=preceding-sibling::*[1]'), input.locator('xpath=..'));
  for (const c of controls) {
    try {
      await c.scrollIntoViewIfNeeded({ timeout: 1_000 });
      await c.click({ timeout: 2_000 });
    } catch {
      continue;
    }
    if ((await checked().catch(() => !want)) === want) return;
  }
  await expect(input, `${stepName}: the box is ${want ? 'not checked' : 'still checked'} after clicking it and the control that draws it`).toBeChecked({ checked: want, timeout: 1_000 });
}

const label = (s: Step) => s.name?.trim() || `${s.action}${s.targets?.[0] ? ' ' + s.targets[0].replace(/^[a-z]+=/, '').slice(0, 40) : s.value ? ' ' + s.value.slice(0, 40) : ''}`;

const clampMs = (seconds: number | undefined, lo: number, hi: number) => (seconds === undefined ? undefined : Math.min(hi, Math.max(lo, Math.round(seconds * 1000))));

/** Runs the steps in order. `range` limits it to some of them (the editor's Run this step, and Run from here); the numbering of the steps does not change. */
/** Connection speeds a test can be held to, the Chrome developer tools' mobile presets: megabits a second down and up, and the round trip in milliseconds. */
export const NETWORK_PROFILES: Record<string, { down: number; up: number; rtt: number }> = {
  'fast-4g': { down: 9, up: 1.5, rtt: 60 },
  'slow-4g': { down: 1.6, up: 0.75, rtt: 150 },
  'slow-3g': { down: 0.4, up: 0.4, rtt: 400 },
};
/** Slows one page to the profile named in VANTAGEPROBE_NETWORK. Chromium only (it is a Chrome developer-tools feature); a browser that cannot is left as it is. */
export async function throttle(page: Page, name = process.env.VANTAGEPROBE_NETWORK): Promise<void> {
  const p = name ? NETWORK_PROFILES[name] : undefined;
  if (!p) return;
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: p.rtt, downloadThroughput: (p.down * 1e6) / 8, uploadThroughput: (p.up * 1e6) / 8 });
  } catch {
    /* not Chromium, or the page is already gone */
  }
}

/** Base32 (RFC 4648) to bytes, ignoring spaces, dashes and padding, as authenticator keys are written. */
function base32(s: string): Buffer {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = s.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const v = abc.indexOf(ch);
    if (v < 0) throw new Error('the authenticator key is not base32 (letters A-Z and digits 2-7)');
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * The current one-time code of an authenticator key (RFC 6238 TOTP, RFC 4226 truncation): the key in base32, or an otpauth:// address (which can set
 * digits, period and algorithm). Also how long the code has left, so a code about to change is not typed.
 */
export function totp(key: string, now = Date.now()): { code: string; leftMs: number } {
  let secret = key.trim();
  let digits = 6;
  let period = 30;
  let algo = 'sha1';
  if (/^otpauth:\/\//i.test(secret)) {
    const u = new URL(secret);
    secret = u.searchParams.get('secret') ?? '';
    digits = Number(u.searchParams.get('digits') ?? 6);
    period = Number(u.searchParams.get('period') ?? 30);
    algo = (u.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
  }
  if (![6, 7, 8].includes(digits)) throw new Error('an authenticator code has 6, 7 or 8 digits');
  if (!(period >= 10 && period <= 300)) throw new Error('an authenticator period is between 10 and 300 seconds');
  if (!['sha1', 'sha256', 'sha512'].includes(algo)) throw new Error('an authenticator algorithm is SHA1, SHA256 or SHA512');
  const k = base32(secret);
  if (k.length < 10) throw new Error('the authenticator key is too short (it is usually 16 or 32 characters)');
  const counter = Math.floor(now / 1000 / period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(algo, k).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  const code = String(bin % 10 ** digits).padStart(digits, '0');
  return { code, leftMs: (counter + 1) * period * 1000 - now };
}

/** A request step's value: "METHOD address", header lines, a blank line, the body. */
export function parseRequest(value: string): { method: string; url: string; headers: Record<string, string>; body?: string } {
  const lines = value.replace(/\r\n/g, '\n').split('\n');
  const first = (lines.shift() ?? '').trim();
  const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$/i.exec(first);
  const method = m ? m[1].toUpperCase() : 'GET';
  const url = m ? m[2] : first;
  if (!url) throw new Error('a request step needs an address');
  const headers: Record<string, string> = {};
  while (lines.length && lines[0].trim() !== '') {
    const h = /^([A-Za-z0-9-]+):\s*(.*)$/.exec(lines.shift() as string);
    if (h) headers[h[1]] = h[2];
  }
  lines.shift();
  const body = lines.join('\n');
  return { method, url, headers, ...(body.trim() ? { body } : {}) };
}

/** An assertRequest value: what the address must contain (or a /pattern/), and the status, when one is given. */
export function parseRequestCheck(value: string): { match: (url: string) => boolean; status?: number; text: string } {
  const v = value.trim();
  const sm = /^([\s\S]*?)\s+([1-5]\d\d)$/.exec(v);
  const pat = sm ? sm[1] : v;
  const status = sm ? Number(sm[2]) : undefined;
  const rx = /^\/(.+)\/([a-z]*)$/.exec(pat);
  if (rx) {
    const re = new RegExp(rx[1], rx[2]);
    return { match: (u) => re.test(u), status, text: pat };
  }
  return { match: (u) => u.includes(pat), status, text: pat };
}

/** Another test's steps, by its name, from the tests folder (flat, or in a folder of its own). */
function loadSteps(name: string): Step[] {
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(name)) throw new Error(`"${name}" is not the name of a test`);
  const roots = [process.cwd(), process.env.VANTAGEPROBE_TESTS_DIR].filter(Boolean) as string[];
  for (const r of roots) {
    for (const f of [path.join(r, `${name}.steps.json`), path.join(r, name, `${name}.steps.json`)]) {
      try {
        return JSON.parse(fs.readFileSync(f, 'utf8')) as Step[];
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`the steps of ${name} could not be read: ${(e as Error).message}`);
      }
    }
  }
  throw new Error(`there is no test called ${name} in the tests folder (deploy it together with this one)`);
}

interface ContextWatch { responses: { url: string; status: number }[]; downloads: Download[]; inflight: Map<Request, number> }
const watched = new WeakMap<BrowserContext, ContextWatch>();
/**
 * Watches one browser for its life: the answers to the page's requests (the last 1000), the files it downloads (until a step checks them), and the
 * page's calls to its back end (fetch and XHR) that have not answered yet, with when each started. A click whose call has not come back has not finished
 * changing the page, and the next click lands on a page that is about to change under it.
 */
/** Hosts to block in Firefox and WebKit (VANTAGEPROBE_BLOCK, comma-separated, *.example.com for every name under it): those requests are stopped in the
 * browser and never leave it. Chromium blocks them in its own name lookup instead (the agent's resolver rules), so this is not used there. Installed once per
 * browser context, whoever gets there first (the fixture does the same). */
export async function blockHosts(ctx: BrowserContext): Promise<void> {
  const list = (process.env.VANTAGEPROBE_BLOCK ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const c = ctx as BrowserContext & { __panoBlock?: boolean };
  if (!list.length || c.__panoBlock) return;
  c.__panoBlock = true;
  const blocked = (host: string) => list.some((h) => (h.startsWith('*.') ? host.endsWith(h.slice(1)) : host === h));
  await ctx.route(
    (u) => blocked(u.hostname.toLowerCase()),
    (r) => r.abort('blockedbyclient'),
  );
}

/** "sms-login", or "sms-login /pattern/": the inbox a code is read from, and what the code looks like (by default the first 4 to 8 digits on
 * their own, six-digit ones first). */
export function parseMessageCode(value: string): { inbox: string; pattern: RegExp | null } {
  const m = /^\s*([a-z0-9][a-z0-9-]{0,39})(?:\s+\/(.+)\/([a-z]*))?\s*$/.exec(value);
  if (!m) throw new Error(`"${value}" is an inbox name, optionally followed by a pattern between slashes: sms-login /code: (\\d+)/`);
  return { inbox: m[1], pattern: m[2] ? new RegExp(m[2], m[3]) : null };
}

/** The code in a message: the pattern's first group (or its whole match), else a six-digit number, else any 4 to 8 digits on their own. */
export function codeIn(text: string, pattern: RegExp | null): string | null {
  if (pattern) {
    const m = pattern.exec(text);
    return m ? (m[1] ?? m[0]) : null;
  }
  return /(?<![\d-])(\d{6})(?![\d-])/.exec(text)?.[1] ?? /(?<![\d-])(\d{4,8})(?![\d-])/.exec(text)?.[1] ?? null;
}

type InboxMessage = { id: number; from: string; subject: string; text: string };
async function readInbox(inbox: string, after: number): Promise<{ latest: number; messages: InboxMessage[] }> {
  const url = process.env.VANTAGEPROBE_INBOX_URL, key = process.env.VANTAGEPROBE_INBOX_KEY;
  if (!url || !key) throw new Error('this run cannot read message inboxes: codes from a message are read in runs on an agent of this VantageProbe');
  const r = await fetch(`${url}/${encodeURIComponent(inbox)}/messages?after=${after}`, { headers: { authorization: `Bearer ${key}` } });
  const body = (await r.json().catch(() => ({}))) as { error?: string; latest?: number; messages?: InboxMessage[] };
  if (!r.ok) throw new Error(body.error ?? `the inbox answered ${r.status}`);
  return { latest: body.latest ?? 0, messages: body.messages ?? [] };
}

/** Where each inbox stood when the steps began: a code is only taken from a message that came after, never one left over from an earlier run. */
const inboxStart = new WeakMap<BrowserContext, Map<string, number>>();
async function markInboxes(ctx: BrowserContext, steps: readonly Step[]): Promise<void> {
  const names = [...new Set(steps.filter((s) => s.action === 'messageCode').map((s) => { try { return parseMessageCode(s.value ?? '').inbox; } catch { return ''; } }).filter(Boolean))];
  if (!names.length) return;
  const at = inboxStart.get(ctx) ?? new Map<string, number>();
  inboxStart.set(ctx, at);
  for (const n of names) if (!at.has(n)) at.set(n, (await readInbox(n, 0).catch(() => ({ latest: 0 }))).latest);
}

function watchContext(ctx: BrowserContext): ContextWatch {
  const had = watched.get(ctx);
  if (had) return had;
  const w: ContextWatch = { responses: [], downloads: [], inflight: new Map() };
  watched.set(ctx, w);
  ctx.on('response', (r) => {
    w.responses.push({ url: r.url(), status: r.status() });
    if (w.responses.length > 1000) w.responses.splice(0, w.responses.length - 1000);
  });
  ctx.on('request', (r) => {
    const t = r.resourceType();
    if (t === 'fetch' || t === 'xhr') w.inflight.set(r, performance.now());
  });
  ctx.on('requestfinished', (r) => void w.inflight.delete(r));
  ctx.on('requestfailed', (r) => void w.inflight.delete(r));
  const onPage = (p: Page) => void p.on('download', (d) => void w.downloads.push(d));
  ctx.pages().forEach(onPage);
  ctx.on('page', onPage);
  return w;
}

export async function runSteps(
  firstPage: Page,
  monitor: Monitor,
  steps: readonly Step[],
  range: { from?: number; to?: number; /** values captured by an earlier run, kept by whoever runs steps one at a time */ captured?: Map<string, string>; /** when the steps start in a tab, the page that opened it, which they go back to when it closes */ opener?: Page; /** for the steps of an included test: put before each step's name, and how deep the inclusion is */ prefix?: string; depth?: number } = {},
): Promise<Page> {
  const captured = range.captured ?? new Map<string, string>();
  // The page the steps act on. A click that opens a new tab or window (a link with target=_blank, window.open, a sign-in popup) moves the steps to it, and when
  // it closes they go back to the page that opened it: what a person doing it by hand follows.
  let page: Page = firstPage;
  await blockHosts(firstPage.context());
  await markInboxes(firstPage.context(), steps);
  const opener: Page[] = range.opener && range.opener !== firstPage ? [range.opener] : [];
  await throttle(firstPage);
  // what the page asked for, what it saved, and the back-end calls still on their way: kept for the browser as long as it is open, so a request or a
  // download started by the step before (even one run on its own, from the editor) is found and not waited for again
  const { responses, downloads, inflight } = watchContext(firstPage.context());
  const callsDone = async (since: number) => {
    const until = performance.now() + NET_SETTLE_MS;
    while (performance.now() < until && [...inflight.values()].some((t) => t >= since)) await new Promise((r) => setTimeout(r, 50));
  };
  const onPage = (p: Page) => {
    void throttle(p);
    opener.push(page);
    page = p;
    p.once('close', () => {
      const i = opener.indexOf(p);
      if (page === p) page = opener.pop() ?? firstPage;
      else if (i >= 0) opener.splice(i, 1);
    });
  };
  let lastPage: Page = page;
  // started in a tab opened by an earlier run: when it closes the steps go back to the page that opened it
  if (opener.length) firstPage.once('close', () => { if (page === firstPage) page = opener.pop() ?? firstPage; });
  firstPage.context().on('page', onPage);
  let open: { group: string; started: number; steps: number } | undefined;
  const closeGroup = () => {
    if (open) monitor.group?.({ group: open.group, steps: open.steps, ms: Math.round(performance.now() - open.started) });
    open = undefined;
  };
  try {
    for (const [i, s] of steps.entries()) {
      if (i < (range.from ?? 0)) continue;
      if (i > (range.to ?? Infinity)) break;
      // a group is the run of steps in a row that share a name; it is timed from the start of its first to the end of its last
      if (open && open.group !== s.group) closeGroup();
      if (s.group && !open) open = { group: s.group, started: performance.now(), steps: 0 };
      if (open) open.steps++;
      const name = `${range.prefix ?? ''}${String((i + 1) * 10).padStart(4, '0')} ${s.group ? `${s.group} › ` : ''}${label(s)}`;
      if (page !== lastPage) {
        lastPage = page;
        await page.waitForLoadState('domcontentloaded').catch(() => undefined);   // a page opened by the step before
      }
      const stepStarted = performance.now();
      await monitor.timed(name, async () => {
        const ms = clampMs(s.timeout, 500, 300_000);   // this step's own time limit, when it has one
        const opt = ms ? { timeout: ms } : {};
        const value = s.value === undefined ? undefined : expand(s.value, captured);
        const find = (cands = s.targets ?? [], o: ResolveOptions = {}) => resolve(page, monitor, name, cands, { deadlineMs: ms, captured, ...o });
        // the page whose element a click or key press was found on: when that page then closes, the action reached it (a sign-in window that closes itself)
        let actedOn: Page | undefined;
        const reach = async () => {
          const on = page;
          const target = await find();
          actedOn = on;
          return target;
        };
        const act = async () => {
          switch (s.action) {
            case 'goto':
              await page.goto(value ?? '/', { waitUntil: 'domcontentloaded', ...opt });
              // a page drawn by a script ignores clicks until its script has run: the load event (bounded, for a page that never quite finishes) comes first
              await page.waitForLoadState('load', { timeout: GOTO_LOAD_MS }).catch(() => undefined);
              break;
            case 'click': await (await reach()).click(opt); break;
            case 'dblclick': await (await reach()).dblclick(opt); break;
            case 'hover': await (await find()).hover(opt); break;
            case 'fill': await (await find()).fill(value ?? '', opt); break;
            case 'press': if (s.targets?.length) await (await reach()).press(value ?? 'Enter', opt); else await page.keyboard.press(value ?? 'Enter'); break;
            case 'select': {
              // a list that allows more than one: each option on a line of its own
              const many = (value ?? '').split('\n').map((v) => v.trim()).filter(Boolean);
              await (await find()).selectOption(many.length > 1 ? many : value ?? '', opt);
              break;
            }
            case 'totp': {
              // a code that is about to change is not typed: the field would get it as it stops working
              let t = totp(value ?? '');
              if (t.leftMs < 3_000) {
                await page.waitForTimeout(t.leftMs + 250);
                t = totp(value ?? '');
              }
              await (await find()).fill(t.code, opt);
              break;
            }
            case 'messageCode': {
              // the code a sign-in sent by text or email: the newest message in the inbox since the steps began that has one
              const { inbox, pattern } = parseMessageCode(value ?? '');
              const marks = inboxStart.get(page.context()) ?? new Map<string, number>();
              inboxStart.set(page.context(), marks);
              const since = marks.get(inbox) ?? 0;
              const waitMs = clampMs(s.timeout, 500, 300_000) ?? 60_000;
              const until = Date.now() + waitMs;
              let code: string | null = null;
              for (;;) {
                const { messages } = await readInbox(inbox, since);
                for (const m of messages) {
                  code = codeIn(`${m.subject}\n${m.text}`, pattern);
                  // a code is typed once: the next step that reads this inbox waits for a newer message
                  if (code) { marks.set(inbox, Math.max(since, m.id)); break; }
                }
                if (code) break;
                if (Date.now() > until)
                  throw new Error(messages.length
                    ? `${messages.length} message${messages.length === 1 ? '' : 's'} came to ${inbox}, none with a code${pattern ? ` matching ${pattern}` : ''}`
                    : `no message came to the inbox ${inbox} in ${Math.round(waitMs / 1000)} s`);
                await page.waitForTimeout(2_000);
              }
              await (await find()).fill(code, opt);
              break;
            }
            case 'scroll': {
              if (s.targets?.length) {
                await (await find(undefined, { hidden: true })).scrollIntoViewIfNeeded(opt);
                break;
              }
              const v = (value ?? '').trim().toLowerCase();
              await page.evaluate((how) => {
                if (how === 'top') window.scrollTo(0, 0);
                else if (how === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
                else window.scrollBy(0, Number(how) || window.innerHeight * 0.8);
              }, v);
              break;
            }
            case 'assertScript': {
              // run in the page, again and again until it comes out true or the time is up (a value that loads late)
              const code = value ?? '';
              const body = /\breturn\b/.test(code) ? code : `return (${code});`;
              let got: unknown;
              let threw = '';
              try {
                await expect.poll(async () => {
                  try {
                    got = await page.evaluate(`(async () => { ${body} })()`);
                    threw = '';
                  } catch (e) {
                    threw = String((e as Error).message).split('\n')[0];
                    got = undefined;
                  }
                  return Boolean(got);
                }, { timeout: ms ?? 5_000 }).toBe(true);
              } catch {
                throw new Error(`${name}: ${threw ? `the script failed: ${threw}` : `the script came out ${JSON.stringify(got) ?? 'undefined'}, not true`}`);
              }
              break;
            }
            case 'request': {
              // an API call made with the browser's own cookies (signed in as the test is), for setting up data or checking a back end directly
              const r = parseRequest(value ?? '');
              const url = new URL(r.url, page.url().startsWith('http') ? page.url() : undefined).toString();
              const res = await page.request.fetch(url, { method: r.method, headers: r.headers, data: r.body, timeout: ms ?? 30_000, failOnStatusCode: false });
              if (res.status() >= 400) {
                const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120);
                throw new Error(`${name}: ${r.method} ${url} answered HTTP ${res.status()}${text ? ` (${text})` : ''}`);
              }
              break;
            }
            case 'assertRequest': {
              const want = parseRequestCheck(value ?? '');
              const ok = (x: { url: string; status: number }) => want.match(x.url) && (want.status ? x.status === want.status : x.status < 400);
              const wait = ms ?? 15_000;
              const until = Date.now() + wait;
              while (!responses.some(ok) && Date.now() < until) await page.waitForTimeout(100);
              if (!responses.some(ok)) {
                const near = responses.filter((x) => want.match(x.url)).slice(-3);
                throw new Error(`${name}: no request to ${want.text} answered ${want.status ?? 'below 400'} within ${Math.round(wait / 1000)} s${near.length ? `; it answered ${near.map((x) => x.status).join(', ')}` : '; the page made none'}`);
              }
              break;
            }
            case 'assertDownload': {
              const part = (value ?? '').trim();
              const wait = ms ?? 30_000;
              const until = Date.now() + wait;
              const fits = (d: Download) => !part || d.suggestedFilename().includes(part);
              while (!downloads.some(fits) && Date.now() < until) await page.waitForTimeout(100);
              const d = downloads.find(fits);
              if (!d) throw new Error(`${name}: no file${part ? ` named like ${part}` : ''} was downloaded within ${Math.round(wait / 1000)} s${downloads.length ? ` (downloaded: ${downloads.map((x) => x.suggestedFilename()).join(', ')})` : ''}`);
              downloads.splice(downloads.indexOf(d), 1);   // the next download check waits for a new file
              const failed = await d.failure();
              if (failed) throw new Error(`${name}: the download of ${d.suggestedFilename()} failed: ${failed}`);
              const where = await d.path().catch(() => null);
              const size = where ? fs.statSync(where).size : 0;
              if (size === 0) throw new Error(`${name}: ${d.suggestedFilename()} downloaded empty`);
              break;
            }
            case 'include': {
              const depth = (range.depth ?? 0) + 1;
              if (depth > 5) throw new Error(`${name}: tests include each other more than 5 deep (does one include itself?)`);
              const inner = loadSteps((s.value ?? '').trim());
              page = await runSteps(page, monitor, inner, { captured, prefix: `${name} › `, depth });
              break;
            }
            case 'check': await setChecked(page, monitor, name, s, true, ms, captured); break;
            case 'uncheck': await setChecked(page, monitor, name, s, false, ms, captured); break;
            case 'upload': {
              const files = (value ?? '').split(',').map((f) => f.trim()).filter(Boolean).map((f) => path.resolve(process.cwd(), f));
              for (const f of files) if (!f.startsWith(process.cwd() + path.sep)) throw new Error(`${name}: ${f} is outside the tests folder`);
              await (await find(undefined, { hidden: true })).setInputFiles(files, opt);
              break;
            }
            case 'dragTo': await (await find()).dragTo(await find(s.to ?? []), opt); break;
            case 'dismissIfPresent': {
              // for a dialog that only sometimes shows: wait a bounded time for it, click it away if it came, and carry on if it did not
              const found = await present(page, monitor, name, s.targets ?? [], ms ?? 3_000);
              if (found) await found.click({ timeout: 3_000 });
              break;
            }
            case 'capture': {
              const el = await find();
              const text = (await el.inputValue({ timeout: 1_000 }).catch(() => null)) ?? (await el.innerText(opt)).trim();
              captured.set(value ?? '', text);
              break;
            }
            case 'waitText': await page.getByText(value ?? '').first().waitFor({ state: 'visible', timeout: ms ?? 30_000 }); break;
            case 'waitVisible': await expect(await find(undefined, { deadlineMs: ms ?? 30_000 })).toBeVisible({ timeout: ms ?? 30_000 }); break;
            case 'waitHidden': await expect(await gone(page, s.targets ?? [], captured)).toHaveCount(0, { timeout: ms ?? 30_000 }); break;
            case 'waitEnabled': await expect(await find(undefined, { deadlineMs: ms ?? 30_000 })).toBeEnabled({ timeout: ms ?? 30_000 }); break;
            case 'waitUrl': await expect(page).toHaveURL(new RegExp(escapeRe(value ?? '')), { timeout: ms ?? 30_000 }); break;
            case 'waitMs': await page.waitForTimeout(Math.min(60_000, Math.max(0, Number(value) || 0))); break;
            case 'assertText': await expect(await find()).toContainText(value ?? '', opt); break;
            case 'assertVisible': await expect(await find()).toBeVisible(opt); break;
            case 'assertHidden': await expect(await gone(page, s.targets ?? [], captured)).toHaveCount(0, opt); break;
            case 'assertEnabled': await expect(await find()).toBeEnabled(opt); break;
            case 'assertDisabled': await expect(await find()).toBeDisabled(opt); break;
            case 'assertValue': await expect(await find()).toHaveValue(value ?? '', opt); break;
            case 'assertChecked': await expect(await find(undefined, { hidden: true })).toBeChecked({ checked: true, ...opt }); break;
            case 'assertUnchecked': await expect(await find(undefined, { hidden: true })).toBeChecked({ checked: false, ...opt }); break;
            case 'assertSelected': await expect((await find()).locator('option:checked')).toHaveText(value ?? '', opt); break;
            case 'assertUrl': await expect(page).toHaveURL(new RegExp(escapeRe(value ?? '')), opt); break;
            case 'screenshot': {
              // wait for what the step names (when it names something), then for the page to be ready: a picture right after a click is otherwise black
              if (s.targets?.length) await expect(await find(undefined, { deadlineMs: ms ?? 15_000 })).toBeVisible({ timeout: ms ?? 15_000 });
              await readyForShot(page, Number(value) || 0);
              await monitor.shot(slug(s.name || 'screenshot'));
              break;
            }
            case 'assertPopulated': {
              // a table, list or panel that has data in it, without saying what the data is; waits for it to arrive
              const wait = ms ?? 30_000;
              const el = await find(undefined, { deadlineMs: wait });
              const min = Math.max(1, Math.round(Number(value) || 1));
              let seen: { kind: string; rows: number; text: string } | null = null;
              try {
                await expect.poll(async () => {
                  seen = await el.evaluate(readRows, NOT_A_VALUE.source, { timeout: 2_000 }).catch(() => null);
                  return (seen?.rows ?? 0) >= min;
                }, { timeout: wait }).toBe(true);
              } catch {
                const got = seen as { kind: string; rows: number; text: string } | null;
                throw new Error(`${name}: expected at least ${min} row${min === 1 ? '' : 's'} with data and found ${got ? got.rows : 'nothing to read'}${got?.text ? ` (it shows "${got.text}")` : ''} after ${Math.round(wait / 1000)} s.`);
              }
              break;
            }
            case 'assertLoaded': {
              // an element that shows a real value once it has loaded: not empty, not "Loading…" or "No data"; optionally matching a pattern
              const wait = ms ?? 30_000;
              const el = await find(undefined, { deadlineMs: wait });
              let pattern: RegExp | null = null;
              if (value) { try { pattern = new RegExp(value); } catch { pattern = new RegExp(escapeRe(value)); } }
              let seen = '';
              try {
                await expect.poll(async () => {
                  seen = await el.evaluate(readValue, undefined, { timeout: 2_000 }).catch(() => '');
                  return seen !== '' && !NOT_A_VALUE.test(seen) && (!pattern || pattern.test(seen));
                }, { timeout: wait }).toBe(true);
              } catch {
                throw new Error(`${name}: ${seen === '' ? 'it shows nothing' : NOT_A_VALUE.test(seen) ? `it still shows "${seen.slice(0, 60)}"` : `it shows "${seen.slice(0, 60)}", which does not match ${pattern}`} after ${Math.round(wait / 1000)} s.`);
              }
              break;
            }
            default: throw new Error(`unknown action ${(s as Step).action}`);
          }
        };
        // retries and optional steps: a step that fails is tried again, and a failure of an optional one is noted on the run, not raised
        const tries = 1 + Math.min(3, Math.max(0, Math.round(s.retries ?? 0)));
        let failure: unknown;
        let moved = false;
        const startedOn = page;
        for (let attempt = 1; attempt <= tries; attempt++) {
          actedOn = undefined;
          try {
            await act();
            failure = undefined;
            break;
          } catch (e) {
            failure = e;
            // the click found its element in this tab and the tab closed under it: the click closed it (Continue in a sign-in window), so the step is done.
            // Doing it again on the page the steps go back to would look there for a button that was never on it.
            if (startedOn.isClosed() && actedOn === startedOn) {
              failure = undefined;
              break;
            }
            // the tab this step was acting in closed under it (a sign-in window that closed itself on the click before): the steps go back to the page that opened
            // it, and this one is tried again there, without costing a try
            if (!moved && startedOn.isClosed()) {
              moved = true;
              for (let k = 0; k < 20 && page.isClosed(); k++) await new Promise((r) => setTimeout(r, 50));
              if (!page.isClosed()) {
                attempt--;
                continue;
              }
            }
            if (attempt < tries) await page.waitForTimeout(500);
          }
        }
        if (failure !== undefined) {
          if (!s.optional) throw failure;
          try {
            test.info().annotations.push({ type: 'optional step failed', description: `${name}: ${String((failure as Error)?.message ?? failure).split('\n')[0]}` });
          } catch { /* not inside a test */ }
        }
        if (s.shot) {
          await readyForShot(page);   // the page the step changed, once it has finished changing
          await monitor.shot(`${slug(label(s))}-after`);
        }
      });
      // between steps, not inside one: the time it takes is not charted as the step's
      if (SETTLES.has(s.action)) {
        await callsDone(stepStarted);
        await settle(page);
      }
    }
  } finally {
    firstPage.context().off('page', onPage);
    closeGroup();
  }
  return page;   // where the steps ended: a tab one of them opened is the page the next step is run on
}

/** The visible elements the first target that finds anything finds: none of them means it is gone (an element that is not on the page at all counts as gone). */
async function gone(page: Page, cands: string[], captured: ReadonlyMap<string, string>): Promise<Locator> {
  const list = cands.map((c) => expand(c, captured)).filter(Boolean);
  if (!list.length) throw new Error('no target given');
  return locate(page, list[0], true).locator('visible=true');
}
