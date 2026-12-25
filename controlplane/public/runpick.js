/* Picking a run on a check page: the address changes, so the run can be linked and back works, and what depends on the run (time and result, steps,
   details, path) comes on screen in place (pulse.js). The open tab stays. Without script each pick is an ordinary link. */
(function () {
  if (!document.querySelector('[data-runpick]')) return;
  var PERIOD = ['range', 'from', 'to'],
    shown = location.search, // the address the page on screen is for
    turning = 0; // pages that were asked for and are not there yet

  function runbar() {
    return document.querySelector('[data-runpart="runbar"]');
  }
  function dim(on) {
    document.querySelectorAll('[data-runpart]').forEach(function (n) {
      n.classList.toggle('runpicking', on);
    });
  }

  // a run is looked at in Performance, or in Network when it was picked there
  function tabFor(el) {
    var panel = el && el.closest ? el.closest('[data-panel]') : null;
    return panel && panel.getAttribute('data-panel') === 'network' ? 'network' : 'performance';
  }

  // the period chosen above the chart stays with the page when another run is picked (the address keeps it, and so does a reload)
  function withPeriod(url) {
    var here = new URLSearchParams(location.search),
      u = new URL(url, location.href);
    PERIOD.forEach(function (k) {
      u.searchParams.delete(k);
      if (here.get(k)) u.searchParams.set(k, here.get(k));
    });
    return u.pathname + u.search;
  }

  // the page that came back must be about the run the address names
  function isAsked(doc) {
    var bar = doc.querySelector('[data-runpart="runbar"]'),
      asked = new URLSearchParams(location.search).get('run');
    return !!bar && (!asked || bar.getAttribute('data-run') === asked);
  }

  // Shows the page for the address as it is now; `then` when it is there. Whatever goes wrong, loading it still works.
  function turn(then) {
    if (!window.VantageProbePulse) return location.reload();
    dim(true);
    turning++;
    window.VantageProbePulse.show(isAsked).then(
      function (done) {
        turning--;
        if (done && then) then();
      },
      function () {
        location.reload();
      },
    );
  }

  function pick(url, tab) {
    var to = withPeriod(url);
    if (to !== location.pathname + location.search || location.hash !== '#' + tab)
      history.pushState({ runpick: 1 }, '', to + '#' + tab);
    var y = scrollY;
    turn(function () {
      var there = !!document.querySelector('[data-tab="' + tab + '"].on');
      if (window.showTab) window.showTab(tab);
      // a pick made on the tab it opens on does not scroll; coming from another tab brings the run into view
      var dest =
        (tab === 'performance' && document.getElementById('transaction')) ||
        document.querySelector('.tabbar');
      if (there) scrollTo(0, y);
      else scrollTo(0, dest ? Math.max(0, dest.getBoundingClientRect().top + scrollY - 12) : 0);
    });
  }

  // the charts mark the run the page is about
  function mark() {
    var bar = runbar(),
      time = bar && bar.getAttribute('data-run') && bar.querySelector('time[datetime]'),
      at = time ? Date.parse(time.getAttribute('datetime')) : null;
    document.querySelectorAll('.ichart').forEach(function (c) {
      if (c.__chart && c.__chart.selected !== at) c.__chart.select(at);
    });
  }

  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[data-pick]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    pick(a.getAttribute('href'), tabFor(a));
  });

  // a point on the chart that stands for one run picks it; a bucket of runs opens the period
  document.addEventListener('chart-select', function (e) {
    var d = e.detail || {};
    if (d.uid) pick(location.pathname + '?run=' + encodeURIComponent(d.uid), tabFor(e.target));
    else if (d.href) location.href = d.href;
  });

  // for the view of a browser check's run (txview.js); `from` is the part of the page the person is in
  window.VantageProbeRuns = {
    pick: function (uid, from) {
      pick(location.pathname + '?run=' + encodeURIComponent(uid), tabFor(from));
    },
    latest: function (agent, from) {
      pick(location.pathname + (agent ? '?agent=' + encodeURIComponent(agent) : ''), tabFor(from));
    },
    // The page goes along with the latest run as long as its address names none. From now on it stays with the one it shows.
    stay: function () {
      var bar = runbar(),
        uid = bar && bar.getAttribute('data-run');
      if (turning || !uid || new URLSearchParams(location.search).get('run')) return;
      history.replaceState(
        history.state,
        '',
        withPeriod(location.pathname + '?run=' + encodeURIComponent(uid)) + location.hash,
      );
      shown = location.search;
    },
  };

  // back and forward between the runs that were picked (a link to a section of the page comes here too, and changes nothing)
  addEventListener('popstate', function () {
    if (location.search === shown) return;
    var was = new URLSearchParams(shown),
      now = new URLSearchParams(location.search);
    var moved = PERIOD.some(function (k) {
      return was.get(k) !== now.get(k);
    });
    if (moved)
      location.reload(); // the charts are drawn for another period
    else turn();
  });

  document.addEventListener('pulse:updated', function () {
    shown = location.search;
    dim(false);
    mark();
  });
  // once the charts are drawn
  if (document.readyState === 'complete') mark();
  else addEventListener('load', mark);
})();
