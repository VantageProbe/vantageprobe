import { hint, hubFor } from './agentchannel';
import { agentsNeeds } from './agenthealth';
import { formFoot, proxyChoices } from './pages.kit';
import { listProxyProfiles } from './proxyprofiles';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import { ACTIONS, BuilderError, runtimeSource, validateSteps, type Step } from './builder';
import { cleanSettings, settingsProblem, teamBrowserSettings } from './browsersettings';
import type { Config } from './config';
import type { Db } from './db';
import { resolveJob } from './variables';
import { isUuid } from './accountkit';
import { dropFrames, frameStamps, getFrame, jpegFromBase64, putFrame } from './framestore';
import { param } from './input';
import { can } from './permissions';
import { headCommon, html, layout, raw, type Input } from './views';

// Recording a browser test inside VantageProbe. A person picks an agent that has a browser and a page; the agent opens it and sends a picture of it
// about five times a second; what the person clicks and types in that picture is replayed in the agent's browser, and the steps the page
// watcher recorded appear beside it. Everything goes through these tables (see migration 063), so any replica can answer either side.

const MAX_AGE_MS = 20 * 60_000; // a session never runs longer than this
const IDLE_MS = 90_000; // and ends by itself when the person's page has not asked about it for this long
const PICKUP_MS = 45_000; // an agent that has not picked a session up by then is not going to
const MAX_STEPS = 300;
const MAX_EVENTS = 60;

/** What a click can be turned into a check of: its text, that it shows, or its state. */
const CHECKS = new Set([
  'text',
  'visible',
  'enabled',
  'disabled',
  'checked',
  'unchecked',
  'value',
  'selected',
  'populated',
  'loaded',
  'url',
  'hover',
]);
const KINDS = new Set([
  'mouse',
  'press',
  'type',
  'insert',
  'goto',
  'back',
  'reload',
  'assert',
  'pick',
  'flush',
]);

/** The page watcher the agent injects into the recorded page: the same two files the Chrome extension uses. */
export function recorderScripts(): string {
  const dir = [
    path.resolve(__dirname, '..', '..', 'recorder-scripts'),
    path.resolve(__dirname, '..', '..', '..', 'recorder'),
  ].find((d) => fs.existsSync(path.join(d, 'watch.js')));
  if (!dir) return '';
  return ['core.js', 'watch.js']
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('\n;\n');
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** Steps as the page watcher produced them, cut down to what the editor accepts; anything else is dropped. */
export function cleanRecorded(list: unknown): Step[] {
  if (!Array.isArray(list)) return [];
  const out: Step[] = [];
  for (const s of list.slice(0, MAX_STEPS)) {
    const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
    if (typeof o.action !== 'string' || !(ACTIONS as readonly string[]).includes(o.action))
      continue;
    const step: Step = { action: o.action as Step['action'] };
    const name = text(o.name, 80);
    if (name) step.name = name;
    if (Array.isArray(o.targets)) {
      const t = o.targets
        .map((x) => text(x, 300))
        .filter(Boolean)
        .slice(0, 6);
      if (t.length) step.targets = t;
    }
    if (typeof o.value === 'string') step.value = o.value.slice(0, 2000);
    if (step.action === 'check' || step.action === 'uncheck') {
      const v = (Array.isArray(o.via) ? o.via : [])
        .map((x) => text(x, 300))
        .filter(Boolean)
        .slice(0, 6);
      if (v.length) step.via = v;
    }
    // a question a sign-in page asks only sometimes ("Stay signed in?"): the run goes on when it is not asked
    if (o.optional === true) step.optional = true;
    out.push(step);
  }
  return out;
}

const int = (v: unknown, lo = 0, hi = 1_000_000) =>
  Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));

/** What the agent's browser reports about steps it was asked to try and targets it was asked to look at: only the fields the editor shows, cut to size. */
export function cleanResults(list: unknown): Record<string, unknown>[] {
  if (!Array.isArray(list)) return [];
  const out: Record<string, unknown>[] = [];
  for (const e of list.slice(0, 50)) {
    const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
    if (o.k === 'step')
      out.push({
        k: 'step',
        run: int(o.run),
        i: int(o.i, 0, 1000),
        state: ['running', 'ok', 'failed'].includes(String(o.state)) ? o.state : 'ok',
        ms: int(o.ms, 0, 3_600_000),
        ...(text(o.used, 300)
          ? {
              used: text(o.used, 300),
              index: int(o.index, 0, 10),
              waited: int(o.waited, 0, 600000),
            }
          : {}),
        ...(text(o.error, 500) ? { error: text(o.error, 500) } : {}),
      });
    else if (o.k === 'done')
      out.push({
        k: 'done',
        run: int(o.run),
        ok: o.ok === true,
        ...(text(o.error, 500) ? { error: text(o.error, 500) } : {}),
      });
    else if (o.k === 'probe' && Array.isArray(o.rows))
      out.push({
        k: 'probe',
        n: int(o.n),
        rows: o.rows.slice(0, 6).map((r) => {
          const x = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
          return {
            target: text(x.target, 300),
            matches: int(x.matches, 0, 100000),
            visible: int(x.visible, 0, 100000),
            ...(x.of === undefined ? {} : { of: int(x.of, 0, 100000), nth: int(x.nth, 0, 100000) }),
            ...(text(x.error, 200) ? { error: text(x.error, 200) } : {}),
          };
        }),
      });
    else if (o.k === 'inspect')
      out.push({
        k: 'inspect',
        n: int(o.n),
        url: text(o.url, 500),
        title: text(o.title, 200),
        elements: (Array.isArray(o.elements) ? o.elements : []).slice(0, 120).map((r) => {
          const x = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
          const b = (x.box && typeof x.box === 'object' ? x.box : {}) as Record<string, unknown>;
          return {
            tag: text(x.tag, 20),
            role: text(x.role, 40),
            name: text(x.name, 60),
            target: text(x.target, 300),
            box: {
              x: int(b.x, -100000, 100000),
              y: int(b.y, -100000, 100000),
              w: int(b.w, 0, 100000),
              h: int(b.h, 0, 100000),
            },
          };
        }),
        console: (Array.isArray(o.console) ? o.console : []).slice(-100).map((r) => {
          const x = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
          return { kind: text(x.kind, 20), text: text(x.text, 300) };
        }),
        ...(o.at && typeof o.at === 'object' ? { at: cleanElement(o.at) } : {}),
      });
    else if (o.k === 'note') out.push({ k: 'note', message: text(o.message, 300) });
  }
  return out;
}

/** One element the person pointed at in the inspector: only the fields it shows, cut to size. */
function cleanElement(v: unknown) {
  const o = v as Record<string, unknown>;
  const b = (o.box && typeof o.box === 'object' ? o.box : null) as Record<string, unknown> | null;
  const attrs: Record<string, string> = {};
  if (o.attrs && typeof o.attrs === 'object')
    for (const [k, val] of Object.entries(o.attrs as Record<string, unknown>).slice(0, 12))
      if (/^[a-z-]{1,20}$/.test(k)) attrs[k] = text(val, 200);
  return {
    tag: text(o.tag, 20),
    role: text(o.role, 40),
    name: text(o.name, 60),
    text: text(o.text, 160),
    targets: (Array.isArray(o.targets) ? o.targets : []).slice(0, 5).map((t) => text(t, 300)),
    attrs,
    visible: o.visible === true,
    enabled: o.enabled !== false,
    checked: typeof o.checked === 'boolean' ? o.checked : null,
    frame: o.frame === true,
    ...(b
      ? {
          box: {
            x: int(b.x, -100000, 100000),
            y: int(b.y, -100000, 100000),
            w: int(b.w, 0, 100000),
            h: int(b.h, 0, 100000),
          },
        }
      : {}),
  };
}

