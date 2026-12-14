// One recording session: a browser the agent opens so a person can drive it from the VantageProbe page. Started by the agent (record.go), which
// passes the start page, the picture size and the page-watching scripts, and relays everything over this process's stdin and stdout, one JSON
// object per line.
//
//   to the agent:   {t:"frame", jpeg}   a picture of the page            {t:"step", step}   something the person did, as a test step
//                   {t:"choice", choice}   a drop-down was opened and needs a list drawn for it
//                   {t:"result", result}   how a step the editor asked to try went, or how many elements a target finds
//                   {t:"nav", url, title}                                {t:"error", message}
//                   {t:"notice", kind, message}   something the person should know: a sign-in page it went through, a password a proxy or site asked for
//   from the agent: {t:"mouse"|"press"|"type"|"insert"|"goto"|"back"|"reload"|"pick"|"assert"|"run"|"probe"|"inspect", ...}   what the person did in the picture   {t:"stop"}
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const [, , startUrl, widthArg, heightArg, scriptsFile] = process.argv;
const width = Number(widthArg) || 1280;
const height = Number(heightArg) || 720;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const fail = (message) => {
  out({ t: 'error', message: String(message).split('\n')[0].slice(0, 300) });
  process.exit(1);
};

let chromium;
// Playwright is installed with the tests, so it is found from there and not from where this file was written
const require = createRequire(path.join(process.env.VANTAGEPROBE_TESTS_DIR || process.cwd(), 'package.json'));
for (const name of ['@playwright/test', 'playwright']) {
  try {
    ({ chromium } = require(name));
    break;
  } catch {
    /* try the next one */
  }
}
if (!chromium) fail('This agent has no Playwright installed, so it cannot record.');

// What watches the page, and how a click in the picture becomes a check: the Chrome extension's own scripts, so both record alike.
const watcher = fs.readFileSync(scriptsFile, 'utf8');
// <page-glue>  (the conformance tests inject exactly this, so keep it one self-contained template literal)
const glue = `;(function () {
  // kept on the document, not the window: a window the page opens starts as an empty document and keeps its window when it goes to its address, and the
  // listeners belong to the document that was there first
  if (document.__vantageprobeWatching) return;
  document.__vantageprobeWatching = true;
  // A window that closes itself on a click takes with it steps still on their way to the agent (the one for that click, and the field typed in before it). While
  // recording, it closes a moment later: the page cannot tell, and the step arrives first.
  if (window.top === window && typeof window.close === 'function' && !window.close.__vantageprobe) {
    var closeNow = window.close;
    window.close = function () { var self = this; setTimeout(function () { closeNow.call(self); }, 300); };
    window.close.__vantageprobe = true;
  }
  // what the page looked like when the step happened goes with it: a click that leaves the page (a "No" on "Stay signed in?") has moved on by the time the agent looks
  function seen() {
    if (window.top !== window) return undefined;
    try {
      var typing = Array.prototype.some.call(
        document.querySelectorAll('input:not([type]),input[type=text],input[type=email],input[type=password],input[type=tel],input[type=number],textarea'),
        function (el) { return el.offsetWidth > 0 && el.offsetHeight > 0 && getComputedStyle(el).visibility !== 'hidden'; },
      );
      return { url: location.href, typing: typing, text: (document.title + ' ' + (document.body ? document.body.innerText : '')).slice(0, 4000) };
    } catch (e) {
      return undefined;
    }
  }
  var w = self.__vantageprobeWatch({ enabled: function () { return true; }, send: function (s) { var p = seen(); if (p && s && typeof s === 'object') s.__seen = p; window.__vantageprobeStep(s); } });
  window.__vantageprobeSync = w.sync;
  window.__vantageprobeFlush = w.flush;
  // a check, or a hover, on something inside an iframe is made in that frame: the agent works out which frame is under the point and asks it
  window.__vantageprobeAssert = function (what, x, y) {
    var el = what === 'url' ? document.body : (w.at ? w.at(x, y) : document.elementFromPoint(x, y));
    if (!el) return;
    if (what === 'visible') w.assertVisible(el); else if (what === 'text') w.assertText(el); else if (what === 'hover') w.hover(el); else w.assertState(what, el);
  };
  // what is under a point, for the inspector: asked in the frame that holds it
  window.__vantageprobeDescribe = function (x, y) {
    var el = w.at ? w.at(x, y) : document.elementFromPoint(x, y);
    return el && w.describeAt ? w.describeAt(el) : null;
  };
  // the drop-down list and the rest are for the page itself
  if (window.top !== window) return;
  window.__vantageprobeOutline = w.outline;
  // A drop-down list is drawn by the browser itself and does not appear in the picture, so VantageProbe shows its own: the page is told the options
  window.__vantageprobePick = function (x, y, label) {
    var el = document.elementFromPoint(x, y), s = el && el.closest && el.closest('select');
    if (s) w.choose(s, label);
  };
  document.addEventListener('mousedown', function (e) {
    var s = e.isTrusted && e.target && e.target.closest ? e.target.closest('select') : null;
    if (!s || s.multiple || s.size > 1) return;
    e.preventDefault();
    var r = s.getBoundingClientRect();
    window.__vantageprobeChoice({
      options: Array.prototype.map.call(s.options, function (o) { return { label: o.label || o.text, off: o.disabled }; }),
      index: s.selectedIndex, x: r.left, y: r.top, w: r.width, h: r.height,
    });
  }, true);
})();`;
// </page-glue>

