/* Real-user monitoring snippet: reports Core Web Vitals from the browsers of people who visit your site.
 *
 *   <script async src="https://vantageprobe.example.com/rum.js" data-key="SITE_KEY"></script>
 *
 * Optional: data-sample="0.25" reports one visit in four.
 *
 * What it sends, once, when the person leaves or hides the page: the page's path (no query string, no fragment), the largest contentful paint, layout
 * shift, interaction latency, first contentful paint, time to first byte and the load event, how the page was reached (navigate, reload, back/forward), a
 * device class (mobile, tablet, desktop), the family of browser and system (Chrome, Windows, and so on, never the user agent), the connection type the
 * browser reports, and how many JavaScript errors the visit hit with up to three of their messages (the server removes addresses and long numbers from
 * them). It sets no cookie and reads none, keeps no identifier, and does nothing when the browser says Do Not Track or Global Privacy Control. The
 * server stores no address and no user agent. Small, and no dependencies.
 */
(function () {
  'use strict';
  var script = document.currentScript;
  if (
    !script ||
    !script.src ||
    typeof PerformanceObserver === 'undefined' ||
    (!navigator.sendBeacon && typeof fetch === 'undefined')
  )
    return;
  var key = script.getAttribute('data-key');
  if (!key) return;
  if (
    navigator.doNotTrack === '1' ||
    window.doNotTrack === '1' ||
    navigator.globalPrivacyControl === true
  )
    return;
  var sample = parseFloat(script.getAttribute('data-sample'));
  if (sample > 0 && sample < 1 && Math.random() >= sample) return;
  var endpoint;
  try {
    endpoint = new URL(script.src).origin + '/rum/v1';
  } catch (e) {
    return;
  }

  var lcp = null,
    fcp = null,
    ttfb = null;
  var cls = 0,
    win = 0,
    winStart = 0,
    winLast = 0; // layout shift: the worst "session window" of shifts (a gap under 1 s, at most 5 s long)
  var worst = [],
    seen = {},
    interactions = 0; // interaction latency: the slowest interactions

  function watch(type, fn, extra) {
    try {
      var o = new PerformanceObserver(function (list) {
        list.getEntries().forEach(fn);
      });
      var opts = { type: type, buffered: true };
      if (extra) for (var k in extra) opts[k] = extra[k];
      o.observe(opts);
    } catch (e) {
      /* this browser does not report it */
    }
  }
  watch('largest-contentful-paint', function (e) {
    lcp = e.startTime;
  });
  watch('paint', function (e) {
    if (e.name === 'first-contentful-paint') fcp = e.startTime;
  });
  watch('layout-shift', function (e) {
    if (e.hadRecentInput) return;
    if (win && e.startTime - winLast < 1000 && e.startTime - winStart < 5000) {
      win += e.value;
    } else {
      win = e.value;
      winStart = e.startTime;
    }
    winLast = e.startTime;
    if (win > cls) cls = win;
  });
  watch(
    'event',
    function (e) {
      if (!e.interactionId) return;
      var d = e.duration;
      if (seen[e.interactionId] === undefined) {
        interactions++;
        seen[e.interactionId] = d;
      } else if (d > seen[e.interactionId]) seen[e.interactionId] = d;
      else return;
      worst.push(seen[e.interactionId]);
      worst.sort(function (a, b) {
        return b - a;
      });
      if (worst.length > 10) worst.length = 10;
    },
    { durationThreshold: 40 },
  );
  try {
    var nav = performance.getEntriesByType('navigation')[0];
    if (nav) ttfb = nav.responseStart;
  } catch (e) {
    /* not available */
  }

  // JavaScript errors during the visit: how many, and up to three distinct messages
  var errCount = 0,
    errMsgs = [];
  function oops(m) {
    errCount++;
    m = String(m || '').slice(0, 200);
    if (m && errMsgs.length < 3 && errMsgs.indexOf(m) < 0) errMsgs.push(m);
  }
  addEventListener('error', function (e) {
    if (e && e.target && e.target !== window) return; // a missing image or script is not a script error
    oops(e && e.message);
  });
  addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    oops('Unhandled rejection: ' + (r && r.message ? r.message : r));
  });

  // Only the family of browser and system, never the user agent itself
  function family() {
    var ua = navigator.userAgent || '',
      brands = (navigator.userAgentData && navigator.userAgentData.brands) || [],
      plat =
        (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
    var br = 'Other',
      os = 'Other';
    if (/Edg\//.test(ua)) br = 'Edge';
    else if (/OPR\/|Opera/.test(ua)) br = 'Opera';
    else if (/SamsungBrowser/.test(ua)) br = 'Samsung Internet';
    else if (/Firefox\/|FxiOS/.test(ua)) br = 'Firefox';
    else if (
      /Chrome\/|CriOS/.test(ua) ||
      brands.some(function (b) {
        return /Chrom/.test(b.brand);
      })
    )
      br = 'Chrome';
    else if (/Safari\//.test(ua)) br = 'Safari';
    if (/Android/.test(ua)) os = 'Android';
    else if (/iPhone|iPad|iPod/.test(ua) || (/Mac/.test(plat) && navigator.maxTouchPoints > 1))
      os = 'iOS';
    else if (/Win/.test(plat) || /Windows/.test(ua)) os = 'Windows';
    else if (/Mac/.test(plat)) os = 'macOS';
    else if (/CrOS/.test(ua)) os = 'ChromeOS';
    else if (/Linux|X11/.test(plat + ua)) os = 'Linux';
    return { br: br, os: os };
  }

  function device() {
    var coarse = window.matchMedia && matchMedia('(pointer: coarse)').matches,
      w = Math.min(screen.width || 9999, window.innerWidth || 9999);
    return coarse && w < 768 ? 'mobile' : coarse && w < 1100 ? 'tablet' : 'desktop';
  }
  var sent = false;
  function send() {
    if (sent) return;
    var inp = worst.length
      ? worst[Math.min(Math.floor(interactions / 50), worst.length - 1)]
      : null; // the 98th percentile of interactions, roughly
    var navEntry = performance.getEntriesByType('navigation')[0] || {};
    var load = navEntry.loadEventEnd > 0 ? navEntry.loadEventEnd : null;
    if (lcp === null && fcp === null && ttfb === null && inp === null && load === null && !errCount)
      return;
    sent = true;
    var fam = family();
    var body = JSON.stringify({
      k: key,
      u: location.pathname,
      lcp: lcp,
      fcp: fcp,
      ttfb: ttfb,
      inp: inp,
      cls: cls,
      ld: load,
      br: fam.br,
      os: fam.os,
      ec: errCount,
      e: errMsgs,
      nav: navEntry.type || null,
      d: device(),
      c: (navigator.connection && navigator.connection.effectiveType) || null,
    });
    try {
      if (
        navigator.sendBeacon &&
        navigator.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }))
      )
        return;
    } catch (e) {
      /* fall through */
    }
    try {
      fetch(endpoint, {
        method: 'POST',
        body: body,
        keepalive: true,
        mode: 'cors',
        credentials: 'omit',
        headers: { 'content-type': 'text/plain' },
      });
    } catch (e) {
      /* nothing more to try */
    }
  }
  addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') send();
  });
  addEventListener('pagehide', send);
})();
