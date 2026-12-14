/* Picking a run on a check page: what depends on the run (time and result, steps, details, path) is fetched and swapped in place, the address
   changes so the run can be linked and back works, and the open tab stays. Without script each pick is an ordinary link. */
(function () {
  if (!document.querySelector('[data-runpick]')) return;
  var PARTS = ['runbar', 'score', 'details', 'steps', 'network'];
  var busy = 0;

  // false when the page that came back is not the run that was asked for: it is then not swapped in (the caller loads the page instead)
  function swap(htmlText, wanted) {
    var doc = new DOMParser().parseFromString(htmlText, 'text/html');
    var bar = doc.querySelector('[data-runpart="runbar"]');
    // what came back must be this page of the check (a sign-in page, an error page, has no run bar), and the run that was asked for
    if (document.querySelector('[data-runpart="runbar"]') && !bar) return false;
    if (wanted && bar && bar.getAttribute('data-run') !== wanted) return false;
    PARTS.forEach(function (name) {
      var cur = document.querySelector('[data-runpart="' + name + '"]');
      var next = doc.querySelector('[data-runpart="' + name + '"]');
      if (cur && next) cur.replaceWith(next);
    });
    document.querySelectorAll('.runpicking').forEach(function (n) {
      n.classList.remove('runpicking');
    });
    if (window.VantageProbeTimes) window.VantageProbeTimes.local(document); // the new parts come with the server's UTC times
    if (window.PathRibbon) window.PathRibbon.init();
    if (window.VantageProbeFold) window.VantageProbeFold.scan();
    document.dispatchEvent(new CustomEvent('runpick'));
    return true;
  }

  // a run is looked at in Performance, or in Network when it was picked there
  function tabFor(el) {
    var panel = el && el.closest ? el.closest('[data-panel]') : null;
    return panel && panel.getAttribute('data-panel') === 'network' ? 'network' : 'performance';
  }

  // the period chosen above the chart stays with the page when another run is picked (the address keeps it, and so does a reload)
  function withRange(url) {
    var here = new URLSearchParams(location.search),
      u = new URL(url, location.href);
    ['range', 'from', 'to'].forEach(function (k) {
      u.searchParams.delete(k);
      if (here.get(k)) u.searchParams.set(k, here.get(k));
    });
    return u.pathname + u.search + u.hash;
  }

  function go(url, push, at, tab) {
    url = withRange(url);
    var mark = ++busy;
    var asked = /[?&]run=([^&#]+)/.exec(url);
    var wanted = asked ? decodeURIComponent(asked[1]) : '';
    var y = window.scrollY;
    document.querySelectorAll('[data-runpart]').forEach(function (n) {
      n.classList.add('runpicking');
    });
    // not from the cache, and not an answer shared with another request for the same address (the browser may be preloading the link too)
    fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'text/html' } })
      .then(function (r) {
        if (!r.ok) throw new Error(String(r.status));
        return r.text();
      })
      .then(function (t) {
        if (mark !== busy) return; // a later pick has taken over
        // a run was asked for and another came back: what is shown must be the run that was picked, so the page is loaded as a link would
        if (!swap(t, wanted)) throw new Error('not the run that was asked for');
        var there = !!document.querySelector('[data-tab="' + tab + '"].on');
        if (window.showTab) window.showTab(tab);
        if (push) history.pushState({ runpick: 1 }, '', url.split('#')[0] + '#' + tab);
        // a pick made on the tab it opens on does not scroll; coming from another tab brings the run into view
        var dest = tab === 'performance' ? document.getElementById('transaction') : null;
        dest = dest || document.querySelector('.tabbar');
        window.scrollTo(
          0,
          there
            ? y
            : dest
              ? Math.max(0, dest.getBoundingClientRect().top + window.scrollY - 12)
              : 0,
        );
        mark_selected(at === undefined ? null : at);
      })
      .catch(function () {
        window.location.href = url; // whatever went wrong, the link still works
      });
  }

  // the charts mark the run that was picked: at its time when the pick came from a chart, otherwise wherever that run's point is
  function mark_selected(t) {
    var bar = document.querySelector('[data-runpart="runbar"]'),
      uid = bar ? bar.getAttribute('data-run') : '';
    document.querySelectorAll('.ichart').forEach(function (c) {
      var ch = c.__chart;
      if (!ch) return;
      try {
        var at = t !== undefined && t !== null ? t : timeOf(ch.spec, uid);
        if (at !== null) ch.select(at);
      } catch (e) {}
    });
  }
  function timeOf(spec, uid) {
    if (!uid || !spec) return null;
    var found = null;
    (spec.series || []).forEach(function (se) {
      (se.points || []).forEach(function (p) {
        if (found === null && p[2] && p[2].uid === uid) found = p[0];
      });
    });
    (spec.marks || []).forEach(function (m) {
      if (found === null && m.uid === uid) found = m.t;
    });
    return found;
  }
  // a page opened on a run (a link, a reload) marks it too, once the charts are drawn
  function markOnLoad() {
    setTimeout(function () {
      mark_selected(null);
    }, 0);
  }
  if (document.readyState === 'complete') markOnLoad();
  else window.addEventListener('load', markOnLoad);

  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[data-pick]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    e.preventDefault();
    var tab = tabFor(a);
    go(a.getAttribute('href').split('#')[0] + '#' + tab, true, undefined, tab);
  });

  // a point on the chart that stands for one run picks it; a bucket of runs opens the period
  document.addEventListener('chart-select', function (e) {
    var d = e.detail || {};
    if (d.uid) {
      var base = location.pathname;
      var tab = tabFor(e.target);
      go(base + '?run=' + encodeURIComponent(d.uid) + '#' + tab, true, d.t, tab);
    } else if (d.href) window.location.href = d.href;
  });

  window.addEventListener('popstate', function () {
    window.location.reload();
  });
})();