// How the recording browser reaches sites: what the team (or this recording) chose in the browser settings, else the agent's own proxy.
// VANTAGEPROBE_PROXY is "direct" or a proxy URL; VANTAGEPROBE_PROXY_PAC a proxy auto-configuration file; VANTAGEPROBE_PROXY_BYPASS hosts that skip the proxy.
const chosen = (process.env.VANTAGEPROBE_PROXY || '').trim();
const pac = chosen ? '' : (process.env.VANTAGEPROBE_PROXY_PAC || '').trim();
const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
const proxy = chosen === 'direct' || pac ? '' : chosen || envProxy;
const bypass = [chosen ? '' : process.env.NO_PROXY || process.env.no_proxy || '', process.env.VANTAGEPROBE_PROXY_BYPASS || ''].filter(Boolean).join(',');
// Sign-ins from the browser settings, passwords already filled in from secrets: "user:password".
const pair = (v) => {
  const i = String(v || '').indexOf(':');
  return i > 0 ? { username: v.slice(0, i), password: v.slice(i + 1) } : null;
};
const proxyAuth = pair(process.env.VANTAGEPROBE_PROXY_AUTH);
const siteAuth = pair(process.env.VANTAGEPROBE_SITE_AUTH);
// how the page sees the browser, from the recording's own choice or the team's browser settings
const look = {
  ...(process.env.VANTAGEPROBE_LOCALE ? { locale: process.env.VANTAGEPROBE_LOCALE } : {}),
  ...(process.env.VANTAGEPROBE_TIMEZONE ? { timezoneId: process.env.VANTAGEPROBE_TIMEZONE } : {}),
  ...(process.env.VANTAGEPROBE_COLOR_SCHEME ? { colorScheme: process.env.VANTAGEPROBE_COLOR_SCHEME } : {}),
  ...(process.env.VANTAGEPROBE_USER_AGENT ? { userAgent: process.env.VANTAGEPROBE_USER_AGENT } : {}),
};
const notice = (kind, message) => out({ t: 'notice', kind, message });
function proxyOption(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    fail('The proxy for recording is not a URL such as http://proxy.corp:3128.');
  }
  return {
    server: u.protocol + '//' + u.host,
    ...(u.username
      ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) }
      : proxyAuth
        ? proxyAuth
        : {}),
    ...(bypass ? { bypass } : {}),
  };
}
let browser;
// Some sites (and proxies in front of them) end an HTTP/2 connection with a protocol error that the same site does not give over HTTP/1.1.
// The first page is retried once with HTTP/2 off.
let http2Off = false;
const sandbox = process.env.MONITOR_CHROMIUM_SANDBOX === '1';
async function launchBrowser() {
  return chromium.launch({
    headless: true,
    // the agent turns Chromium's sandbox on where it works, as for browser checks
    chromiumSandbox: sandbox,
    // the same override browser checks honour, for a machine whose Chrome is not where Playwright looks
    ...(process.env.MONITOR_CHROME_PATH ? { executablePath: process.env.MONITOR_CHROME_PATH } : {}),
    args: [...(process.env.MONITOR_CHROME_PATH && !sandbox ? ['--no-sandbox'] : []), ...(http2Off ? ['--disable-http2'] : []), ...(pac ? ['--proxy-pac-url=' + pac] : []), ...(chosen === 'direct' ? ['--no-proxy-server'] : [])],
    ...(proxy
      ? { proxy: proxyOption(proxy) }
      : pac && proxyAuth
        ? // Playwright answers a proxy's request for a password only with the credentials of the proxy it was launched with, and Chromium lets the
          // PAC file win over that proxy: a placeholder nothing connects to carries the sign-in, and the proxy the PAC file picks gets it.
          { proxy: { server: 'http://127.0.0.1:9', ...proxyAuth } }
        : {}),
  });
}
try {
  browser = await launchBrowser();
} catch (e) {
  fail('The browser could not be started: ' + e.message);
}
// <frame-chain>  (the conformance tests use exactly this)
// How a frame is reached from the page: one "frame=<css of its iframe>" for each document it is inside, outermost first. The iframe is named by what is stable about
// it (its name, id, title or address) when that finds only it, and by its place among the iframes when nothing does.
const frameChain = async function (frame) {
  const chain = [];
  for (let f = frame; f && f.parentFrame(); f = f.parentFrame()) {
    const el = await f.frameElement().catch(() => null);
    if (!el) return null;
    const sel = await el.evaluate((node) => {
      const q = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
      const tries = [];
      if (node.getAttribute('name')) tries.push('iframe[name=' + q(node.getAttribute('name')) + ']');
      if (node.id) tries.push('iframe[id=' + q(node.id) + ']');
      if (node.getAttribute('title')) tries.push('iframe[title=' + q(node.getAttribute('title')) + ']');
      if (node.getAttribute('src')) tries.push('iframe[src=' + q(node.getAttribute('src')) + ']');
      const doc = node.ownerDocument;
      const unique = tries.find((t) => {
        try {
          return doc.querySelectorAll(t).length === 1;
        } catch {
          return false;
        }
      });
      return unique || 'iframe >> nth=' + [...doc.querySelectorAll('iframe')].indexOf(node);
    });
    chain.unshift('frame=' + sel);
  }
  return chain;
};
// </frame-chain>