/** The newest answer of the inspector, when it is newer than the one the page already has (a page that has seen none sends -1). */
function inspectSince(results: unknown[], seen: number): { inspect?: unknown } {
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i] as { k?: string; n?: number };
    if (r?.k === 'inspect')
      return Number.isFinite(seen) && (r.n ?? 0) <= seen ? {} : { inspect: r };
  }
  return {};
}

/** What the page script is allowed to ask the agent's browser to do. Anything that does not fit is dropped, never passed on. */
export function cleanEvents(list: unknown): Record<string, unknown>[] {
  if (!Array.isArray(list)) return [];
  const num = (v: unknown, lo: number, hi: number) =>
    Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));
  const out: Record<string, unknown>[] = [];
  for (const e of list.slice(0, MAX_EVENTS)) {
    const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
    if (typeof o.t !== 'string' || !KINDS.has(o.t)) continue;
    switch (o.t) {
      case 'mouse': {
        const type = ['move', 'down', 'up', 'wheel'].includes(String(o.type)) ? String(o.type) : '';
        if (!type) break;
        out.push({
          t: 'mouse',
          type,
          x: num(o.x, 0, 4000),
          y: num(o.y, 0, 4000),
          button: ['left', 'middle', 'right'].includes(String(o.button)) ? o.button : 'left',
          clicks: num(o.clicks, 1, 3),
          dx: num(o.dx, -4000, 4000),
          dy: num(o.dy, -4000, 4000),
        });
        break;
      }
      case 'flush':
        out.push({ t: 'flush', n: num(o.n, 0, 2000000000) });
        break;
      case 'press':
        if (text(o.key, 40)) out.push({ t: 'press', key: text(o.key, 40) });
        break;
      case 'type':
      case 'insert':
        if (text(o.text, 2000)) out.push({ t: o.t, text: text(o.text, 2000) });
        break;
      case 'pick':
        out.push({
          t: 'pick',
          x: num(o.x, 0, 4000),
          y: num(o.y, 0, 4000),
          label: text(o.label, 300),
        });
        break;
      case 'goto':
        if (/^https?:\/\/[^\s]+$/i.test(text(o.url, 2000)))
          out.push({ t: 'goto', url: text(o.url, 2000) });
        break;
      case 'assert':
        out.push({
          t: 'assert',
          what: CHECKS.has(String(o.what)) ? o.what : 'text',
          x: num(o.x, 0, 4000),
          y: num(o.y, 0, 4000),
        });
        break;
      default:
        out.push({ t: o.t });
    }
  }
  return out;
}

/** A drop-down the page opened: where it is and what it offers. */
export function cleanChoice(v: unknown) {
  const o = (v && typeof v === 'object' ? v : null) as Record<string, unknown> | null;
  if (!o || !Array.isArray(o.options)) return null;
  const n = (x: unknown) => Math.round(Number(x) || 0);
  return {
    options: o.options.slice(0, 300).map((x) => {
      const r = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
      return { label: text(r.label, 120), off: r.off === true };
    }),
    index: n(o.index),
    x: n(o.x),
    y: n(o.y),
    w: n(o.w),
    h: n(o.h),
  };
}

const b64url = (o: unknown) =>
  Buffer.from(JSON.stringify(o))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

function setupPage(
  u: User,
  d: {
    agents: { id: string; name: string; site: string; note?: string }[];
    url: string;
    error?: string;
    /** The team's browser settings: the recording uses their proxy unless the person chooses otherwise here. */
    team?: Record<string, unknown>;
    network?: Record<string, string> | null;
    proxyNames?: string[];
  },
) {
  const team = d.team ?? {};
  const net = d.network ?? null;
  const v = (k: string) => String((net ?? team)[k] ?? '');
  const teamSays = team.pw_proxy_pac
    ? html`the PAC file <span class="mono">${String(team.pw_proxy_pac)}</span>`
    : team.pw_proxy
      ? html`<span class="mono">${String(team.pw_proxy).replace(/:[^:@/]*@/, ':•••@')}</span>`
      : html`the agent’s own proxy settings`;
  return layout(
    'Record a test',
    u,
    '/tests',
    html`
    <div class="head"><div><h1>Record a test</h1>
      <div class="sub">Do it once in a browser that runs on one of your agents, and every click and keystroke becomes a step. Nothing to install: the page is shown here and your clicks are passed to it.</div></div></div>
    ${d.error ? html`<div class="err" role="alert">${d.error}</div>` : ''}
    ${
      d.agents.length
        ? html`<form method="post" action="/tests/record" class="card">
      <label for="rurl">Page to start on</label><input id="rurl" type="text" name="url" required placeholder="https://shop.example.com" value="${d.url}" autocomplete="off">
      <div class="hint">The agent opens it from its own network, so this works for sites only that agent can reach, such as an intranet.</div>
      <label for="ragent">Record from</label>
      <select id="ragent" name="agent">${d.agents.map((a) => html`<option value="${a.id}">${a.name}${a.site ? ` · ${a.site}` : ''} — ${a.note}</option>`)}</select>
      <details class="adv recnet" ${net ? raw('open') : ''}><summary><b>Network and browser</b> <span class="mut">${net ? 'set for this recording' : html`the team’s: ${teamSays}`}</span></summary>
        <div class="hint">The recording browser reaches sites the way browser tests do: through the proxy or PAC file in the team’s <a href="/tests/defaults">browser settings</a>. Language, time zone, colour scheme and user agent follow the same settings. Choose here for this recording only.</div>
        <label class="optrow"><input type="checkbox" name="net_custom" ${net ? raw('checked') : ''}> <span><b>Use other settings for this recording</b></span></label>
        <div class="netgrid">
          <div><label for="rproxy">Proxy</label><input id="rproxy" type="text" name="pw_proxy" list="proxychoices" value="${v('pw_proxy')}" placeholder="http://proxy.corp:3128, @name, or direct" autocomplete="off"><div class="hint">A password must be a secret: <span class="mono">http://user:{{secret.PROXY_PASSWORD}}@proxy.corp:3128</span>.</div></div>
          <div><label for="rpac">Or a PAC file</label><input id="rpac" type="text" name="pw_proxy_pac" value="${v('pw_proxy_pac')}" placeholder="http://wpad.corp/wpad.dat" autocomplete="off"><div class="hint">The file your company’s browsers use to pick a proxy for each address.</div></div>
          <div><label for="rpauth">Proxy sign-in</label><input id="rpauth" type="text" name="pw_proxy_auth" value="${v('pw_proxy_auth')}" placeholder="user:{{secret.PROXY_PASSWORD}}" autocomplete="off"><div class="hint">For a proxy that asks for a password: the one the PAC file picks, or the agent’s own.</div></div>
          <div><label for="rsauth">HTTP sign-in</label><input id="rsauth" type="text" name="pw_http_credentials" value="${v('pw_http_credentials')}" placeholder="user:{{secret.SITE_PASSWORD}}" autocomplete="off"><div class="hint">For a site that asks in the browser’s own box (basic, digest, NTLM).</div></div>
          <div><label for="rloc">Language</label><input id="rloc" type="text" name="pw_locale" value="${v('pw_locale')}" placeholder="en-GB" autocomplete="off"></div>
          <div><label for="rtz">Time zone</label><input id="rtz" type="text" name="pw_timezone" value="${v('pw_timezone')}" placeholder="Europe/London" autocomplete="off"></div>
          <div><label for="rcs">Colour scheme</label><select id="rcs" name="pw_color_scheme"><option value="">Same as the team</option>${['light', 'dark'].map((o) => html`<option value="${o}" ${v('pw_color_scheme') === o ? raw('selected') : ''}>${o}</option>`)}</select></div>
          <div><label for="rua">User agent</label><input id="rua" type="text" name="pw_user_agent" value="${v('pw_user_agent')}" placeholder="the browser's own" autocomplete="off"></div>
          <div class="wide"><label for="rbypass">Sites that skip the proxy <small>(one per line)</small></label><textarea id="rbypass" name="pw_proxy_bypass" rows="2" placeholder="*.corp.example">${v('pw_proxy_bypass')}</textarea></div>
        </div></details>
      ${proxyChoices(d.proxyNames)}${formFoot({ cancel: '/tests/builder', save: 'Start recording' })}</form>
      <div class="card"><h2>Good to know</h2><ul class="tight">
        <li>What you type passes through the control plane to the agent and is deleted as it is used. A password field is recorded as a secret to fill in, never as the text you typed.</li>
        <li>A session ends after 20 minutes, or 90 seconds after you close the page.</li>
        <li>Prefer to record in your own browser? <a href="/tests/builder">Use the Recorder extension</a> instead; both produce the same steps.</li></ul></div>`
        : html`<div class="card empty"><b>No agent with a browser is online</b>Recording needs an agent that can run browser tests. Start one with the Docker command on the <a href="/agents">Agents page</a>, then come back.</div>`
    }`,
  );
}

