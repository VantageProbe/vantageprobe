/* Keeps an open page true without loading it again. The page came with a token that stands for what it shows (src/pulse.ts). When the server's token is
   another one, the page as it is now is fetched and brought on screen in place (livepatch.js), so nothing flashes and what the person is doing stays as
   it is. "pulse:updated" tells the other scripts of it; its `news` says whether something is new on the server.

     - The server says when it is worth asking: a stream (/ui/events), open while the page is visible. Without it the page asks every few seconds.
     - The first change after a quiet time shows at once. On a busy page the next one waits a few seconds, and longer where the server needs long for
       the page, so an open page costs it at most a tenth of its time.
     - Not while a mouse button is held or a menu is open, and a click that was under way when something moved does not land on what took its place.
     - A change that cannot be made in place (a chart appears) loads the page again, once the person is done with a field.

   Picking a run or a period on the page goes the same way: the address is changed, and `show` brings the page for it on screen.

   The button in the top bar says how it stands and pauses all of it. A page that nothing changes on by itself does not have it. Such a page can still
   wait for one thing, the network path of its run, which follows some seconds later: the part that says so names the run (data-awaits), and the page
   is brought up to date when the path is there or will not come any more. */
(function () {
  'use strict';
  var meta = document.querySelector('meta[name="pulse"]'),
    main = document.getElementById('main'),
    sent = window.mainAsSent;
  if (!meta || !main || !sent) return;
  window.mainAsSent = null;

  var EVERY = window.PULSE_EVERY || 10000, // between questions, without the stream
    RARELY = EVERY * 6, // between questions with it, and at most between two updates
    GAP = EVERY / 2, // at least between two updates
    SOON = Math.min(200, GAP),
    IDLE = window.PULSE_IDLE || 1500, // how long since the last key press before the page may be loaded again
    MOMENT = 500, // a click that comes sooner after a change was aimed at what was there before
    PAUSED = 'pulse-paused',
    PLACE = 'pulse:' + location.pathname;
  var update = window.LivePatch(main, sent),
    token = meta.getAttribute('content'), // what the page on screen stands for; null when nothing on it changes by itself
    paused = false,
    stale = false, // it can only go on by loading the page again
    signedOut = false,
    failed = 0, // questions in a row without an answer
    owed = false, // a part that was in use was left as it was
    pill = null;

  try {
    paused = localStorage.getItem(PAUSED) === '1';
  } catch (e) {}

  function here() {
    return location.pathname + location.search;
  }
  // the run whose network path this page says is still to come
  function awaited() {
    var part = main.querySelector('[data-awaits]');
    return part ? part.getAttribute('data-awaits') : null;
  }
  function alive() {
    return token !== null || !!awaited();
  }

  // ---- what the person is doing ----

  var held = false,
    typed = -Infinity;
  addEventListener(
    'keydown',
    function () {
      typed = performance.now();
    },
    { passive: true, capture: true },
  );
  ['pointerup', 'pointercancel'].forEach(function (name) {
    addEventListener(
      name,
      function () {
        held = false;
      },
      true,
    );
  });
  function handsOn() {
    return (
      held ||
      !!document.querySelector(
        'details.pop[open], dialog[open], .modal.open, .ichart-menu:not([hidden])',
      )
    );
  }

  // What can be pressed and where it stood before the last change, for a moment.
  var PRESSED = 'a[href], button, input, select, textarea, summary, label',
    stood = null,
    early = false;
  function remember() {
    var places = new Map();
    main.querySelectorAll(PRESSED).forEach(function (e) {
      places.set(e, e.getBoundingClientRect());
    });
    return places;
  }
  addEventListener(
    'pointerdown',
    function (e) {
      held = true;
      var pressed = stood && e.target.closest ? e.target.closest(PRESSED) : null,
        was = pressed && stood.get(pressed);
      early =
        !!pressed &&
        main.contains(pressed) &&
        !(
          was &&
          e.clientX >= was.left &&
          e.clientX <= was.right &&
          e.clientY >= was.top &&
          e.clientY <= was.bottom
        );
    },
    true,
  );
  ['mousedown', 'click', 'auxclick'].forEach(function (name) {
    addEventListener(
      name,
      function (e) {
        if (!early || !e.detail) return; // (a key that presses a button has no count of clicks)
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      true,
    );
  });

  // ---- one page after another ----

  var turn = 0, // of the pages asked for, the last one counts
    busy = 0,
    rest = 0, // no other page before this moment
    CANNOT = new Error('not by hand');

  // Fetches the page for the address and brings it on screen. False when that was overtaken: by a later one, or (`live`) by what the person is
  // doing. `fits` can look at the page first and refuse it.
  function take(live, fits) {
    var url = here(),
      mine = ++turn,
      began = performance.now();
    return fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { accept: 'text/html' },
    })
      .then(function (r) {
        if (r.status === 403 || r.status === 404 || r.redirected) throw CANNOT; // it is not there any more, or not for this person: loading it says so
        if (!r.ok) throw new Error(String(r.status));
        return r.text();
      })
      .then(function (text) {
        if (mine !== turn || (live && (url !== here() || handsOn()))) return false;
        rest =
          performance.now() + Math.min(RARELY, Math.max(GAP, 10 * (performance.now() - began)));
        var doc = new DOMParser().parseFromString(text, 'text/html'),
          now = doc.getElementById('main'),
          says = doc.querySelector('meta[name="pulse"]');
        if (!now || !says || (fits && !fits(doc))) throw CANNOT;
        // after a change the person asked for, a click is meant for what is there now
        var places = live ? remember() : null,
          done = update(now),
          was = token;
        if (!done) throw CANNOT;
        stood = places;
        setTimeout(function () {
          if (stood === places) stood = null;
        }, MOMENT);
        token = says.getAttribute('content');
        owed = done.owed;
        document.dispatchEvent(
          new CustomEvent('pulse:updated', { detail: { news: token !== was } }),
        );
        return true;
      });
  }

  // true when the page has to be taken in again
  function ask() {
    var run = awaited(),
      asked = Date.now();
    return fetch(
      '/ui/pulse?path=' +
        encodeURIComponent(location.pathname) +
        (run ? '&awaits=' + encodeURIComponent(run) : ''),
      { credentials: 'same-origin', headers: { accept: 'application/json' } },
    )
      .then(function (r) {
        signedOut = r.status === 401 || r.redirected;
        if (signedOut || !r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then(function (j) {
        document.dispatchEvent(
          new CustomEvent('pulse:clock', { detail: { server: j.now, asked: asked } }),
        );
        return j.token !== token || (!!run && !j.waiting) || again;
      });
  }

  var again = false, // take the page in whatever the token says
    heard = false, // something may have changed since the last question
    timer = 0,
    due = Infinity;
  // looks again after `ms`, or sooner when that was planned already
  function later(ms) {
    var at = performance.now() + ms;
    if (at >= due) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(look, ms);
  }
  function look() {
    clearTimeout(timer);
    due = Infinity;
    if (paused || stale || signedOut || document.hidden || !alive()) return;
    heard = heard || busy > 0;
    if (busy) return;
    var wait = Math.max(rest - performance.now(), handsOn() ? 5 * SOON : 0);
    if (wait > 0) return later(wait);
    busy++;
    heard = false;
    ask()
      .then(function (changed) {
        failed = 0;
        if (!changed) return true;
        // what goes along with the latest run can still settle for the one it shows (txview.js)
        document.dispatchEvent(new CustomEvent('pulse:news'));
        return take(true);
      })
      .then(
        function (done) {
          if (done) again = false;
          else heard = true;
        },
        function (e) {
          if (e === CANNOT) loadAgain();
          else failed++;
        },
      )
      .then(function () {
        busy--;
        if (!alive()) quiet();
        mark();
        if (!failed && performance.now() > refused + RARELY) listen();
        later(heard ? SOON : pushing && !failed ? RARELY : EVERY);
      });
  }

  // The address was changed on this page, to another run or another period: the page for it comes on screen. False when yet another was asked for
  // meanwhile. Rejects when the page has to be loaded instead.
  function show(fits) {
    busy++;
    return take(false, fits)
      .then(
        function (done) {
          if (done) again = false;
          return done;
        },
        function (e) {
          again = true; // the address says something else than the page
          throw e;
        },
      )
      .finally(function () {
        busy--;
        mark();
        later(heard ? SOON : EVERY);
      });
  }

  // ---- loading the page again, when there is no other way ----

  // a field the person has changed and not saved
  function dirty() {
    var fields = main.querySelectorAll('input, textarea, select');
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (/^(hidden|search|button|submit)$/.test(f.type)) continue;
      if (f.tagName === 'SELECT') {
        for (var j = 0; j < f.options.length; j++)
          if (f.options[j].selected !== f.options[j].defaultSelected) return true;
      } else if (f.type === 'checkbox' || f.type === 'radio') {
        if (f.checked !== f.defaultChecked) return true;
      } else if (f.value !== f.defaultValue) return true;
    }
    return false;
  }
  function inTheMiddle() {
    if (handsOn() || performance.now() - typed < IDLE || dirty()) return true;
    var a = document.activeElement;
    if (
      a &&
      (a.isContentEditable ||
        (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && !/^(button|submit)$/.test(a.type)))
    )
      return true;
    return !!String(getSelection()).trim();
  }
  function reload() {
    var open = [].map.call(document.querySelectorAll('details[id][open]'), function (d) {
      return d.id;
    });
    try {
      sessionStorage.setItem(PLACE, JSON.stringify({ open: open, y: scrollY, at: Date.now() }));
    } catch (e) {}
    location.reload();
  }
  function loadAgain() {
    stale = true;
    if (!inTheMiddle()) return reload();
    setTimeout(loadAgain, 1000);
  }
  function restore() {
    try {
      var s = JSON.parse(sessionStorage.getItem(PLACE) || 'null');
      sessionStorage.removeItem(PLACE);
      if (!s || Date.now() - s.at > 20000) return;
      s.open.forEach(function (id) {
        var d = document.getElementById(id);
        if (d) d.open = true;
      });
      scrollTo(0, s.y);
      rest = performance.now() + EVERY; // a page that has to be loaded for every change is not loaded all the time
    } catch (e) {}
  }

  // ---- the stream ----

  // Only a visible page keeps one open: a browser allows only a few connections to one server.
  var stream = null,
    pushing = false,
    refused = -Infinity;
  function listen() {
    if (stream || paused || document.hidden || !alive() || !window.EventSource) return;
    var es = new EventSource('/ui/events?path=' + encodeURIComponent(location.pathname));
    stream = es;
    // what changed before the server began to listen is found by asking
    es.addEventListener('hello', function () {
      pushing = true;
      look();
    });
    es.addEventListener('change', function () {
      document.dispatchEvent(new CustomEvent('pulse:push'));
      later(SOON);
    });
    es.onerror = function () {
      pushing = false;
      later(EVERY);
      if (es.readyState !== 2 || stream !== es) return; // the browser connects again by itself
      stream = null; // the server does not push, or not now
      refused = performance.now();
    };
  }
  function quiet() {
    if (stream) stream.close();
    stream = null;
    pushing = false;
  }

  // ---- the button in the top bar ----

  function mark() {
    if (!alive() && pill) {
      pill.remove();
      pill = null;
    }
    if (!pill) return;
    var is = signedOut
      ? ['Signed out', 'You are signed out, so this page does not update. Select to sign in.']
      : stale
        ? ['New results', 'New results are ready. Select to load them now.']
        : paused
          ? ['Paused', 'Automatic refresh is off. Select to turn it on.']
          : failed > 1
            ? [
                'No connection',
                'The server does not answer. The page shows what it last heard and goes on by itself.',
              ]
            : ['Live', 'This page updates by itself when something changes. Select to pause.'];
    pill.title = is[1];
    pill.setAttribute('aria-pressed', String(!paused));
    pill.className = 'live-pill' + (is[0] === 'Paused' ? ' off' : is[0] === 'Live' ? '' : ' stale');
    pill.querySelector('span').textContent = is[0];
  }
  function button(bar) {
    pill = document.createElement('button');
    pill.type = 'button';
    pill.innerHTML = '<i aria-hidden="true"></i><span></span>';
    pill.addEventListener('click', function () {
      if (stale || signedOut) return reload();
      paused = !paused;
      try {
        localStorage.setItem(PAUSED, paused ? '1' : '0');
      } catch (e) {}
      mark();
      if (paused) quiet();
      else begin();
    });
    bar.appendChild(pill);
    mark();
  }

  // ---- beginning ----

  function begin() {
    signedOut = false; // perhaps not any more
    listen();
    later(stream ? Math.min(2000, EVERY) : 0); // the stream has us ask as soon as it is open
  }
  window.VantageProbePulse = {
    show: show,
    pushing: function () {
      return pushing;
    },
  };
  if (!alive()) return;
  if (document.getElementById('topbar')) button(document.getElementById('topbar'));
  // what was left for later is made up for as soon as the person lets go of it
  function letGo() {
    if (!owed || !getSelection().isCollapsed) return;
    again = true;
    later(SOON);
  }
  document.addEventListener('selectionchange', letGo);
  document.addEventListener('focusout', letGo);
  document.addEventListener('pause', letGo, true); // a video that was playing
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) quiet();
    else begin();
  });
  addEventListener('pagehide', quiet);
  addEventListener('pageshow', function (e) {
    if (e.persisted) begin();
  });
  restore();
  // the other scripts of the page first (this one is deferred, and so are they)
  document.addEventListener('DOMContentLoaded', begin);
})();