// <frame-at>  (the conformance tests use exactly this)
// The frame under a point of the picture, and where that point is inside it: the picture is of the page, and a check made on something in an iframe has to be made
// in that frame, with the point measured from its corner.
const frameAt = async function (page, x, y) {
  let frame = page.mainFrame();
  let px = x;
  let py = y;
  for (let depth = 0; depth < 8; depth++) {
    const handle = await frame
      .evaluateHandle(([ax, ay]) => {
        let el = document.elementFromPoint(ax, ay);
        while (el && el.shadowRoot) {
          const inner = el.shadowRoot.elementFromPoint(ax, ay);
          if (!inner || inner === el) break;
          el = inner;
        }
        return el && el.tagName === 'IFRAME' ? el : null;
      }, [px, py])
      .catch(() => null);
    const el = handle && handle.asElement();
    if (!el) return { frame, x: px, y: py };
    const child = await el.contentFrame();
    const at = await el.evaluate((node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left + node.clientLeft, top: r.top + node.clientTop };
    });
    if (!child) return { frame, x: px, y: py };
    px -= at.left;
    py -= at.top;
    frame = child;
  }
  return { frame, x: px, y: py };
};
// </frame-at>

// The page steps and what the person does act on: the page itself, or a tab that steps opened (a link that opens a new tab, a sign-in window) for as long as it is open.
let runPage = null;
const captured = new Map(); // values steps captured, kept between runs so one step can be run on its own after the one that captured
const here = () => (runPage && !runPage.isClosed() ? runPage : page);
let context;
let page;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Run something in every frame of every page the browser has open (the page, the tabs it opened, the documents inside them). */
async function everyFrame(fn) {
  for (const p of context.pages()) for (const f of p.frames()) await f.evaluate(fn).catch(() => undefined);
}
/** Record what the watchers are holding (a field typed in and not left, a press not yet told from a click) and let it reach the agent, before anything ends. */
async function flushAll() {
  await everyFrame(() => window.__vantageprobeFlush && window.__vantageprobeFlush());
  await sleep(80);
}
// While steps are being tried, the page is driven by the runner and not by the person: what the watcher sees then is not recorded.
let busy = 0;
let quietUntil = 0;
async function quietly(fn) {
  busy++;
  try {
    return await fn();
  } finally {
    // typed text and the last click belong to the runner; without this they would be recorded when the person next clicks
    await everyFrame(() => window.__vantageprobeSync && window.__vantageprobeSync());
    quietUntil = Date.now() + 700;
    busy--;
  }
}
let cdp;
let latest = null;
let timer = null;
let lastSent = 0;