/** The picture of the agent's browser with its address bar, and (on the full page) the steps recorded so far. Embedded in the editor, only the picture. */
function stageHtml(s: { id: string; url: string }, embed: boolean) {
  return html`
    <div id="rec" data-id="${s.id}" data-start="${s.url}" ${embed ? raw('data-embed="1"') : ''}>
      <div class="rec-main">
        <div class="rec-bar">
          <button type="button" class="btn ibtn" id="rback" aria-label="Back" title="Back">←</button>
          <button type="button" class="btn ibtn" id="rreload" aria-label="Reload" title="Reload">↻</button>
          <input type="text" id="raddr" aria-label="Address" autocomplete="off" spellcheck="false">
          <div class="seg" role="group" aria-label="What a click does">
            <button type="button" class="on" data-mode="act" title="Clicks and typing go to the page and are recorded">Record</button>
            <button type="button" data-mode="hover" title="Point at something so the menu or tooltip that shows only while the pointer is on it is there to click">Hover</button>
            <button type="button" data-mode="check" title="Turn your next click into a check instead of an action">Add a check</button>
            <button type="button" data-mode="inspect" title="Point at something to see what it is and how a step would find it. Nothing is recorded and the page does not get the click">Inspect</button></div>
          <select id="rkind" aria-label="What to check" hidden>
            <option value="text">its text</option><option value="visible">that it is shown</option><option value="enabled">that it is enabled</option><option value="disabled">that it is disabled</option>
            <option value="checked">that it is ticked</option><option value="unchecked">that it is not ticked</option><option value="value">its value</option><option value="selected">its selected option</option>
            <option value="populated">that a table or list has data</option><option value="loaded">that a value has loaded</option>
            <option value="url">the address of the page</option></select>
        </div>
        <div class="rec-hint" id="rhint" role="status" hidden><span id="rhinttext"></span><button type="button" class="btn sm" id="rhintx" aria-label="Hide this note">Hide</button></div>
        <div class="rec-work"><div class="rec-stage" id="rstage"><canvas id="rcanvas" tabindex="0" width="1280" height="720" aria-label="The page being recorded. Click and type here."></canvas>
          <div class="rec-note" id="rnote" role="status">Starting a browser on the agent…</div>
          <div class="rec-flash" id="rflash" role="status" hidden></div>
          <div class="rec-hl" id="rhl" hidden></div>
          </div>
          <div class="rec-insp" id="rinsp" hidden>
            <div class="rec-insp-head"><div class="seg" role="tablist" aria-label="Inspector">
              <button type="button" class="on" role="tab" data-tab="sel">Selected</button><button type="button" role="tab" data-tab="els">Elements</button><button type="button" role="tab" data-tab="con">Console <span id="rconn"></span></button></div>
              <button type="button" class="btn sm" id="rinsprefresh" title="Look at the page again">Refresh</button>
              </div>
            <input type="text" id="rinspfilter" placeholder="Filter" aria-label="Filter" autocomplete="off">
            <div class="rec-insp-body" id="rinspbody" aria-live="polite"></div>
          </div></div>
      </div>
      ${
        embed
          ? ''
          : html`<aside class="rec-side card">
        <h2>Steps <span class="mut" id="rcount"></span></h2>
        <ol id="rsteps" class="rec-steps"></ol>
        <p class="mut" id="rempty">Nothing yet. Click and type in the page and each action appears here.</p>
        <div class="rec-foot"><button type="button" class="pri" id="rdone" disabled>Finish and edit</button>
          <button type="button" class="btn" id="rcancel">Cancel</button></div>
        <p class="mut hint">Finish opens the steps in the editor, where you can rename them, reorder them and add checks before saving.</p>
      </aside>`
      }
    </div>
    <style>
      #rec{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:16px;align-items:start}
      #rec[data-embed]{grid-template-columns:minmax(0,1fr)}
      @media (max-width:1000px){#rec{grid-template-columns:minmax(0,1fr)}}
      .rec-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px}.rec-bar input{flex:1;min-width:0}
      /* the address keeps a width it can be read at, and what to check shares the row; only when the row is too narrow for both does it drop to its own line, so the page does not move when Add a check is chosen on a normal screen */
      .rec-bar input{flex:1 1 140px;min-width:140px}#rkind{flex:0 1 150px;min-width:130px}
      .rec-bar .ibtn{width:34px;padding:6px 0;text-align:center}.rec-bar .seg button{white-space:nowrap}
      .rec-stage{position:relative;border:1px solid var(--line);border-radius:10px;overflow:hidden;background:var(--sub);line-height:0}
      #rcanvas{width:100%;height:auto;display:block;outline:none;cursor:default;background:#fff}
      #rcanvas.check{cursor:crosshair}#rcanvas:focus-visible{box-shadow:inset 0 0 0 2px var(--accent,#4f46e5)}
      .rec-note{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:color-mix(in oklab,var(--panel) 88%,transparent);line-height:1.4;text-align:center;padding:20px;color:var(--ink2);pointer-events:none}
      .rec-note[hidden]{display:none}.rec-note.bad{color:var(--bad)}
      .rec-hint{display:flex;gap:10px;align-items:flex-start;margin:0 0 8px;padding:8px 12px;border:1px solid var(--line);border-left:3px solid var(--accent,var(--ink2));border-radius:8px;background:var(--panel);line-height:1.45;font-size:.92em}
      .rec-hint[hidden]{display:none}.rec-hint span{flex:1}.rec-hint.warn{border-left-color:var(--bad)}
      .rec-flash{position:absolute;top:10px;left:50%;transform:translateX(-50%);padding:6px 14px;border-radius:999px;background:var(--ink);color:var(--bg);font-size:13px;line-height:1.4;pointer-events:none;box-shadow:0 2px 8px #0003}
      .rec-menu{position:absolute;z-index:5;margin:0;padding:4px;list-style:none;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:8px;box-shadow:0 6px 20px #0003;max-height:260px;overflow:auto;line-height:1.4;font-size:14px}
      .rec-menu li{padding:6px 10px;border-radius:6px;cursor:pointer;white-space:nowrap}.rec-menu li:hover{background:var(--sub)}
      .rec-menu li[aria-selected=true]{font-weight:600}.rec-menu li[aria-disabled=true]{color:var(--mut);cursor:default}.rec-menu[hidden]{display:none}
      .rec-hl{position:absolute;pointer-events:none;border:2px solid var(--accent,#4f46e5);background:color-mix(in oklab,var(--accent,#4f46e5) 18%,transparent);border-radius:3px;z-index:3}
      .rec-work{display:flex;gap:10px;align-items:stretch}.rec-work .rec-stage{flex:1 1 0;min-width:0}
      .rec-insp{flex:0 0 min(36%,360px);min-width:0;display:flex;flex-direction:column;gap:6px;padding:8px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:10px;line-height:1.4;font-size:13px;max-height:calc(100vw * 0.5)}.rec-insp[hidden]{display:none}
      @media (max-width:1000px){.rec-work{flex-direction:column}.rec-insp{flex-basis:auto;max-height:320px}}
      .rec-insp .sel{display:grid;gap:6px}.rec-insp .sel h3{margin:0;font-size:14px;overflow-wrap:anywhere}.rec-insp .sel dl{margin:0;display:grid;grid-template-columns:auto 1fr;gap:2px 8px}.rec-insp .sel dt{color:var(--mut)}.rec-insp .sel dd{margin:0;overflow-wrap:anywhere}.rec-insp .tgt{display:grid;grid-template-columns:1fr auto;gap:4px;align-items:center}.rec-insp .tgt code{font-size:12px;overflow-wrap:anywhere}.rec-insp .acts{display:flex;flex-wrap:wrap;gap:6px}
      .rec-insp-head{display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between}.rec-insp-head .seg a,.rec-insp-head .seg button{padding:0 8px;white-space:nowrap}.rec-insp input{width:100%;font-size:13px}
      .rec-insp-body{overflow:auto;flex:1;display:grid;gap:4px;align-content:start}
      .rec-insp .el{display:grid;grid-template-columns:1fr auto;gap:2px 6px;padding:5px 6px;border:1px solid var(--line);border-radius:6px;background:var(--sub)}
      .rec-insp .el:hover{border-color:var(--accent,#4f46e5)}.rec-insp .el b{font-weight:600;overflow-wrap:anywhere}
      .rec-insp .el code{grid-column:1/-1;font-size:12px;color:var(--mut);overflow-wrap:anywhere}.rec-insp .el button{font-size:12px;padding:1px 6px}
      .rec-insp .ln{font:12px ui-monospace,monospace;padding:3px 6px;border-radius:5px;overflow-wrap:anywhere;background:var(--sub)}
      .rec-insp .ln.error,.rec-insp .ln.network{color:var(--bad)}.rec-insp .ln.warning{color:var(--warn,#b7791f)}
      .rec-side{margin:0;position:sticky;top:12px}.rec-side h2{margin:0 0 10px}
      .rec-steps{list-style:none;margin:0;padding:0;display:grid;gap:6px;max-height:52vh;overflow:auto}
      .rec-steps li{display:grid;grid-template-columns:22px 1fr auto auto;gap:8px;align-items:start;font-size:13.5px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
      .rec-steps .redit{display:grid;gap:6px;margin-top:4px}.rec-steps .redit label{display:grid;gap:2px;font-size:12px;color:var(--mut)}.rec-steps .redit input{font-size:13px;width:100%}
      .rec-steps .n{color:var(--mut);font-variant-numeric:tabular-nums}.rec-steps .t{min-width:0;overflow-wrap:anywhere}
      .rec-steps .t small{display:block;color:var(--mut);font-size:12px}.rec-steps button{border:0;background:none;color:var(--mut);cursor:pointer;font-size:16px;line-height:1;padding:2px 4px}
      .rec-steps button:hover{color:var(--bad)}.rec-foot{display:flex;gap:8px;margin-top:12px}[hidden]{display:none!important}
    </style>
    <script src="/assets/record.js" defer></script>`;
}

