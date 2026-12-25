/* The times on a page. The server writes each of them as text too (in UTC), so a page without scripts reads the same.

     <time datetime>                     a moment, by the viewer's own clock: "Dec 25, 04:12:33"
     <time datetime data-local="short">  the same without the seconds, for the ends of an axis
     <time datetime data-rel="ago">      how long ago it was; "for": how long it has been going on; "in": how long until it comes. These go on
                                         counting while the page is open.

   They count by the server's clock, because the moment is the server's and the viewer's clock can be minutes off. The page learns the difference
   when it asks whether anything is new (pulse.js), and the next page begins with it. */
(function () {
  'use strict';
  var d = document,
    KEPT = 'vp-clock',
    STEP = 10000, // counting by the second would make a page full of results flicker
    ahead = 0, // how far the server's clock is ahead of this one
    skipped = false, // a time in the middle of a selection was left alone
    formats = {};

  try {
    ahead = Number(sessionStorage.getItem(KEPT)) || 0;
  } catch (e) {}

  function now() {
    return Date.now() + ahead;
  }

  // "12s ago", "5m ago": the words of ago() in src/views.ts
  function ago(ms) {
    var s = ms / 1000;
    if (s < 90) return Math.max(0, Math.round(s)) + 's ago';
    if (s < 5400) return Math.round(s / 60) + 'm ago';
    if (s < 172800) return Math.round(s / 3600) + 'h ago';
    return Math.round(s / 86400) + 'd ago';
  }
  // "45 s", "2 h 14 min": the words of spanText() in src/spantext.ts
  function span(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 90) return s + ' s';
    var m = Math.round(s / 60);
    if (m < 90) return m + ' min';
    var h = Math.floor(m / 60);
    if (h < 48) return m % 60 ? h + ' h ' + (m % 60) + ' min' : h + ' h';
    return h % 24 ? Math.floor(h / 24) + ' d ' + (h % 24) + ' h' : h / 24 + ' d';
  }
  var SAY = {
    ago: ago,
    for: span,
    in: function (ms) {
      return ms < 0 ? 'in ' + span(-ms) : 'in a moment';
    },
  };

  // The style the charts use: the month's name, a 24-hour clock, and the year only when it is not this one.
  function clock(at, short) {
    var year = at.getFullYear() !== new Date().getFullYear(),
      key = (short ? 'short' : 'full') + (year ? ' year' : '');
    if (!formats[key]) {
      var style = {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      };
      if (!short) style.second = '2-digit';
      if (year) style.year = 'numeric';
      formats[key] = new Intl.DateTimeFormat(undefined, style);
    }
    return formats[key].format(at);
  }

  function write(t, text) {
    if (t.textContent === text) return;
    var s = getSelection();
    if (s && !s.isCollapsed && s.containsNode(t, true)) skipped = true;
    else t.textContent = text;
  }

  function local(scope) {
    (scope || d).querySelectorAll('time[datetime]:not([data-due])').forEach(function (t) {
      var at = new Date(t.getAttribute('datetime'));
      if (isNaN(at)) return;
      if (t.hasAttribute('data-rel')) t.title = clock(at);
      else {
        write(t, clock(at, t.getAttribute('data-local') === 'short'));
        t.title = t.getAttribute('datetime');
      }
    });
    count(scope);
  }
  function count(scope) {
    var at = now();
    (scope || d).querySelectorAll('time[data-rel]').forEach(function (t) {
      var say = SAY[t.getAttribute('data-rel')],
        moment = Date.parse(t.getAttribute('datetime'));
      if (say && !isNaN(moment)) write(t, say(at - moment));
    });
  }
  function tick() {
    if (d.hidden) return;
    if (skipped) {
      skipped = false;
      local();
    } else count();
  }

  d.addEventListener('pulse:clock', function (e) {
    var answered = Date.now(),
      diff = Math.round(e.detail.server - (e.detail.asked + answered) / 2);
    if (Math.abs(diff - ahead) < 1000 + (answered - e.detail.asked) / 2) return; // no closer than that is known
    ahead = diff;
    try {
      sessionStorage.setItem(KEPT, String(ahead));
    } catch (x) {}
    count();
  });
  d.addEventListener('pulse:updated', function () {
    local();
  });
  d.addEventListener('visibilitychange', tick);
  setInterval(tick, STEP);
  local();

  window.VantageProbeTimes = { local: local, now: now, ago: ago, span: span };
})();