// What a page the person can be on reports: its dialogs are accepted (so nothing waits for an answer nobody can give), and its address goes to the address bar while it is the one shown.
// What the page said in its console, and what failed to load, kept for the inspector: the last few, each cut short, never what a request carried
const consoleLog = [];
const logged = (kind, text) => {
  consoleLog.push({ kind, text: String(text).replace(/\s+/g, ' ').slice(0, 300), at: Date.now() });
  if (consoleLog.length > 200) consoleLog.shift();
};
/** What a download check looks for: the file's name, or only its kind when the name changes every time (a date or a number in it). */
function downloadMatch(name) {
  const ext = (/(\.[A-Za-z0-9]{1,8})$/.exec(name) || [])[1] || '';
  return /\d{4,}/.test(name) && ext ? ext : name;
}

// A proxy or a site that asks the browser itself for a user name and password (a 407 or a 401 with a sign-in scheme), said once each.
const asked = new Set();
let onProxyRefused = null; // while the start page opens: a proxy that wants a password ends the wait at once, rather than after 30 seconds
const proxyText = (how) =>
  proxyAuth || /@/.test(proxy || '')
    ? 'The proxy refused the user name and password in the browser settings' + how + '. Check the secret that Proxy sign-in names.'
    : 'The proxy asks for a user name and password' + how + '. Add them in the browser settings under Proxy sign-in, as user:{{secret.NAME}}, and start the recording again.';
async function signInAsked(r) {
  const proxyAsked = r.status() === 407;
  const scheme = ((await r.headerValue(proxyAsked ? 'proxy-authenticate' : 'www-authenticate')) || '').split(/[\s,]/)[0];
  if (!proxyAsked && !scheme) return; // a 401 from a page's own sign-in, not the browser's box
  const host = (() => {
    try {
      return new URL(r.url()).host;
    } catch {
      return '';
    }
  })();
  const key = (proxyAsked ? 'proxy ' : 'site ') + host;
  if (asked.has(key)) return;
  asked.add(key);
  const how = scheme ? ' (' + scheme + ')' : '';
  let text;
  if (proxyAsked) text = proxyText(how);
  else
    text = siteAuth
      ? host + ' refused the HTTP sign-in from the browser settings' + how + '. Check the secret it names.'
      : host + ' asks for a sign-in in the browser\u2019s own box' + how + '. Add it in the browser settings under HTTP sign-in, as user:{{secret.NAME}}, and start the recording again; runs of the test use the same sign-in.';
  notice(proxyAsked ? 'proxy-auth' : 'site-auth', text);
  if (proxyAsked && onProxyRefused) onProxyRefused(text);
}

// Identity providers: a recording that goes through one of their sign-in pages is told what will happen with what it records there.
const PROVIDERS = [
  [/^login\.(microsoftonline|windows|live)\.(com|net)$/, 'Microsoft'],
  [/^accounts\.google\.com$/, 'Google'],
  [/(^|\.)okta(preview)?\.com$/, 'Okta'],
  [/(^|\.)auth0\.com$/, 'Auth0'],
  [/(^|\.)onelogin\.com$/, 'OneLogin'],
  [/(^|\.)pingone\.(com|eu|asia)$|(^|\.)pingidentity\.com$/, 'Ping'],
  [/(^|\.)duosecurity\.com$/, 'Duo'],
  [/^signin\.aws\.amazon\.com$|\.awsapps\.com$/, 'AWS'],
];
/** The identity provider a sign-in page belongs to: by its host, or by the shape of its address (ADFS, Keycloak, SAML, OAuth). */
function providerOf(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const hit = PROVIDERS.find(([re]) => re.test(host));
  if (hit) return hit[1];
  if (/^\/adfs\/(ls|oauth2)\b/i.test(u.pathname)) return 'AD FS';
  if (/\/realms\/[^/]+\/(protocol\/(openid-connect|saml)|login-actions)\b/.test(u.pathname)) return 'Keycloak';
  if (u.searchParams.has('SAMLRequest')) return 'a SAML sign-in';
  if (/\/(oauth2?|connect|openid-connect)\/(v2\.0\/)?authorize\b/i.test(u.pathname) && u.searchParams.has('client_id')) return 'an OAuth sign-in';
  return null;
}
let ssoShown = null;
function sawAddress(url) {
  const who = providerOf(url);
  if (who && who !== ssoShown) {
    ssoShown = who;
    notice(
      'sso',
      'Signing in through ' + who + '. Its pages are recorded like any other: a password field is kept as a secret, never as what you type. ' +
        'Questions it asks only sometimes, such as \u201cStay signed in?\u201d or \u201cPick an account\u201d, are recorded as optional steps, so a run that is not asked still passes. ' +
        'A code from an authenticator app or a text message can be filled in by a step (one-time code, or code from a message).',
    );
  }
}
// On a sign-in page, a question that is asked only some of the time. A page with a field to type in (a user name, a password, a code) is the sign-in
// itself, even when it has a "Keep me signed in" box, and its steps are never optional.
const SOMETIMES = /stay signed in|keep me signed in|remember (me|this (device|browser))|trust this (device|browser)|don\u2019?'?t ask again|pick an account|choose an account|use another account|which account|more information required|protect your account|skip for now|set up later|not now/i;
async function askedSometimes(frame, at) {
  const seen =
    at && typeof at.url === 'string'
      ? at
      : await frame
          .page()
          .evaluate(() => {
            const typing = [...document.querySelectorAll('input:not([type]),input[type=text],input[type=email],input[type=password],input[type=tel],input[type=number],textarea')].some(
              (el) => el.offsetWidth > 0 && el.offsetHeight > 0 && getComputedStyle(el).visibility !== 'hidden',
            );
            return { url: location.href, typing, text: (document.title + ' ' + (document.body ? document.body.innerText : '')).slice(0, 4000) };
          })
          .catch(() => ({ url: '', typing: true, text: '' }));
  if (!providerOf(seen.url)) return false;
  return !seen.typing && SOMETIMES.test(String(seen.text || ''));
}