function stagePage(u: User, s: { id: string; url: string; agent: string }) {
  return layout(
    'Recording',
    u,
    '/tests',
    html`
    <div class="head"><div><h1>Recording on ${s.agent}</h1></div></div>
    ${stageHtml(s, false)}`,
  );
}

/** Without the app around it: the editor shows this in a frame, next to the steps it is trying. */
function embedPage(s: { id: string; url: string }) {
  return `<!doctype html><html lang="en"><head>${headCommon('Live browser')}</head><body style="padding:0;background:transparent;min-height:0">${stageHtml(s, true)}</body></html>`;
}

type Session = {
  id: string;
  status: string;
  error: string | null;
  width: number;
  height: number;
  frame_seq: number;
  page_url: string | null;
  page_title: string | null;
  steps: Step[];
  choice: unknown;
  results: unknown[];
  flushed: number;
  notice: { kind: string; text: string } | null;
};

/**
 * The agents a person can record on: online now, with a browser, the one a recording disturbs least first. A recording holds the agent's
 * browser for as long as it lasts, so the browser checks due there wait (or go to another agent at the same site); `note` says what this
 * agent would cost, so the choice is made knowingly and the default is the best one.
 */
export async function browserAgents(db: Db, org: string) {
  const rows = (
    await db.query(
      `SELECT id, name, site,
              EXISTS (SELECT 1 FROM jobs j JOIN checks c ON c.id = j.check_id WHERE j.agent_id = agents.id AND c.type = 'browser' AND j.status = 'leased') AS running,
              EXISTS (SELECT 1 FROM record_sessions rs WHERE rs.agent_id = agents.id AND rs.status IN ('pending', 'running') AND rs.ui_seen_at > now() - interval '2 minutes') AS recording
       FROM agents WHERE org_id = $1 AND NOT system AND enabled AND browser AND last_seen > now() - interval '90 seconds' ORDER BY name`,
      [org],
    )
  ).rows as { id: string; name: string; site: string; running: boolean; recording: boolean }[];
  const needs = await agentsNeeds(db, org, rows);
  const out = rows.map((a) => {
    const n = needs.get(a.id);
    const busy = n?.busy ?? 0;
    const rank = (a.recording ? 4 : 0) + (a.running ? 1 : 0) + Math.min(busy, 2) * 1.5;
    const note = a.recording
      ? 'someone is recording on it'
      : a.running
        ? 'running a check now; yours starts when it ends'
        : busy >= 0.05
          ? `its browser checks use ${Math.round(busy * 100)}% of its time and wait while you record`
          : 'free';
    return { id: a.id, name: a.name, site: a.site, note, rank };
  });
  return out.sort((x, y) => x.rank - y.rank || x.name.localeCompare(y.name));
}

