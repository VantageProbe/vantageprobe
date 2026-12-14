/* Keeps a page up to date without reloading it. Every few seconds it asks the server whether what this page shows has changed (/ui/pulse).
   When it has, it fetches the page again and changes only what is different, in place: the numbers, the rows, the badges. Nothing is
   reloaded, so nothing flashes, and what the person is doing stays as it is:

     - a part a script has taken over (a chart, a range strip, a picker) is left to that script, which refreshes its own data for the window
       and measure that were chosen (it hears "pulse:updated");
     - a form field is never touched, and neither is a part with a field being typed in or text being selected;
     - an open menu or a held mouse button holds the update back for a moment, not for good;
     - scrolling, tabs, open sections and the zoom of a chart do not move.

   If a change cannot be applied safely (a part with a chart appears or goes away), the page is reloaded as before, and only then does it wait for
   the person to be done with a field. A "Live" button in the top bar pauses all of it. */
(function () {
  var meta = document.querySelector('meta[name="pulse"]');
  if (!meta || /\/(new|edit)(\/|$)/.test(location.pathname)) return; // a form being filled in is never refreshed
  var EVERY = window.PULSE_EVERY || 10000, // between questions
    IDLE = window.PULSE_IDLE || 1500, // how long since the last key press before a reload (only the fallback) is allowed
    KEY = 'pulse-paused',
    path = location.pathname,
    base = null,
    timer = 0,
    last = 0,
    paused = false,
    stale = false,
    working = false,
    held = false,
    pill = null;

  try {
    paused = localStorage.getItem(KEY) === '1';
  } catch (e) {}

  // the page as the server first sent it, and which part of the page on screen each part of it is
  var pristine = null,
    liveOf = new WeakMap();
  // parts that a script builds or fills: when one appears or goes away, applying the change by hand is not safe
  var OWNED =
    '.ichart, .rangenav, select[data-picker], [data-spec], [data-runpart], [data-nextrun], .chart, canvas, iframe, video';

  // which element on screen each element of the server's page is. Scripts add elements (a button, a dropdown) between the server's, so the two are
  // matched in order by tag and id, skipping what a script added.
  function pair(p, l) {
    liveOf.set(p, l);
    var at = 0;
    for (var i = 0; i < p.children.length; i++) {
      var pc = p.children[i];
      for (var j = at; j < l.children.length; j++) {
        var lc = l.children[j];
        if (lc.tagName === pc.tagName && (!pc.id || pc.id === lc.id)) {
          pair(pc, lc);
          at = j + 1;
          break;
        }
      }
    }
  }
  // The page as the server sends it, not as it is now: scripts have already changed the page by the time this one runs (the tabs, the folds), and
  // what they changed must not be mistaken for something the server changed. So the server is asked once for the page it has just sent.
  function baseline() {
    return fetch(location.pathname + location.search, {
      credentials: 'same-origin',
      headers: { accept: 'text/html' },
    })
      .then(function (r) {
        if (!r.ok || r.redirected) throw new Error('not the page');
        return r.text();
      })
      .then(function (html) {
        var m = document.getElementById('main');
        var doc = new DOMParser().parseFromString(html, 'text/html').getElementById('main');
        if (!m || !doc) return;
        pair(doc, m);
        pristine = doc;
      })
      .catch(function () {});
  }

  // the range strip fetched the page for a new window and took its numbers from it: that page is the one to compare with from now on
  document.addEventListener('rangenav:page', function (e) {
    var m = document.getElementById('main');
    var doc = e.detail && e.detail.doc && e.detail.doc.getElementById('main');
    if (!m || !doc || !pristine) return;
    liveOf = new WeakMap();
    pair(doc, m);
    pristine = doc;
  });

  addEventListener(
    'keydown',
    function () {
      last = Date.now();
    },
    { passive: true, capture: true },
  );
  addEventListener(
    'pointerdown',
    function () {
      held = true;
    },
    true,
  );
  addEventListener(
    'pointerup',
    function () {
      held = false;
    },
    true,
  );
  addEventListener(
    'pointercancel',
    function () {
      held = false;
    },
    true,
  );

  function isControl(el) {
    return /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName);
  }
  function owned(n) {
    return n.nodeType === 1 && (n.matches(OWNED) || !!n.querySelector(OWNED));
  }
  // someone is using this part: a field inside it has the focus, or text inside it is selected
  function inUse(l) {
    var a = document.activeElement;
    if (a && a !== document.body && l.contains(a) && (isControl(a) || a.isContentEditable))
      return true;
    var s = getSelection();
    return !!(s && !s.isCollapsed && (l.contains(s.anchorNode) || l.contains(s.focusNode)));
  }
  function menuOpen() {
    return !!document.querySelector('details.pop[open], dialog[open], .modal.open');
  }

  // ---- changing the page where it is different ----

  // the two trees are the same: what the page shows for the old one it shows for the new one
  function carry(p, n) {
    var l = liveOf.get(p);
    if (l) liveOf.set(n, l);
    for (var i = 0; i < p.children.length && i < n.children.length; i++)
      carry(p.children[i], n.children[i]);
  }

  function syncAttrs(p, n, l, untouched, out) {
    var names = {};
    [].forEach.call(p.attributes, function (a) {
      names[a.name] = 1;
    });
    [].forEach.call(n.attributes, function (a) {
      names[a.name] = 1;
    });
    Object.keys(names).forEach(function (k) {
      var pv = p.getAttribute(k),
        nv = n.getAttribute(k);
      if (pv === nv || (k === 'open' && l.tagName === 'DETAILS')) return;
      if (k === 'data-spec' && nv !== null) out.charts.push([l, nv]);
      // an attribute a script has changed since the page came is that script's now
      if (untouched || l.getAttribute(k) === pv) {
        if (nv === null) l.removeAttribute(k);
        else l.setAttribute(k, nv);
      }
    });
  }

  // a list of rows or blocks that has more or fewer of them: take away what went, put in what came, leave the rest where it is
  function reconcileList(p, n, l, out) {
    var pe = p.children,
      ne = n.children,
      i = 0;
    while (i < pe.length && i < ne.length && pe[i].isEqualNode(ne[i])) i++;
    var pj = pe.length,
      nj = ne.length;
    while (pj > i && nj > i && pe[pj - 1].isEqualNode(ne[nj - 1])) {
      pj--;
      nj--;
    }
    var k;
    for (k = i; k < pj; k++) {
      var gone = liveOf.get(pe[k]);
      if (!gone || gone.parentNode !== l || owned(gone) || inUse(gone)) return false;
    }
    for (k = i; k < nj; k++) if (owned(ne[k])) return false;
    var before = null;
    if (pj < pe.length) {
      before = liveOf.get(pe[pj]);
      if (!before || before.parentNode !== l) return false;
    }
    for (k = i; k < pj; k++) l.removeChild(liveOf.get(pe[k]));
    for (k = i; k < nj; k++) {
      var c = document.importNode(ne[k], true);
      l.insertBefore(c, before);
      pair(ne[k], c);
    }
    for (k = 0; k < i; k++) carry(pe[k], ne[k]);
    for (k = 0; k < pe.length - pj; k++) carry(pe[pj + k], ne[nj + k]);
    return true;
  }

  // p: that part of the page as the server first sent it; n: as it is now; l: what is on screen. Returns false when the change cannot be applied here.
  function sync(p, n, l, out) {
    liveOf.set(n, l);
    if (p.isEqualNode(n)) {
      carry(p, n);
      return true;
    }
    var untouched = l.isEqualNode(p); // nothing has changed it since the server sent it: not a script, not the person
    if (!isControl(l)) syncAttrs(p, n, l, untouched, out);
    if (isControl(l)) return true; // what is typed or chosen in a field is the person's
    var pe = p.children,
      ne = n.children;
    if (!pe.length && !ne.length) {
      if (
        p.textContent !== n.textContent &&
        !inUse(l) &&
        (untouched || l.textContent === p.textContent)
      )
        l.textContent = n.textContent;
      return true;
    }
    var sameShape = pe.length === ne.length && p.childNodes.length === n.childNodes.length;
    for (var i = 0; sameShape && i < pe.length; i++)
      if (pe[i].tagName !== ne[i].tagName) sameShape = false;
    if (sameShape) {
      // text between the elements, when the part is as the server sent it
      if (untouched && l.childNodes.length === p.childNodes.length)
        for (var t = 0; t < p.childNodes.length; t++) {
          var pc = p.childNodes[t],
            nc = n.childNodes[t];
          if (pc.nodeType === 3 && nc.nodeType === 3 && pc.nodeValue !== nc.nodeValue && !inUse(l))
            l.childNodes[t].nodeValue = nc.nodeValue;
        }
      for (var j = 0; j < pe.length; j++) {
        var child = liveOf.get(pe[j]);
        if (child && child.isConnected && l.contains(child)) {
          if (!sync(pe[j], ne[j], child, out)) return false;
        } else if (pe[j].isEqualNode(ne[j])) carry(pe[j], ne[j]);
        else return false; // a changed part with no counterpart on screen (a script took it away): not safe to change by hand
      }
      return true;
    }
    return reconcileList(p, n, l, out);
  }

  function updateInPlace(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var nextMain = doc.getElementById('main');
    var m = document.getElementById('main');
    if (!nextMain || !m || !pristine) return false;
    var out = { charts: [] };
    var ok = sync(pristine, nextMain, m, out);
    if (!ok) return false;
    pristine = nextMain;
    // a chart that is not the range strip's own: its new data, for the window it has
    out.charts.forEach(function (c) {
      var el = c[0];
      try {
        var wrap = el.parentElement && el.parentElement.id;
        if (wrap && document.querySelector('.rangenav[data-chart="' + wrap + '"]')) return; // the strip refreshes its own chart
        if (el.__chart) {
          var spec = JSON.parse(c[1]);
          el.__chart.setData(
            {
              series: spec.series,
              marks: spec.marks,
              bin: spec.bin,
              exact: spec.exact,
              unit: spec.unit,
              label: spec.label,
            },
            null,
            true,
          );
        }
      } catch (e) {}
    });
    document.dispatchEvent(new CustomEvent('pulse:updated'));
    return true;
  }

  // ---- when to change it ----

  // a field the person has changed and not saved: only the reload fallback has to care, since the update in place never touches a field
  function dirty() {
    var fields = document.querySelectorAll('main input, main textarea, main select');
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (f.type === 'hidden' || f.type === 'search' || f.type === 'button' || f.type === 'submit')
        continue;
      if (f.tagName === 'SELECT') {
        for (var j = 0; j < f.options.length; j++)
          if (f.options[j].selected !== f.options[j].defaultSelected) return true;
      } else if (f.type === 'checkbox' || f.type === 'radio') {
        if (f.checked !== f.defaultChecked) return true;
      } else if (f.value !== f.defaultValue) return true;
    }
    return false;
  }

  // for the reload fallback only: the person is in the middle of something that a reload would lose
  function busyForReload() {
    if (dirty() || held || menuOpen()) return true;
    var a = document.activeElement;
    if (
      a &&
      /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) &&
      a.type !== 'button' &&
      a.type !== 'submit'
    )
      return true;
    if (a && a.isContentEditable) return true;
    var s = getSelection();
    if (s && !s.isCollapsed && String(s).trim()) return true;
    return Date.now() - last < IDLE;
  }

  function mark(text) {
    if (!pill) return;
    pill.title = text;
    pill.setAttribute('aria-pressed', String(!paused));
    pill.className = 'live-pill' + (paused ? ' off' : '') + (stale ? ' stale' : '');
    pill.querySelector('span').textContent = paused ? 'Paused' : stale ? 'New results' : 'Live';
  }

  function remember() {
    var open = [].map.call(document.querySelectorAll('details[id][open]'), function (d) {
      return d.id;
    });
    try {
      sessionStorage.setItem(
        'pulse:' + path,
        JSON.stringify({ open: open, y: scrollY, at: Date.now() }),
      );
    } catch (e) {}
  }

  function restore() {
    try {
      var s = JSON.parse(sessionStorage.getItem('pulse:' + path) || 'null');
      sessionStorage.removeItem('pulse:' + path);
      if (!s || Date.now() - s.at > 20000) return;
      s.open.forEach(function (id) {
        var d = document.getElementById(id);
        if (d) d.open = true;
      });
      scrollTo(0, s.y);
    } catch (e) {}
  }

  function reload() {
    remember();
    location.reload();
  }

  // bring the page up to date: in place when it can be, by reloading when it cannot
  function refresh() {
    if (working) return;
    if (held || menuOpen()) {
      // not in the middle of a drag or with a menu open: in a moment
      clearTimeout(timer);
      timer = setTimeout(ask, 1000);
      return;
    }
    working = true;
    fetch(location.pathname + location.search, {
      credentials: 'same-origin',
      headers: { accept: 'text/html' },
    })
      .then(function (r) {
        if (!r.ok || r.redirected) throw new Error('not the page');
        return r.text();
      })
      .then(function (html) {
        var done = false;
        try {
          done = updateInPlace(html);
        } catch (e) {
          done = false;
        }
        working = false;
        if (done) {
          stale = false;
          mark('This page updates by itself when something changes. Select to pause.');
          return;
        }
        // a part the page cannot change by hand: reload, once the person is not in the middle of a field
        if (!busyForReload()) return reload();
        stale = true;
        mark('New results are ready. Select to update the page now.');
        clearTimeout(timer);
        timer = setTimeout(function () {
          refresh();
        }, 2000);
      })
      .catch(function () {
        working = false;
        clearTimeout(timer);
        timer = setTimeout(ask, EVERY * 3);
      });
  }

  // Told rather than asking: a stream from the server says the moment something this page shows may have changed, and the page then asks as
  // below. While it is open the page also asks on its own, but only now and then; without it (an old browser, a server that cannot push, a
  // proxy that cuts it) it asks every few seconds as before. Only a visible page keeps a stream open, so tabs in the background hold no
  // connection (a browser allows only a few to one server).
  var stream = null,
    pushing = false,
    soon = 0;
  function listen() {
    if (stream || paused || document.hidden || !window.EventSource) return;
    var es = new EventSource('/ui/events?path=' + encodeURIComponent(path));
    stream = es;
    es.addEventListener('hello', function () {
      pushing = true;
    });
    es.addEventListener('change', function (e) {
      var d = {};
      try {
        d = JSON.parse(e.data);
      } catch (x) {}
      document.dispatchEvent(new CustomEvent('pulse:push', { detail: d }));
      clearTimeout(soon);
      soon = setTimeout(ask, 120);
    });
    es.onerror = function () {
      pushing = false;
      // closed for good (the server said it does not push): back to asking every few seconds; otherwise the browser connects again itself
      if (es.readyState === 2 && stream === es) stream = null;
      clearTimeout(timer);
      timer = setTimeout(ask, EVERY);
    };
  }
  function quiet() {
    if (stream) stream.close();
    stream = null;
    pushing = false;
  }

  function ask() {
    clearTimeout(timer);
    timer = setTimeout(ask, pushing ? EVERY * 6 : EVERY);
    if (paused || document.hidden || working) return;
    fetch('/ui/pulse?path=' + encodeURIComponent(path), {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
      .then(function (r) {
        if (!r.ok) throw new Error(String(r.status));
        return r.json();
      })
      .then(function (j) {
        if (j.token === null) {
          quiet();
          return clearTimeout(timer); // this page has nothing to watch
        }
        listen();
        if (base === null) {
          base = j.token;
          return;
        }
        if (j.token === base) return;
        base = j.token;
        refresh();
      })
      .catch(function () {
        clearTimeout(timer); // not allowed here, or the server is away: do not keep asking
        timer = setTimeout(ask, EVERY * 6);
      });
  }

  function button() {
    var bar = document.getElementById('topbar');
    if (!bar) return;
    pill = document.createElement('button');
    pill.type = 'button';
    pill.innerHTML = '<i aria-hidden="true"></i><span></span>';
    pill.addEventListener('click', function () {
      if (stale) return reload();
      paused = !paused;
      try {
        localStorage.setItem(KEY, paused ? '1' : '0');
      } catch (e) {}
      mark(
        paused
          ? 'Automatic refresh is off. Select to turn it on.'
          : 'This page updates by itself when something changes. Select to pause.',
      );
      if (paused) quiet();
      else ask();
    });
    bar.appendChild(pill);
    mark('This page updates by itself when something changes. Select to pause.');
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) quiet();
    else ask();
  });
  addEventListener('pagehide', quiet);
  window.VantageProbePulse = {
    refresh: refresh,
    pushing: function () {
      return pushing;
    },
  }; // for the tests
  restore();
  button();
  baseline();
  ask();
})();