function watchTab(tab, injected = false) {
  // a file the page gives the person is recorded as a check that it downloaded (the click that started it is already a step)
  tab.on('download', (d) => {
    if (busy || Date.now() < quietUntil) return;
    const name = d.suggestedFilename();
    out({ t: 'step', step: { action: 'assertDownload', name: 'Check ' + name + ' downloaded', value: downloadMatch(name) } });
  });
  tab.on('console', (m) => logged(m.type(), m.text()));
  tab.on('pageerror', (err) => logged('error', 'Uncaught ' + (err && err.message ? err.message : err)));
  tab.on('requestfailed', (r) => logged('network', r.method() + ' ' + r.url().split('?')[0] + ' failed: ' + ((r.failure() || {}).errorText || 'unknown')));
  tab.on('response', (r) => {
    if (r.status() >= 400) logged('network', r.request().method() + ' ' + r.url().split('?')[0] + ' answered ' + r.status());
    if ((r.status() === 401 || r.status() === 407) && r.request().isNavigationRequest()) signInAsked(r).catch(() => undefined);
  });
  tab.on('dialog', (d) => d.accept().catch(() => undefined));
  // A window the page opens (window.open) does not get the page watcher on the document it goes to, only on the empty one it starts as, so it is put there by hand, every
  // time the window loads something (the watcher is only added to a document once)
  if (injected) {
    const put = async () => {
      for (const f of tab.frames()) await f.addScriptTag({ content: watcher + glue }).catch(() => undefined);
    };
    tab.on('domcontentloaded', put);
    put();
  }
  tab.on('framenavigated', (f) => {
    if (f === tab.mainFrame() && tab === here()) out({ t: 'nav', url: f.url() });
    if (f === tab.mainFrame()) sawAddress(f.url());
  });
  tab.on('load', async () => {
    if (tab === here()) out({ t: 'nav', url: tab.url(), title: await tab.title().catch(() => '') });
  });
}

// A browser with nothing in it: no cookies, storage or cache. Started once, and again whenever the person wants a clean start, so a pop-up that
// shows once, or an item already in the basket, shows again.
async function startContext() {
  const made = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, ...look, ...(siteAuth ? { httpCredentials: siteAuth } : {}) });
  await made.addInitScript({ content: watcher + glue });
  const tab = await made.newPage();
  await made.exposeBinding('__vantageprobeChoice', (source, choice) => {
    if (choice && typeof choice === 'object') out({ t: 'choice', choice });
  });
  await made.exposeBinding('__vantageprobeStep', async (source, step) => {
    // what the runner does while a step is tried is not something the person did, so it is not recorded as a step
    if (busy || Date.now() < quietUntil) return;
    if (!step || typeof step !== 'object') return;
    // a step in a frame names the frame, so the runner looks for its targets there
    if (source.frame && source.frame !== source.page.mainFrame()) {
      const chain = await frameChain(source.frame);
      if (!chain) return; // the frame went away
      const prefix = chain.join(' >>> ') + ' >>> ';
      for (const f of ['targets', 'via', 'to']) if (Array.isArray(step[f])) step[f] = step[f].map((t) => prefix + t);
    }
    const at = step.__seen;
    delete step.__seen;
    if (source.frame && (await askedSometimes(source.frame, at))) {
      step.optional = true;
      if (!/\(if asked\)$/.test(step.name || '')) step.name = (step.name || 'Step') + ' (if asked)';
    }
    out({ t: 'step', step });
  });
  // A tab or window the page opens (a link with target=_blank, window.open, a sign-in popup) is recorded as it happens: the picture and what the person does follow
  // it, its steps are recorded in order, and when it closes they are back on the page that opened it. The runner follows the same way.
  made.on('page', async (popup) => {
    if (popup === tab || busy) return; // while steps run, the runner follows a new tab itself
    try {
      const from = await popup.opener().catch(() => null);
      await popup.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => undefined);
      if (popup.isClosed()) return;
      await popup.setViewportSize({ width, height }).catch(() => undefined); // the picture is the size of the page, so a point in it is a point in the tab
      watchTab(popup, true);
      await popup.evaluate(() => (window.__vantageprobeEarlyClicks = true)).catch(() => undefined); // a window that may close itself on a click: its clicks are recorded at the press
      runPage = popup;
      await show(popup);
      popup.once('close', () => {
        if (runPage !== popup) return;
        runPage = from && !from.isClosed() && from !== page ? from : null;
        show(here()).catch(() => undefined);
        out({ t: 'nav', url: here().url() });
      });
      out({ t: 'nav', url: popup.url() });
    } catch {
      /* the tab went away */
    }
  });
  watchTab(tab);

  const session = await attachScreencast(made, tab);
  context = made;
  page = tab;
  cdp = session;
}
await startContext();