export function registerRecording(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const allowed = (req: FastifyRequest) => can(U(req), 'tests.edit') && !U(req).groups;

  const onlineBrowserAgents = (org: string) => browserAgents(db, org);

  // a session the person asked about: ends it when it has run out of time or nobody is looking, so none outlives its use
  const live = async (req: FastifyRequest, id: string): Promise<Session | undefined> => {
    if (!isUuid(id)) return undefined;
    const r = (
      await db.query(
        `UPDATE record_sessions SET ui_seen_at = now(),
           status = CASE WHEN status = 'pending' AND created_at < now() - $3 * interval '1 millisecond' THEN 'failed'
                         WHEN status IN ('pending', 'running') AND created_at < now() - $4 * interval '1 millisecond' THEN 'ended' ELSE status END,
           error = CASE WHEN status = 'pending' AND created_at < now() - $3 * interval '1 millisecond'
                        THEN 'The agent did not start a browser. It may be busy or offline; try another agent.' ELSE error END
         WHERE id = $1 AND org_id = $2
         RETURNING id, status, error, width, height, frame_seq, page_url, page_title, steps, choice, results, flushed, notice`,
        [id, U(req).orgId, PICKUP_MS, MAX_AGE_MS],
      )
    ).rows[0];
    return r as Session | undefined;
  };

  ui.get('/tests/record', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send('Recording needs permission to edit tests.');
    return page(
      reply,
      setupPage(U(req), {
        agents: await onlineBrowserAgents(U(req).orgId),
        url: String((req.query as Input).url ?? ''),
        team: await teamBrowserSettings(db, U(req).orgId),
        proxyNames: (await listProxyProfiles(db, U(req).orgId)).map((p) => p.name),
      }),
    );
  });

  // Starts a session on an online agent with a browser, ending the one this person still has open (one at a time). Used by the setup form and by the editor.
  const start = async (
    req: FastifyRequest,
    rawUrl: string,
    agentId: string,
    network: Record<string, string> | null = null,
  ): Promise<
    | { id: string }
    | { error: string; agents: { id: string; name: string; site: string; note?: string }[] }
  > => {
    const agents = await onlineBrowserAgents(U(req).orgId);
    const url = rawUrl.trim();
    const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
    let parsed: URL;
    try {
      parsed = new URL(target);
    } catch {
      return { error: 'That is not a web address.', agents };
    }
    if (!/^https?:$/.test(parsed.protocol))
      return { error: 'Only http and https pages can be recorded.', agents };
    const agent = agents.find((a) => a.id === agentId);
    if (!agent) return { error: 'That agent is not online with a browser. Pick another.', agents };
    const netProblem = network && settingsProblem(network);
    if (netProblem) return { error: netProblem, agents };
    const ended = await db.query(
      `UPDATE record_sessions SET status = 'ended', ended_at = now() WHERE org_id = $1 AND created_by = $2 AND status IN ('pending', 'running') RETURNING id`,
      [U(req).orgId, U(req).name],
    );
    await dropFrames(
      db,
      ended.rows.map((r) => `rec:${r.id as string}` as const),
    );
    const id = (
      await db.query(
        `INSERT INTO record_sessions (org_id, agent_id, created_by, start_url, network) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [
          U(req).orgId,
          agent.id,
          U(req).name,
          parsed.toString(),
          network ? JSON.stringify(network) : null,
        ],
      )
    ).rows[0].id as string;
    await db.query(`SELECT pg_notify('vantageprobe_jobs', $1)`, [agent.id]); // wakes the agent's waiting request
    return { id };
  };

  ui.post('/tests/record', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send('Recording needs permission to edit tests.');
    const b = req.body as Input;
    const network = recordingNetworkFrom(b);
    const r = await start(req, String(b.url ?? ''), String(b.agent ?? ''), network);
    if ('error' in r)
      return page(
        reply.code(400),
        setupPage(U(req), {
          agents: r.agents,
          url: String(b.url ?? '').trim(),
          error: r.error,
          team: await teamBrowserSettings(db, U(req).orgId),
          proxyNames: (await listProxyProfiles(db, U(req).orgId)).map((p) => p.name),
          network,
        }),
      );
    return reply.redirect(`/tests/record/${r.id}`);
  });

  // The same, for the editor's live browser: answers with the session instead of sending the person to its page
  ui.post('/tests/record/start', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const b = req.body as Input;
    const r = await start(req, String(b.url ?? ''), String(b.agent ?? ''));
    if ('error' in r) return reply.code(400).send({ error: r.error });
    return reply.send({ id: r.id });
  });

  // Try steps in the session's browser (Run this step, Run from here): the same runner a deployed test uses, so what works here works there
  ui.post('/tests/record/:id/run', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const b = req.body as Input;
    let steps: Step[];
    try {
      steps = validateSteps(JSON.parse(String(b.steps ?? '[]')));
    } catch (e) {
      return reply.code(400).send({
        error: e instanceof BuilderError ? e.message : 'The steps could not be read.',
      });
    }
    const s = await live(req, param(req, 'id'));
    if (!s) return reply.code(404).send({ error: 'not found' });
    if (s.status !== 'running') return reply.code(409).send({ error: s.status });
    // a clean browser replays from the first step: the earlier steps put it back where this one needs it
    const fresh = b.fresh === 'true';
    const from = fresh ? 0 : int(b.from, 0, steps.length - 1);
    const to =
      b.to === undefined || b.to === '' ? steps.length - 1 : int(b.to, from, steps.length - 1);
    await db.query(
      `INSERT INTO record_inputs (org_id, session_id, event) VALUES ($1, $2, $3::jsonb)`,
      [
        U(req).orgId,
        s.id,
        JSON.stringify({
          t: 'run',
          run: int(b.run),
          steps,
          from,
          to,
          ...(fresh ? { fresh: true } : {}),
        }),
      ],
    );
    return reply.code(204).send();
  });

  // A browser with nothing in it (no cookies, storage or cache), back on the start page
  ui.post('/tests/record/:id/reset', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const s = await live(req, param(req, 'id'));
    if (!s) return reply.code(404).send({ error: 'not found' });
    if (s.status !== 'running') return reply.code(409).send({ error: s.status });
    await db.query(
      `INSERT INTO record_inputs (org_id, session_id, event) VALUES ($1, $2, $3::jsonb)`,
      [U(req).orgId, s.id, JSON.stringify({ t: 'reset' })],
    );
    return reply.code(204).send();
  });

  // Look at targets on the page: how many elements each finds (so one that finds several is seen before it is trusted), and the one found is outlined
  ui.post('/tests/record/:id/probe', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const b = req.body as Input;
    let targets: string[] = [];
    try {
      const raw = JSON.parse(String(b.targets ?? '[]'));
      targets = (Array.isArray(raw) ? raw : [])
        .map((t) => text(t, 300).trim())
        .filter(Boolean)
        .slice(0, 6);
    } catch {
      targets = [];
    }
    if (!targets.length) return reply.code(400).send({ error: 'Nothing to look for.' });
    const s = await live(req, param(req, 'id'));
    if (!s) return reply.code(404).send({ error: 'not found' });
    if (s.status !== 'running') return reply.code(409).send({ error: s.status });
    await db.query(
      `INSERT INTO record_inputs (org_id, session_id, event) VALUES ($1, $2, $3::jsonb)`,
      [
        U(req).orgId,
        s.id,
        JSON.stringify({ t: 'probe', n: int(b.n), targets, hidden: b.hidden === 'true' }),
      ],
    );
    return reply.code(204).send();
  });

  // Look at the page the way someone choosing a target would: what is on it that a step can use, and what its console has said
  ui.post('/tests/record/:id/inspect', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const s = await live(req, param(req, 'id'));
    if (!s) return reply.code(404).send({ error: 'not found' });
    if (s.status !== 'running') return reply.code(409).send({ error: s.status });
    await db.query(
      `INSERT INTO record_inputs (org_id, session_id, event) VALUES ($1, $2, $3::jsonb)`,
      [
        U(req).orgId,
        s.id,
        JSON.stringify({
          t: 'inspect',
          n: int((req.body as Input).n),
          ...((req.body as Input).x === undefined
            ? {}
            : { x: int((req.body as Input).x, 0, 4000), y: int((req.body as Input).y, 0, 4000) }),
        }),
      ],
    );
    return reply.code(204).send();
  });

  ui.get('/tests/record/:id', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send('Recording needs permission to edit tests.');
    const id = param(req, 'id');
    const s = isUuid(id)
      ? (
          await db.query(
            `SELECT s.id, s.start_url AS url, a.name AS agent FROM record_sessions s JOIN agents a ON a.id = s.agent_id WHERE s.id = $1 AND s.org_id = $2`,
            [id, U(req).orgId],
          )
        ).rows[0]
      : undefined;
    if (!s) return reply.code(404).send('Recording not found');
    if ((req.query as Input).embed === '1') return page(reply, embedPage(s));
    return page(reply, stagePage(U(req), s));
  });

  // What the page shows: where the recording stands, the steps so far and a counter that changes with each new picture
  ui.get('/tests/record/:id/state', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const s = await live(req, param(req, 'id'));
    if (!s) return reply.code(404).send({ error: 'not found' });
    return reply.header('cache-control', 'no-store').send({
      status: s.status,
      error: s.error,
      // the number of the newest picture (the picture itself is fetched only when this changes)
      seq: (await frameStamps(db, [`rec:${s.id}`], U(req).orgId)).get(`rec:${s.id}`)?.seq ?? 0,
      w: s.width,
      h: s.height,
      url: s.page_url,
      title: s.page_title,
      steps: s.steps,
      choice: s.choice,
      results: s.results.filter((r) => (r as { k?: string })?.k !== 'inspect'),
      // what the inspector asked for is sent once, to the page that has not yet seen it
      ...inspectSince(s.results, Number((req.query as Input).seen)),
      flushed: s.flushed,
      notice: s.notice,
    });
  });

  ui.get('/tests/record/:id/frame.jpg', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send('forbidden');
    const id = param(req, 'id');
    const row = isUuid(id) ? await getFrame(db, `rec:${id}`, U(req).orgId) : undefined;
    if (!row) return reply.code(404).send('no picture yet');
    return reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', 'no-store')
      .send(row.frame);
  });

  ui.post('/tests/record/:id/input', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const id = param(req, 'id');
    let events: Record<string, unknown>[] = [];
    try {
      events = cleanEvents(JSON.parse(String((req.body as Input).events ?? '[]')));
    } catch {
      events = [];
    }
    const s = await live(req, id);
    if (!s) return reply.code(404).send({ error: 'not found' });
    if (s.status !== 'running' && s.status !== 'pending')
      return reply.code(409).send({ error: s.status });
    if (events.length) {
      await db.query(
        `INSERT INTO record_inputs (org_id, session_id, event) SELECT $1, $2, e FROM unnest($3::jsonb[]) AS e`,
        [U(req).orgId, id, events.map((e) => JSON.stringify(e))],
      );
      await hint(db, { key: `rec:${id}` }, null); // the agent's waiting request answers now
    }
    return reply.code(204).send();
  });

  // The list the person was shown for a drop-down is closed (they chose, or looked elsewhere)
  ui.post('/tests/record/:id/choice', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    await db.query('UPDATE record_sessions SET choice = NULL WHERE id = $1 AND org_id = $2', [
      param(req, 'id'),
      U(req).orgId,
    ]);
    return reply.code(204).send();
  });

  // Take a step out of the list (the person made a mistake while recording)
  ui.post('/tests/record/:id/remove', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const i = Number((req.body as Input).index);
    if (!Number.isInteger(i) || i < 0) return reply.code(400).send({ error: 'index' });
    const r = await db.query(
      `UPDATE record_sessions SET steps = steps - $3::int WHERE id = $1 AND org_id = $2 RETURNING id`,
      [param(req, 'id'), U(req).orgId, i],
    );
    return reply.code(r.rowCount ? 204 : 404).send();
  });

  // Correct a step's name or text while recording (the person typed the wrong thing, or wants a clearer name). Nothing else about a step can be changed here.
  ui.post('/tests/record/:id/edit', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const b = req.body as Input;
    const i = Number(b.index);
    if (!Number.isInteger(i) || i < 0) return reply.code(400).send({ error: 'index' });
    const patch: Record<string, string> = {};
    if (typeof b.name === 'string') patch.name = b.name.trim().slice(0, 80);
    if (typeof b.value === 'string') patch.value = b.value.slice(0, 2000);
    if (!Object.keys(patch).length) return reply.code(400).send({ error: 'nothing to change' });
    // only a step that has text can have its text changed; the name is free on every step
    const r = await db.query(
      `UPDATE record_sessions
          SET steps = jsonb_set(steps, ARRAY[$3::text], (steps -> $3::int) ||
                CASE WHEN steps -> $3::int ? 'value' THEN $4::jsonb ELSE $4::jsonb - 'value' END)
        WHERE id = $1 AND org_id = $2 AND steps -> $3::int IS NOT NULL RETURNING id`,
      [param(req, 'id'), U(req).orgId, i, JSON.stringify(patch)],
    );
    return reply.code(r.rowCount ? 204 : 404).send();
  });

  // Ask the recording browser to record what it is holding (the field the person typed in and never left) and wait until it says it has. The answer carries every
  // step recorded so far, so whoever asked (Finish, Add the steps recorded) takes them from here and cannot miss the last one. Gives up after a few seconds, so a
  // browser that has gone away never keeps a person waiting.
  const flushed = async (
    orgId: string,
    id: string,
    waitMs = 4000,
  ): Promise<unknown[] | undefined> => {
    const asked = (
      await db.query(
        `UPDATE record_sessions SET flush_asked = flush_asked + 1 WHERE id = $1 AND org_id = $2 AND status = 'running' RETURNING flush_asked`,
        [id, orgId],
      )
    ).rows[0]?.flush_asked as number | undefined;
    if (asked !== undefined)
      await db.query(
        `INSERT INTO record_inputs (org_id, session_id, event) VALUES ($1, $2, $3::jsonb)`,
        [orgId, id, JSON.stringify({ t: 'flush', n: asked })],
      );
    const until = Date.now() + waitMs;
    for (;;) {
      const r = (
        await db.query(
          `SELECT steps, status, flushed FROM record_sessions WHERE id = $1 AND org_id = $2`,
          [id, orgId],
        )
      ).rows[0];
      if (!r) return undefined;
      if (
        asked === undefined ||
        r.flushed >= asked ||
        r.status !== 'running' ||
        Date.now() >= until
      )
        return cleanRecorded(r.steps);
      await new Promise((ok) => setTimeout(ok, 60));
    }
  };

  // The steps so far, after the browser has recorded what it was holding
  ui.post('/tests/record/:id/flush', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    const id = param(req, 'id');
    if (!isUuid(id)) return reply.code(404).send({ error: 'not found' });
    const steps = await flushed(U(req).orgId, id);
    if (!steps) return reply.code(404).send({ error: 'not found' });
    return reply.send({ steps });
  });

  // Finish (the steps go to the editor) or cancel: the browser is closed and what was kept of the page is deleted.
  ui.post('/tests/record/:id/stop', async (req, reply) => {
    if (!allowed(req)) return reply.code(403).send({ error: 'forbidden' });
    // Finish never takes the steps before the browser has recorded what it was holding; a cancel has no use for them
    if ((req.body as Input | undefined)?.cancel !== 'true' && isUuid(param(req, 'id')))
      await flushed(U(req).orgId, param(req, 'id'));
    const r = await db.query(
      `UPDATE record_sessions SET status = 'ended', ended_at = coalesce(ended_at, now())
       WHERE id = $1 AND org_id = $2 RETURNING id, steps`,
      [param(req, 'id'), U(req).orgId],
    );
    if (!r.rows[0]) return reply.code(404).send({ error: 'not found' });
    await dropFrames(db, [`rec:${r.rows[0].id as string}`]);
    const steps = cleanRecorded(r.rows[0].steps);
    return reply.send({ editor: `/tests/builder#recording=${b64url(steps)}`, steps: steps.length });
  });
}

