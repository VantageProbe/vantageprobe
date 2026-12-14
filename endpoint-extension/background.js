/* Measures the apps the team chose, in this browser, and hands the result to the VantageProbe agent on this device.
 *
 * Which domains: the agent says (GET /v1/status), and the browser only lets this extension see a domain the person has allowed (the popup asks).
 * What is kept: per domain and minute, how many requests, how many failed, and how long the first byte and the whole answer took. Not a page,
 * an address beyond the domain, a header, a cookie or any content. */
importScripts('core.js');

var PORT_KEY = 'bridgePort';
var DEFAULT_PORT = 17621;
var UNSENT_LIMIT = 1000;
var chosen = [];
var agg = new AppCore.Aggregator(function (host) {
  return chosen.some(function (a) { return AppCore.matchesApp(host, a); });
});
var bridge = DEFAULT_PORT;
var loaded = null;

function url(path) {
  return 'http://127.0.0.1:' + bridge + path;
}
function load() {
  if (!loaded)
    loaded = (async function () {
      var local = await chrome.storage.local.get(PORT_KEY);
      if (Number(local[PORT_KEY]) > 0) bridge = Number(local[PORT_KEY]);
      var s = await chrome.storage.session.get(['chosen', 'buckets']);
      if (Array.isArray(s.chosen)) chosen = s.chosen;
      agg.restore(s.buckets);
    })();
  return loaded;
}
function persist() {
  return chrome.storage.session.set({ chosen: chosen, buckets: agg.snapshot() });
}

// ---- measuring ----
var FILTER = { urls: ['<all_urls>'] }; // the browser delivers only the origins the person has allowed
var isBridge = function (u) { return u.indexOf('http://127.0.0.1:' + bridge + '/') === 0; };

chrome.webRequest.onBeforeRequest.addListener(function (d) {
  if (isBridge(d.url)) return;
  agg.begin(d.requestId, d.timeStamp);
}, FILTER);
chrome.webRequest.onResponseStarted.addListener(function (d) {
  agg.firstByte(d.requestId, d.timeStamp);
}, FILTER);
chrome.webRequest.onBeforeRedirect.addListener(function (d) {
  // one hop of a redirect chain is a request of its own: it ends here and the next begins
  agg.finish({ id: d.requestId, url: d.url, type: d.type, status: d.statusCode, ts: d.timeStamp });
  agg.begin(d.requestId, d.timeStamp);
}, FILTER);
chrome.webRequest.onCompleted.addListener(function (d) {
  if (d.fromCache) return; // not something the network did
  var bytes = 0;
  (d.responseHeaders || []).forEach(function (h) {
    if (h.name.toLowerCase() === 'content-length') bytes = Number(h.value) || 0;
  });
  agg.finish({ id: d.requestId, url: d.url, type: d.type, status: d.statusCode, ts: d.timeStamp, bytes: bytes });
}, FILTER, ['responseHeaders']);
chrome.webRequest.onErrorOccurred.addListener(function (d) {
  // the page moved on, or something on this computer blocked it: not the app's doing, so it is not counted against it
  if (d.fromCache || /ERR_ABORTED|ERR_BLOCKED/.test(d.error || '')) return agg.forget(d.requestId);
  agg.finish({ id: d.requestId, url: d.url, type: d.type, ts: d.timeStamp, failed: true });
}, FILTER);

// ---- talking to the agent ----
async function status() {
  try {
    var r = await AppCore.bridgeFetch(url('/v1/status'), { cache: 'no-store' });
    if (!r.ok) return null;
    var j = await r.json();
    return j && j.agent === 'vantageprobe-endpoint' ? j : null;
  } catch (e) {
    return null;
  }
}

async function tick() {
  await load();
  var st = await status();
  if (st) chosen = (st.domains || []).map(AppCore.normalizeDomain).filter(Boolean);
  var minutes = agg.flush(Date.now(), false);
  var stored = (await chrome.storage.session.get('unsent')).unsent || [];
  var send = AppCore.keepUnsent(stored, minutes, UNSENT_LIMIT);
  if (st && send.length) {
    try {
      var r = await AppCore.bridgeFetch(url('/v1/observations'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ minutes: send.slice(0, 600) }) });
      if (r.ok) send = send.slice(600);
    } catch (e) {
      /* the agent is not there: try again next minute */
    }
  }
  await chrome.storage.session.set({ unsent: send, lastTick: Date.now(), agentUp: !!st });
  await persist();
}

chrome.alarms.create('tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(function (a) {
  if (a.name === 'tick') tick();
});
chrome.runtime.onStartup.addListener(tick);
chrome.runtime.onInstalled.addListener(tick);
chrome.runtime.onMessage.addListener(function (msg, _s, reply) {
  if (msg && msg.type === 'refresh') {
    tick().then(function () { reply({ ok: true }); });
    return true;
  }
  return false;
});
load();