// Pictures: Chromium sends one whenever the page changes; at most five a second go on to the person.
async function attachScreencast(ctx, tab) {
  const session = await ctx.newCDPSession(tab);
  session.on('Page.screencastFrame', ({ data, sessionId }) => {
    latest = data;
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      lastSent = Date.now();
      if (latest) out({ t: 'frame', jpeg: latest });
      latest = null;
    }, Math.max(0, 180 - (Date.now() - lastSent)));
  });
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
  return session;
}

async function show(tab) {
  await cdp.send('Page.stopScreencast').catch(() => undefined);
  cdp = await attachScreencast(context, tab);
}

// Throw the browser's state away and open the start page again.
async function reset() {
  runPage = null;
  captured.clear();
  const old = context;
  await startContext();
  await old.close().catch(() => undefined);
  await openStart();
}

const isHttp2Error = (e) => /ERR_(HTTP2|SPDY|QUIC)_[A-Z_]+/.test(String(e && e.message));
// The start page; when it fails over HTTP/2, the browser is started again with HTTP/2 off and the page is tried once more.
async function openStart() {
  try {
    const res = await Promise.race([
      page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }),
      new Promise((resolve, reject) => {
        onProxyRefused = (text) => reject(Object.assign(new Error(text), { netCode: 'PROXY_AUTH' }));
      }),
    ]).finally(() => {
      onProxyRefused = null;
    });
    // a plain-HTTP page through a proxy that wants a password loads the proxy's 407 page, often before the response above is looked at
    if (res && res.status() === 407) {
      const scheme = ((await res.headerValue('proxy-authenticate').catch(() => '')) || '').split(/[\s,]/)[0];
      throw Object.assign(new Error(proxyText(scheme ? ' (' + scheme + ')' : '')), { netCode: 'PROXY_AUTH' });
    }
  } catch (e) {
    if (e.netCode === 'PROXY_AUTH') throw e;
    if (!isHttp2Error(e) || http2Off) throw e;
    http2Off = true;
    const old = browser;
    browser = await launchBrowser();
    await startContext();
    await old.close().catch(() => undefined);
    process.stderr.write('record: the site ended the HTTP/2 connection with a protocol error; trying once over HTTP/1.1\n');
    try {
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
    } catch (e2) {
      // both ways refused: not a matter of the HTTP version. Sites do this to browsers they do not trust, often by the address they come from.
      const why = /Timeout/.test(String(e2.message)) ? 'did not answer over HTTP/1.1 either' : 'refused over HTTP/1.1 too';
      const refused = new Error('the site closed the HTTP/2 connection and ' + why + '; it is probably refusing this agent’s network or an automated browser');
      refused.netCode = 'ERR_HTTP2_PROTOCOL_ERROR';
      throw refused;
    }
  }
}

try {
  await openStart();
} catch (e) {
  if (e.netCode === 'PROXY_AUTH') fail(e.message);
  const code = e.netCode || (String(e.message).match(/net::(ERR_[A-Z0-9_]+)/) || [])[1];
  fail('Could not open ' + startUrl + (code ? ' (' + code + ')' : '') + ': ' + e.message);
}
out({ t: 'step', step: { action: 'goto', name: 'Open the page', value: startUrl } });