/** What an agent needs to open a browser for a person who wants to record a test. */
export interface RecordingOrder {
  id: string;
  url: string;
  width: number;
  height: number;
  scripts: string;
  runtime: string;
  [network: string]: unknown;
}

/**
 * The recordings people asked these agents for: the oldest one waiting for each. Each is handed out once. One that cannot be prepared ends as
 * failed, with the reason, so the person sees it and nobody else waits for it.
 */
export async function takeRecordings(
  db: Db,
  cfg: Config,
  agentIds: string[],
): Promise<Map<string, RecordingOrder>> {
  const orders = new Map<string, RecordingOrder>();
  const { rows } = await db.query(
    `UPDATE record_sessions SET status = 'running'
      WHERE status = 'pending' AND id = ANY (ARRAY(
        SELECT DISTINCT ON (agent_id) id FROM record_sessions
         WHERE agent_id = ANY($1::uuid[]) AND status = 'pending' ORDER BY agent_id, created_at))
      RETURNING id, agent_id, org_id, start_url, width, height, network`,
    [agentIds],
  );
  for (const r of rows) {
    try {
      const net = await recordingNetwork(db, cfg, r.org_id, r.start_url, r.network);
      orders.set(r.agent_id, {
        id: r.id,
        url: r.start_url,
        width: r.width,
        height: r.height,
        ...net,
        scripts: recorderScripts(),
        // the runner that tries steps in the live browser: this one, not whatever copy the agent's tests folder was last given
        runtime: (await runtimeSource()) ?? '',
      });
    } catch (e) {
      console.error(`recording ${r.id} could not be prepared:`, (e as Error).message);
      await db.query(
        `UPDATE record_sessions SET status = 'failed', error = $2, ended_at = now() WHERE id = $1`,
        [r.id, 'The recording could not be prepared. Look in the log of the control plane.'],
      );
    }
  }
  return orders;
}

