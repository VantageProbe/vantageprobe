/* The measuring, with no browser in it so it can be tested on its own: which domains count, how requests are timed, and how a minute of them is
   summed up. The background script feeds it what the browser reports and sends what it returns to the VantageProbe agent. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AppCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

  /* "https://Pay.Example.com:8443/login" -> "pay.example.com"; "*.example.com" stays; anything that is not a domain is ''. The same reduction the
     control plane and the agent make, so all three agree on what a domain is. */
  function normalizeDomain(input) {
    var s = String(input == null ? '' : input).trim().toLowerCase();
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    s = s.split(/[/?#]/)[0];
    s = s.replace(/^[^@]*@/, '');
    s = s.replace(/:\d+$/, '');
    s = s.replace(/\.$/, '');
    if (!s || s.length > 253) return '';
    var wild = s.indexOf('*.') === 0;
    var host = wild ? s.slice(2) : s;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      if (wild) return '';
      return host.split('.').every(function (p) { return Number(p) <= 255; }) ? host : '';
    }
    var labels = host.split('.');
    if (!labels.every(function (l) { return LABEL.test(l); })) return '';
    if (wild && labels.length < 2) return '';
    if (/^\d+$/.test(labels[labels.length - 1])) return '';
    return s;
  }

  function matchesApp(host, app) {
    host = String(host).toLowerCase();
    if (app.indexOf('*.') === 0) {
      var base = app.slice(2);
      return host === base || host.slice(-(base.length + 1)) === '.' + base;
    }
    return host === app;
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch (e) {
      return '';
    }
  }

  /* The match patterns the browser asks the person to allow for a domain. Nothing broader is ever requested. */
  function originPatterns(domain) {
    var d = normalizeDomain(domain);
    if (!d) return [];
    if (d.indexOf('*.') === 0) return ['*://*.' + d.slice(2) + '/*', '*://' + d.slice(2) + '/*'];
    return ['*://' + d + '/*'];
  }

  /* Calls the agent. A browser that sends no Origin for an extension (Edge has been seen doing this) is refused with a 403, so the call is repeated
     once with a header that says who is asking. The header is not sent first because a header of our own makes the browser ask permission before
     every call, which an agent from before the header was added would refuse. */
  async function bridgeFetch(u, opts) {
    opts = opts || {};
    try {
      var r = await fetch(u, opts);
      if (r.status !== 403) return r;
    } catch (e) {}
    var headers = {};
    for (var k in opts.headers || {}) headers[k] = opts.headers[k];
    headers['X-VantageProbe-Extension'] = '1';
    return fetch(u, Object.assign({}, opts, { headers: headers }));
  }

  /* The value below which a share q of the sorted numbers fall (linear between neighbours). */
  function percentile(sorted, q) {
    if (!sorted.length) return null;
    if (sorted.length === 1) return sorted[0];
    var pos = (sorted.length - 1) * q,
      lo = Math.floor(pos),
      hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }
  var round1 = function (v) { return v === null ? null : Math.round(v * 10) / 10; };
  var asc = function (a, b) { return a - b; };

  var MAX_SAMPLES = 500; // per domain and minute: a busy page makes more, and the typical and slow ones are well enough described by the first few hundred

  function Aggregator(isChosen) {
    this.isChosen = isChosen; // (host) => the chosen domains matching it, or false
    this.open = {}; // requestId -> { start, first }
    this.buckets = {}; // "host|minute" -> { host, ts, requests, errors, pages, ttfb[], total[], bytes }
  }

  Aggregator.prototype.begin = function (id, ts) {
    this.open[id] = { start: ts, first: null };
  };
  Aggregator.prototype.forget = function (id) {
    delete this.open[id];
  };
  Aggregator.prototype.firstByte = function (id, ts) {
    var o = this.open[id];
    if (o && o.first === null) o.first = ts;
  };

  /* A request is over: answered (status), or failed (no status). Returns true when it counted. A request to a domain that was not chosen is
     forgotten here and is never put in a bucket. */
  Aggregator.prototype.finish = function (e) {
    var o = this.open[e.id];
    delete this.open[e.id];
    var host = hostOf(e.url);
    if (!host || !o || !this.isChosen(host)) return false;
    var minute = Math.floor(e.ts / 60000) * 60000;
    var key = host + '|' + minute;
    var b = this.buckets[key] || (this.buckets[key] = { host: host, ts: minute, requests: 0, errors: 0, pages: 0, ttfb: [], total: [], bytes: 0, hasBytes: false });
    b.requests++;
    var failed = e.failed || !(e.status > 0) || e.status >= 400;
    if (failed) b.errors++;
    if (e.type === 'main_frame') b.pages++;
    if (!e.failed && o.first !== null && b.ttfb.length < MAX_SAMPLES) b.ttfb.push(Math.max(0, o.first - o.start));
    if (!e.failed && b.total.length < MAX_SAMPLES) b.total.push(Math.max(0, e.ts - o.start));
    if (e.bytes > 0) {
      b.bytes += e.bytes;
      b.hasBytes = true;
    }
    return true;
  };

  /* The minutes that are over (every minute before the current one; or all of them with all=true), summed up, and forgotten. A request that has
     been open for ten minutes is given up on, so a page that never finished cannot grow this without limit. */
  Aggregator.prototype.flush = function (now, all) {
    var current = Math.floor(now / 60000) * 60000,
      out = [];
    for (var k in this.buckets) {
      var b = this.buckets[k];
      if (!all && b.ts >= current) continue;
      var t = b.ttfb.slice().sort(asc),
        w = b.total.slice().sort(asc);
      out.push({
        domain: b.host,
        ts: b.ts,
        requests: b.requests,
        errors: b.errors,
        pages: b.pages,
        ttfb_p50: round1(percentile(t, 0.5)),
        ttfb_p95: round1(percentile(t, 0.95)),
        total_p50: round1(percentile(w, 0.5)),
        total_p95: round1(percentile(w, 0.95)),
        bytes: b.hasBytes ? b.bytes : null,
      });
      delete this.buckets[k];
    }
    for (var id in this.open) if (now - this.open[id].start > 600000) delete this.open[id];
    return out.sort(function (a, b) { return a.ts - b.ts || (a.domain < b.domain ? -1 : 1); });
  };

  Aggregator.prototype.snapshot = function () {
    return JSON.parse(JSON.stringify(this.buckets));
  };
  Aggregator.prototype.restore = function (s) {
    if (s && typeof s === 'object') this.buckets = s;
  };

  /* A minute that could not be delivered is tried again with the next, up to this many, newest kept. */
  function keepUnsent(unsent, more, limit) {
    var all = unsent.concat(more);
    return all.length > limit ? all.slice(all.length - limit) : all;
  }

  return { normalizeDomain: normalizeDomain, matchesApp: matchesApp, hostOf: hostOf, originPatterns: originPatterns, bridgeFetch: bridgeFetch, percentile: percentile, Aggregator: Aggregator, keepUnsent: keepUnsent };
});