// Trying steps from the editor uses the very runner a deployed test uses (tests/vantageprobe-steps.ts), loaded when first needed. It is TypeScript, which Node
// reads itself from 22.18 on; the agent image has that, and an older Node says so.
let runtime;
async function loadRuntime() {
  if (runtime) return runtime;
  // the runner the control plane sent with the session when there is one; a copy in the tests folder may be older than the editor
  const file = path.join(process.env.VANTAGEPROBE_RUNTIME_DIR || process.env.VANTAGEPROBE_TESTS_DIR || process.cwd(), 'vantageprobe-steps.ts');
  try {
    runtime = await import(pathToFileURL(file).href);
  } catch (e) {
    out({ t: 'result', result: { k: 'note', message: `The steps cannot be tried on this agent: its Node ${process.version} cannot read the test runtime (${String(e.message).split('\n')[0].slice(0, 120)}). Node 22.18 or later can.` } });
    throw e;
  }
  return runtime;
}
// eslint-disable-next-line no-control-regex
const plain = (m) => String(m ?? '').replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter((l) => l.trim()).slice(0, 2).join(' · ').slice(0, 400);

async function tryHighlight(loc) {
  try {
    await loc.first().scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => undefined);
    await loc.first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const d = document.createElement('div');
      d.style.cssText = `position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:3px solid #e11d48;background:rgba(225,29,72,.14);border-radius:4px;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 6}px;height:${r.height + 6}px`;
      document.documentElement.appendChild(d);
      setTimeout(() => d.remove(), 2500);
    });
  } catch {
    /* the picture is only a help */
  }
}

async function runSteps(e) {
  const rt = await loadRuntime();
  // a clean browser first, then the steps from the top: the earlier ones put it back where this one needs it
  if (e.fresh) {
    try {
      await reset();
    } catch (err) {
      out({ t: 'result', result: { k: 'done', run: e.run, ok: false, error: plain('The clean browser could not open ' + startUrl + ': ' + err.message) } });
      return;
    }
  }
  const picked = new Map();
  const monitor = {
    fallbacks: [],
    shot: async () => undefined,
    group: () => undefined,
    picked: (p) => picked.set(p.step, p),
    timed: async (name, fn) => {
      const i = Number(name.slice(0, 4)) / 10 - 1;
      out({ t: 'result', result: { k: 'step', run: e.run, i, state: 'running', ms: 0 } });
      const began = Date.now();
      try {
        const r = await fn();
        const p = picked.get(name);
        out({ t: 'result', result: { k: 'step', run: e.run, i, state: 'ok', ms: Date.now() - began, ...(p ? { used: p.used, index: p.index, waited: p.waitedMs } : {}) } });
        return r;
      } catch (err) {
        out({ t: 'result', result: { k: 'step', run: e.run, i, state: 'failed', ms: Date.now() - began, error: plain(err.message) } });
        throw err;
      }
    },
  };
  try {
    const before = here();
    const ended = await rt.runSteps(before, monitor, e.steps, { from: e.fresh ? 0 : e.from, to: e.to, captured, opener: page });
    // a tab a step opened is where the next one runs, and what the person sees; when it closes itself they are back on the page
    if (ended && ended !== page && !ended.isClosed()) {
      runPage = ended;
      ended.once('close', () => {
        if (runPage === ended) {
          runPage = null;
          show(page).catch(() => undefined);
        }
      });
    } else runPage = null;
    if (here() !== before) await show(here()).catch(() => undefined);
    out({ t: 'result', result: { k: 'done', run: e.run, ok: true } });
  } catch (err) {
    out({ t: 'result', result: { k: 'done', run: e.run, ok: false, error: plain(err.message) } });
  }
}

async function probe(e) {
  const rt = await loadRuntime();
  const rows = [];
  let shown = false;
  for (const target of e.targets) {
    try {
      let cand = target;
      try {
        cand = rt.expand(target);
      } catch {
        /* a variable that is not set here is looked for as written */
      }
      const found = rt.locate(here(), cand, true);
      const matches = await found.count();
      const seen = found.locator('visible=true');
      const visible = await seen.count();
      // a target that picks one of several by position: say which, of how many
      const by = /^([\s\S]*?)\s*>>\s*nth=(\d+)$/.exec(cand);
      const of = by ? await rt.locate(here(), by[1], true).locator('visible=true').count() : undefined;
      const box = e.box && visible === 1 ? await seen.first().boundingBox().catch(() => null) : null;
      rows.push({ target, matches, visible, ...(by ? { of, nth: Number(by[2]) } : {}), ...(box ? { box } : {}) });
      if (!shown && (e.hidden ? matches === 1 : visible === 1)) {
        await tryHighlight(e.hidden ? found : seen);
        shown = true;
      }
    } catch (err) {
      rows.push({ target, matches: 0, visible: 0, error: plain(err.message) });
    }
  }
  out({ t: 'result', result: { k: 'probe', n: e.n, rows } });
}