/** An agent that was handed a recording never received it: it waits again. */
export async function returnRecording(db: Db, id: string): Promise<void> {
  await db.query(
    `UPDATE record_sessions SET status = 'pending' WHERE id = $1 AND status = 'running' AND frame_seq = 0`,
    [id],
  );
}

const NET_KEYS = [
  'pw_proxy',
  'pw_proxy_pac',
  'pw_proxy_bypass',
  'pw_proxy_auth',
  'pw_http_credentials',
  'pw_locale',
  'pw_timezone',
  'pw_color_scheme',
  'pw_user_agent',
] as const;

/** The network settings a recording form sends, cleaned: null when the person left the team's. */
export function recordingNetworkFrom(b: Input): Record<string, string> | null {
  if (b.net_custom !== 'on') return null;
  const out: Record<string, string> = {};
  for (const k of NET_KEYS) {
    const v = String(b[k] ?? '').trim();
    if (v) out[k] = v;
  }
  return out;
}

/** How a recording's browser reaches sites: its own choice, else the team's browser settings; proxies named with @ and secrets filled in. */
export async function recordingNetwork(
  db: Db,
  cfg: Config,
  orgId: string,
  url: string,
  own: unknown,
): Promise<{
  proxy?: string;
  proxy_pac?: string;
  proxy_bypass?: string;
  proxy_auth?: string;
  site_auth?: string;
  locale?: string;
  timezone?: string;
  color_scheme?: string;
  user_agent?: string;
}> {
  const team = await teamBrowserSettings(db, orgId);
  const chosen = (own && typeof own === 'object' ? own : team) as Record<string, unknown>;
  const config: Record<string, unknown> = {};
  if (chosen.pw_proxy) config.proxy = String(chosen.pw_proxy);
  if (chosen.pw_proxy_pac) config.pw_proxy_pac = String(chosen.pw_proxy_pac);
  if (chosen.pw_proxy_bypass) config.pw_proxy_bypass = String(chosen.pw_proxy_bypass);
  // sign-ins: the recording's own, else the team's, even when the recording chose its own proxy
  for (const k of ['pw_proxy_auth', 'pw_http_credentials'] as const) {
    const v = chosen[k] ?? team[k];
    if (v) config[k] = String(v);
  }
  // how the page looks to the browser: the recording's own choice, else the team's, one setting at a time
  const look: Record<string, string> = {};
  for (const k of ['pw_locale', 'pw_timezone', 'pw_color_scheme', 'pw_user_agent'] as const) {
    const v = chosen[k] ?? team[k];
    if (v) look[k] = String(v);
  }
  const lookOut = cleanSettings(look);
  const lookFields = {
    ...(lookOut.pw_locale ? { locale: String(lookOut.pw_locale) } : {}),
    ...(lookOut.pw_timezone ? { timezone: String(lookOut.pw_timezone) } : {}),
    ...(lookOut.pw_color_scheme ? { color_scheme: String(lookOut.pw_color_scheme) } : {}),
    ...(lookOut.pw_user_agent ? { user_agent: String(lookOut.pw_user_agent) } : {}),
  };
  if (!Object.keys(config).length) return lookFields;
  const c = (await resolveJob(db, cfg, orgId, { type: 'browser', target: url, config }))
    .config as Record<string, unknown>;
  const s = (k: string) => (typeof c[k] === 'string' && c[k] ? (c[k] as string) : undefined);
  const bypass = s('pw_proxy_bypass');
  // a sign-in whose secret is missing is left out: the browser then shows the proxy's or site's refusal, which the recording explains
  const auth = (k: string) => {
    const v = s(k);
    return v && !/\{\{\s*secret\./.test(v) ? v : undefined;
  };
  return {
    ...lookFields,
    ...(auth('pw_proxy_auth') ? { proxy_auth: auth('pw_proxy_auth') } : {}),
    ...(auth('pw_http_credentials') ? { site_auth: auth('pw_http_credentials') } : {}),
    ...(s('proxy') ? { proxy: s('proxy') } : {}),
    ...(s('pw_proxy_pac') ? { proxy_pac: s('pw_proxy_pac') } : {}),
    ...(bypass
      ? {
          proxy_bypass: bypass
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .join(','),
        }
      : {}),
  };
}

/** A notice from the recording browser: one of the kinds it sends, with its sentence cut short. Shown as text, never as markup. */
function cleanNotice(n: unknown): string | null {
  if (!n || typeof n !== 'object') return null;
  const o = n as Record<string, unknown>;
  if (!['sso', 'proxy-auth', 'site-auth'].includes(String(o.kind))) return null;
  const t = typeof o.text === 'string' ? o.text.trim().slice(0, 600) : '';
  return t ? JSON.stringify({ kind: o.kind, text: t }) : null;
}

export function registerRecordingAgent(api: FastifyInstance, db: Db): void {
  const own = async (req: FastifyRequest) => {
    const id = param(req, 'id');
    if (!isUuid(id)) return undefined;
    return (
      await db.query(
        `SELECT id, org_id, status, (ui_seen_at < now() - $3 * interval '1 millisecond' OR created_at < now() - $4 * interval '1 millisecond') AS over
         FROM record_sessions WHERE id = $1 AND agent_id = $2`,
        [id, req.agent!.id, IDLE_MS, MAX_AGE_MS],
      )
    ).rows[0] as { id: string; org_id: string; status: string; over: boolean } | undefined;
  };

  // What the agent saw: a new picture, steps recorded since last time, the page it is on, or that it could not start
  api.post('/record/:id/state', { bodyLimit: 700 * 1024 }, async (req, reply) => {
    const s = await own(req);
    if (!s) return reply.code(404).send({ error: 'not found' });
    if (s.status !== 'running') return reply.send({ end: true });
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    // an agent with the channel open sends its pictures there; one without sends them here
    const frame = jpegFromBase64(b.frame);
    if (frame) await putFrame(db, `rec:${s.id}`, s.org_id, frame);
    const add = cleanRecorded(b.add_steps);
    const choice = cleanChoice(b.choice);
    const results = cleanResults(b.results);
    const failed = b.status === 'failed';
    const nothingElse =
      !add.length &&
      !choice &&
      !results.length &&
      !failed &&
      !(typeof b.url === 'string' && b.url) &&
      !(typeof b.title === 'string' && b.title) &&
      !int(b.flushed, 0, 2000000000) &&
      !cleanNotice(b.notice);
    // only a picture: the session row is left alone (it used to be rewritten, steps and all, several times a second)
    if (nothingElse) return reply.send({ end: false });
    await db.query(
      `UPDATE record_sessions SET
         page_url = COALESCE($2, page_url), page_title = COALESCE($3, page_title),
         steps = steps || $4::jsonb, choice = COALESCE($7::jsonb, choice),
         results = (SELECT COALESCE(jsonb_agg(e ORDER BY o), '[]'::jsonb) FROM jsonb_array_elements(results || $8::jsonb) WITH ORDINALITY AS t(e, o) WHERE o > jsonb_array_length(results || $8::jsonb) - 300),
         status = CASE WHEN $5 THEN 'failed' ELSE status END, error = CASE WHEN $5 THEN $6 ELSE error END,
         ended_at = CASE WHEN $5 THEN now() ELSE ended_at END,
         flushed = GREATEST(flushed, $9), notice = COALESCE($10::jsonb, notice)
       WHERE id = $1`,
      [
        s.id,
        // an empty address or title is "nothing new", not "clear it": the page address was being blanked by a report that had none
        typeof b.url === 'string' && b.url ? b.url.slice(0, 2000) : null,
        typeof b.title === 'string' && b.title ? b.title.slice(0, 300) : null,
        JSON.stringify(add),
        failed,
        failed ? text(b.error, 300) || 'The browser could not be started.' : null,
        choice ? JSON.stringify(choice) : null,
        JSON.stringify(results),
        int(b.flushed, 0, 2000000000),
        cleanNotice(b.notice),
      ],
    );
    return reply.send({ end: false });
  });

  // What the person did since `after`. Waits briefly for something, so a click reaches the browser within a fraction of a second.
  // Events up to `after` are deleted: the agent has them.
  api.get('/record/:id/inputs', async (req, reply) => {
    const q = req.query as Input;
    const after = Math.max(0, Number(q.after) || 0);
    const wait = Math.min(Math.max(Number(q.wait) || 0, 0), 20);
    const deadline = Date.now() + wait * 1000;
    const first = await own(req);
    if (!first) return reply.code(404).send({ error: 'not found' });
    if (after)
      await db.query('DELETE FROM record_inputs WHERE session_id = $1 AND id <= $2', [
        first.id,
        after,
      ]);
    for (;;) {
      const s = await own(req);
      if (s?.status !== 'running' || s.over) {
        if (s && s.status === 'running')
          await db.query(
            `UPDATE record_sessions SET status = 'ended', ended_at = now() WHERE id = $1`,
            [s.id],
          );
        if (s) await dropFrames(db, [`rec:${s.id}`]);
        return reply.send({ end: true, events: [] });
      }
      const rows = (
        await db.query(
          'SELECT id, event FROM record_inputs WHERE session_id = $1 AND id > $2 ORDER BY id LIMIT 200',
          [s.id, after],
        )
      ).rows;
      if (rows.length || Date.now() >= deadline || req.raw.destroyed)
        return reply
          .header('cache-control', 'no-store')
          .send({ end: false, events: rows.map((r) => ({ ...r.event, id: Number(r.id) })) });
      // woken the moment the person does something (see the input route); without the hub, look again shortly
      const hub = hubFor(db);
      if (hub) await hub.waitFor(`rec:${s.id}`, Math.min(1000, Math.max(0, deadline - Date.now())));
      else await new Promise((r) => setTimeout(r, 80));
    }
  });
}