// The page as a person picking something would see it: its address and title, the things on it a step can use, and what its console has said
async function inspect(e) {
  let elements = [];
  try {
    elements = (await here().evaluate((max) => (window.__vantageprobeOutline ? window.__vantageprobeOutline(max) : []), 150)) || [];
  } catch {
    /* a page that is changing: the list is empty and can be asked for again */
  }
  // a click in the inspector asks about one element: the frame under the point is asked, so something inside an iframe is described too
  let at = null;
  if (Number.isFinite(e.x) && Number.isFinite(e.y)) {
    try {
      const f = await frameAt(here(), e.x, e.y);
      at = await f.frame.evaluate(([x, y]) => (window.__vantageprobeDescribe ? window.__vantageprobeDescribe(x, y) : null), [f.x, f.y]);
      if (at && f.frame !== here().mainFrame()) {
        at.frame = true; // its box is measured inside the frame, so it is not drawn on the page
        delete at.box;
      }
    } catch {
      /* a page that is changing: nothing is selected, and the person can click again */
    }
  }
  out({
    t: 'result',
    result: { k: 'inspect', n: e.n, url: here().url(), title: await here().title().catch(() => ''), elements, console: consoleLog.slice(-100), ...(at ? { at } : {}) },
  });
}

async function shutdown() {
  await sleep(250); // what was just written (a flushed step) reaches the agent before the process goes
  await browser.close().catch(() => undefined);
  process.exit(0);
}

async function handle(e) {
  switch (e.t) {
    case 'mouse':
      if (e.type === 'move') await here().mouse.move(e.x, e.y);
      else if (e.type === 'down') {
        await here().mouse.move(e.x, e.y);
        await here().mouse.down({ button: e.button, clickCount: e.clicks });
      } else if (e.type === 'up') await here().mouse.up({ button: e.button, clickCount: e.clicks });
      else if (e.type === 'wheel') {
        await here().mouse.move(e.x, e.y);
        await here().mouse.wheel(e.dx, e.dy);
      }
      break;
    case 'press':
      await here().keyboard.press(e.key);
      break;
    case 'type':
      await here().keyboard.type(e.text);
      break;
    case 'insert':
      await here().keyboard.insertText(e.text);
      break;
    case 'goto':
      if (/^https?:\/\//i.test(e.url)) {
        out({ t: 'step', step: { action: 'goto', name: 'Open the page', value: e.url } });
        await here().goto(e.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      }
      break;
    case 'back':
      await here().goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });
      break;
    case 'reload':
      await here().reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
      break;
    case 'pick':
      await here().evaluate(([x, y, label]) => window.__vantageprobePick && window.__vantageprobePick(x, y, label), [e.x, e.y, e.label]);
      break;
    case 'run':
      await quietly(() => runSteps(e));
      break;
    case 'flush':
      // what is being typed is recorded, and the agent is told when it has gone: whoever asked (Finish, Add the steps) waits for that, not for a guess
      await flushAll();
      out({ t: 'flushed', id: Number(e.n) || 0 }); // e.id is the row the control plane gave the event; n is the request being answered
      break;
    case 'reset':
      await quietly(reset);
      break;
    case 'inspect':
      await inspect(e);
      break;
    case 'probe':
      await probe(e); // looking at a target does nothing to the page, so nothing the person does next is held back for it
      break;
    case 'assert': {
      // the check is made in the frame under the point (the page, or an iframe, nested ones too); the address of the page is the page's
      const at = e.what === 'url' ? { frame: here().mainFrame(), x: e.x, y: e.y } : await frameAt(here(), e.x, e.y);
      await at.frame.evaluate(([what, x, y]) => window.__vantageprobeAssert && window.__vantageprobeAssert(what, x, y), [e.what, at.x, at.y]);
      // a hover is read first and then the real pointer is put there: a menu that closes as the pointer leaves it moves what is under the point
      if (e.what === 'hover') await here().mouse.move(e.x, e.y);
      break;
    }
    case 'stop':
      await flushAll();
      await shutdown();
      break;
  }
}

// One thing at a time, in the order the person did them. One that fails (a page that never loads) does not stop the ones after it.
let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  chain = chain.then(() => handle(e)).catch(() => undefined);
});
rl.on('close', shutdown);
out({ t: 'ready' });
