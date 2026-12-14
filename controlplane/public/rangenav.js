/* Time range for a check's response chart: quick ranges, and an overview strip of the whole history with a window you drag or resize.
 * The chart below shows exactly that window; every move asks the server for the data of the new window. Without scripts the chart
 * simply shows the last day.
 *   <div class="rangenav" data-check="<uuid>" data-chart="<id of the chart wrapper>" data-overview='{"from","to","bin","points","fails"}'>
 */
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  function el(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  var RANGES = [
    ['1h', 3600e3],
    ['6h', 6 * 3600e3],
    ['24h', 86400e3],
    ['7d', 7 * 86400e3],
    ['30d', 30 * 86400e3],
  ];
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function pad(n) {
    return n < 10 ? '0' + n : '' + n;
  }
  function when(ms) {
    var d = new Date(ms);
    return (
      MONTHS[d.getMonth()] +
      ' ' +
      d.getDate() +
      ', ' +
      pad(d.getHours()) +
      ':' +
      pad(d.getMinutes())
    );
  }
  function span(ms) {
    var m = Math.round(ms / 60000);
    return m < 90
      ? m + ' min'
      : m < 2880
        ? (m / 60).toFixed(1).replace(/\.0$/, '') + ' h'
        : (m / 1440).toFixed(1).replace(/\.0$/, '') + ' d';
  }

  function init(root) {
    var ov;
    try {
      ov = JSON.parse(root.getAttribute('data-overview'));
    } catch (_) {
      return;
    }
    var wrap = document.getElementById(root.getAttribute('data-chart'));
    if (!wrap) return;
    var check = root.getAttribute('data-check');
    var metricSel = root.getAttribute('data-metric')
      ? document.getElementById(root.getAttribute('data-metric'))
      : null; // a <select> that picks what the chart shows
    // the place picked under Measured from: several measures are drawn for it alone, one measure for every place
    var agent = root.getAttribute('data-agent') || '';
    var scopeLine = document.querySelector(
      '[data-scope-for="' + root.getAttribute('data-chart') + '"]',
    );
    var from = ov.from,
      to = ov.to; // the whole navigable history
    // The window shown now: the one in the address (a quick range, or a stretch picked earlier), so a link or a reload shows the same period;
    // the last day otherwise. The server read the same address for the numbers above the chart.
    var win = [to - 86400e3, to];
    var asked = new URLSearchParams(location.search);
    RANGES.forEach(function (r) {
      if (asked.get('range') === r[0]) win = [to - r[1], to];
    });
    var qa = Number(asked.get('from')),
      qb = Number(asked.get('to'));
    if (!asked.get('range') && isFinite(qa) && isFinite(qb) && qb - qa >= 60e3)
      win = [qa, Math.min(qb, to)];
    if (win[0] < from) win[0] = from;
    var buttons = document.createElement('div');
    buttons.className = 'seg rn-ranges';
    var label = document.createElement('span');
    label.className = 'mut rn-label';
    var strip = document.createElement('div');
    strip.className = 'rn-strip';
    root.appendChild(buttons);
    root.appendChild(label);
    root.appendChild(strip);
    var svg = el(
      'svg',
      {
        class: 'rn-svg',
        height: 56,
        role: 'group',
        'aria-label':
          'History overview. Drag the window or its edges to choose the period shown above.',
      },
      strip,
    );
    var W = 0,
      H = 56,
      drag = null,
      timer = null,
      seq = 0;

    function x(t) {
      return ((t - from) / (to - from)) * W;
    }
    function tOf(px) {
      return from + (px / W) * (to - from);
    }
    // The longest wait between two points that still counts as one stretch: a few times the usual spacing, and never less than a few buckets.
    function gapLimit(times, binMs) {
      var d = [];
      for (var i = 1; i < times.length; i++) d.push(times[i] - times[i - 1]);
      d.sort(function (p, q) {
        return p - q;
      });
      var median = d.length ? d[Math.floor(d.length / 2)] : 0;
      return Math.max(3 * median, 3 * binMs);
    }
    function draw() {
      W = Math.max(280, strip.clientWidth);
      svg.setAttribute('width', W);
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
      strip.style.minHeight = H + 'px'; // the strip keeps its height while it is redrawn
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      var max = 1;
      ov.points.forEach(function (p) {
        if (p[1] !== null && p[1] > max) max = p[1];
      });
      // A stretch with a failure has no value: the line stops where the red band starts and begins again after it, instead of running on
      // under it as if the check had passed.
      // Nor does a stretch with no runs at all (a paused check, an agent that was away) have a value: the line breaks there too, so the strip never
      // shows data where there was none.
      var gap = gapLimit(
        ov.points.map(function (p) {
          return p[0];
        }),
        ov.bin * 1000,
      );
      var segs = [],
        cur = [],
        prevT = null;
      ov.points.forEach(function (p) {
        if (prevT !== null && p[0] - prevT > gap && cur.length) {
          segs.push(cur);
          cur = [];
        }
        prevT = p[0];
        if (p[1] === null) {
          if (cur.length) segs.push(cur);
          cur = [];
          return;
        }
        cur.push([x(p[0]), H - 6 - (p[1] / max) * (H - 16)]);
      });
      if (cur.length) segs.push(cur);
      segs.forEach(function (sg) {
        var pts = sg.map(function (q) {
          return q[0].toFixed(1) + ',' + q[1].toFixed(1);
        });
        if (sg.length === 1) {
          el(
            'circle',
            { cx: sg[0][0].toFixed(1), cy: sg[0][1].toFixed(1), r: 1.8, fill: 'var(--s1)' },
            svg,
          );
          return;
        }
        el(
          'polygon',
          {
            points:
              pts.join(' ') +
              ' ' +
              sg[sg.length - 1][0].toFixed(1) +
              ',' +
              (H - 6) +
              ' ' +
              sg[0][0].toFixed(1) +
              ',' +
              (H - 6),
            fill: 'var(--s1)',
            opacity: 0.14,
          },
          svg,
        );
        el(
          'polyline',
          { points: pts.join(' '), fill: 'none', stroke: 'var(--s1)', 'stroke-width': 1.5 },
          svg,
        );
      });
      // One marker per failure; failures too close to tell apart share one, and its tooltip gives the count.
      var bw = Math.max(2, ((ov.bin * 1000) / (to - from)) * W);
      var marks = ov.fails
        .map(function (f) {
          return { px: x(f[0]) + bw / 2, n: f[1] || 1, a: f[2] };
        })
        .sort(function (a, b) {
          return a.px - b.px;
        });
      var clumps = [];
      marks.forEach(function (m) {
        var c = clumps[clumps.length - 1];
        if (c && m.px - c.last < 5) {
          c.n += m.n;
          c.last = m.px;
          if (m.a && c.ags.indexOf(m.a) < 0) c.ags.push(m.a);
        } else clumps.push({ first: m.px, last: m.px, n: m.n, ags: m.a ? [m.a] : [] });
      });
      // a failure is a short red tick standing on the baseline: it says when without crossing the line
      clumps.forEach(function (c) {
        var cx = (c.first + c.last) / 2,
          g = el('g', { class: 'fmark', 'data-n': c.n }, svg),
          w = Math.max(2, Math.min(bw, 4));
        el('title', {}, g).textContent =
          c.n +
          (c.n === 1 ? ' failed run' : ' failed runs') +
          (ov.hues && c.ags.length ? ' (' + c.ags.join(', ') + ')' : '');
        el(
          'rect',
          {
            x: (cx - w / 2).toFixed(1),
            y: H - 14,
            width: w.toFixed(1),
            height: 8,
            rx: 1,
            fill: 'var(--bad)',
          },
          g,
        );
        // a wider invisible target so a thin tick can still be hovered
        el(
          'rect',
          { x: (cx - 5).toFixed(1), y: H - 18, width: 10, height: 14, fill: 'transparent' },
          g,
        );
      });
      el('line', { x1: 0, x2: W, y1: H - 6, y2: H - 6, stroke: 'var(--line)' }, svg);
      var a = x(win[0]),
        b = x(win[1]);
      // outside the window the strip recedes; inside it is lifted by a faint wash of the accent
      el(
        'rect',
        { x: 0, y: 0, width: Math.max(0, a), height: H - 6, fill: 'var(--panel)', opacity: 0.7 },
        svg,
      );
      el(
        'rect',
        {
          x: b,
          y: 0,
          width: Math.max(0, W - b),
          height: H - 6,
          fill: 'var(--panel)',
          opacity: 0.7,
        },
        svg,
      );
      var body = el(
        'rect',
        {
          x: a,
          y: 0.5,
          width: Math.max(6, b - a),
          height: H - 7,
          fill: 'var(--acc)',
          'fill-opacity': 0.08,
          stroke: 'var(--acc)',
          'stroke-opacity': 0.55,
          'stroke-width': 1,
          rx: 4,
          class: 'rn-win',
          style: 'cursor:grab',
          'data-grab': 'move',
        },
        svg,
      );
      // two slim grips with a notch, one on each edge of the window
      [
        ['left', a],
        ['right', b],
      ].forEach(function (e) {
        var g = el('g', { 'data-grab': e[0], style: 'cursor:ew-resize' }, svg),
          gx = Math.min(W - 5, Math.max(5, e[1])); // a grip at the very end of the history stays whole
        el(
          'rect',
          {
            x: gx - 4,
            y: 12,
            width: 8,
            height: H - 30,
            rx: 4,
            fill: 'var(--panel)',
            stroke: 'var(--acc)',
            'stroke-opacity': 0.8,
            'data-grab': e[0],
          },
          g,
        );
        el(
          'line',
          {
            x1: gx,
            x2: gx,
            y1: 19,
            y2: H - 24,
            stroke: 'var(--acc)',
            'stroke-opacity': 0.8,
            'stroke-linecap': 'round',
            'data-grab': e[0],
          },
          g,
        );
      });
      body.setAttribute('tabindex', '0');
      label.textContent =
        when(win[0]) +
        ' to ' +
        (to - win[1] < 120e3 ? 'now' : when(win[1])) +
        ' (' +
        span(win[1] - win[0]) +
        ')';
      RANGES.forEach(function (r, i) {
        var on = Math.abs(win[1] - win[0] - r[1]) < 60e3 && to - win[1] < 120e3;
        buttons.children[i].classList.toggle('on', on);
      });
    }
    // the measures chosen: one value for an ordinary select, every selected option for a multiple one
    function metricQuery() {
      if (!metricSel) return '';
      var vals = metricSel.multiple
        ? [].filter
            .call(metricSel.options, function (o) {
              return o.selected;
            })
            .map(function (o) {
              return o.value;
            })
        : metricSel.value
          ? [metricSel.value]
          : [];
      return vals
        .map(function (v) {
          return '&metric=' + encodeURIComponent(v);
        })
        .join('');
    }
    function load(keep) {
      var mine = ++seq;
      var q =
        '?from=' +
        encodeURIComponent(new Date(win[0]).toISOString()) +
        '&to=' +
        encodeURIComponent(new Date(win[1]).toISOString());
      q += metricQuery();
      if (agent) q += '&agent=' + encodeURIComponent(agent);
      fetch('/checks/' + check + '/series' + q, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
        .then(function (r) {
          return r.json();
        })
        .then(function (part) {
          if (mine !== seq) return;
          if (scopeLine) {
            scopeLine.hidden = !part.agent;
            scopeLine.textContent = part.agent
              ? 'Every measure from ' + part.agent + '. Choose one measure to compare places.'
              : '';
          }
          var c = wrap.querySelector('.ichart');
          if (c && c.__chart) c.__chart.setData(part, [win[0], win[1]], keep);
          followGrid();
        })
        .catch(function () {
          /* the chart keeps what it had */
        });
    }
    // the grid of every place shows the same period as the chart
    var gridSeq = 0;
    function followGrid() {
      var g = document.querySelector('[data-locgrid="' + check + '"]');
      if (!g || root.getAttribute('data-chart') === 'netchart') return;
      var cur = g.querySelector('.lgrid');
      if (
        cur &&
        +cur.getAttribute('data-from') === Math.round(win[0]) &&
        +cur.getAttribute('data-to') === Math.round(win[1])
      )
        return;
      var mine = ++gridSeq;
      fetch('/checks/' + check + '/grid?from=' + Math.round(win[0]) + '&to=' + Math.round(win[1]), {
        credentials: 'same-origin',
        headers: { accept: 'text/html' },
      })
        .then(function (r) {
          return r.ok ? r.text() : Promise.reject();
        })
        .then(function (t) {
          if (mine !== gridSeq) return;
          g.innerHTML = t;
          g.hidden = !t.trim();
          if (window.VantageProbeTimes) window.VantageProbeTimes.local(g);
        })
        .catch(function () {});
    }
    function changed(now, keep) {
      draw();
      clearTimeout(timer);
      if (now) load(keep);
      else timer = setTimeout(load, 220);
    }
    function quick(ms) {
      win = [Math.max(from, to - ms), to];
      changed(true);
      commit();
    }
    // The person chose a window: it goes into the address (replacing, not adding to, the history), every other range strip on the page takes
    // it too (the Performance and Network charts show the same period), and the numbers above the chart are fetched for it.
    var partsSeq = 0;
    function commit() {
      var q = new URLSearchParams(location.search),
        preset = null;
      RANGES.forEach(function (r) {
        if (Math.abs(win[1] - win[0] - r[1]) < 60e3 && to - win[1] < 120e3) preset = r[0];
      });
      q.delete('range');
      q.delete('from');
      q.delete('to');
      if (preset) q.set('range', preset);
      else {
        q.set('from', String(Math.round(win[0])));
        q.set('to', String(Math.round(win[1])));
      }
      var url = location.pathname + '?' + q.toString() + location.hash;
      if (url === location.pathname + location.search + location.hash) return;
      history.replaceState(history.state, '', url);
      document.dispatchEvent(
        new CustomEvent('rangenav:window', { detail: { win: win.slice(), src: root } }),
      );
      var mine = ++partsSeq;
      fetch(location.pathname + location.search, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'text/html' },
      })
        .then(function (r) {
          if (!r.ok || r.redirected) throw new Error(String(r.status));
          return r.text();
        })
        .then(function (t) {
          if (mine !== partsSeq) return;
          var doc = new DOMParser().parseFromString(t, 'text/html');
          document.querySelectorAll('[data-rangepart]').forEach(function (cur) {
            var next = doc.querySelector(
              '[data-rangepart="' + cur.getAttribute('data-rangepart') + '"]',
            );
            if (next) cur.replaceWith(next.cloneNode(true));
          });
          // the page for this window is now what the live refresh compares against
          document.dispatchEvent(new CustomEvent('rangenav:page', { detail: { doc: doc } }));
        })
        .catch(function () {
          /* the numbers keep what they had */
        });
    }
    document.addEventListener('rangenav:window', function (e) {
      if (e.detail.src === root) return;
      win = [Math.max(from, e.detail.win[0]), Math.min(to, e.detail.win[1])];
      if (win[1] - win[0] < 60e3) win = [Math.max(from, to - 86400e3), to];
      changed(true);
    });
    RANGES.forEach(function (r) {
      var b = document.createElement('a');
      b.href = '#';
      b.textContent = r[0];
      var tooShort = r[1] > to - from + 60e3; // there is no history that far back to show
      if (tooShort) {
        b.classList.add('off');
        b.setAttribute('aria-disabled', 'true');
        b.title = 'This check has less than ' + r[0] + ' of history so far';
      }
      b.addEventListener('click', function (e) {
        e.preventDefault();
        if (!tooShort) quick(r[1]);
      });
      buttons.appendChild(b);
    });

    svg.addEventListener('pointerdown', function (e) {
      var g = e.target.getAttribute && e.target.getAttribute('data-grab');
      if (!g) return;
      var r = svg.getBoundingClientRect();
      drag = { g: g, x: e.clientX, w: win.slice(), k: (to - from) / r.width };
      try {
        svg.setPointerCapture(e.pointerId);
      } catch (_) {
        /* ignore */
      }
      e.preventDefault();
    });
    svg.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var dt = (e.clientX - drag.x) * drag.k,
        min = Math.max(ov.bin * 1000 * 2, 5 * 60e3),
        a = drag.w[0],
        b = drag.w[1];
      if (drag.g === 'move') {
        var len = b - a;
        a = Math.min(Math.max(from, a + dt), to - len);
        b = a + len;
      } else if (drag.g === 'left') a = Math.min(Math.max(from, a + dt), b - min);
      else b = Math.max(Math.min(to, b + dt), a + min);
      win = [a, b];
      changed(false);
    });
    function end(e) {
      if (!drag) return;
      drag = null;
      try {
        svg.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* ignore */
      }
      changed(true);
      commit();
    }
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener('keydown', function (e) {
      var step = (win[1] - win[0]) / 4,
        len = win[1] - win[0];
      if (e.key === 'ArrowLeft')
        win = [Math.max(from, win[0] - step), Math.max(from, win[0] - step) + len];
      else if (e.key === 'ArrowRight') {
        var a = Math.min(to - len, win[0] + step);
        win = [a, a + len];
      } else return;
      e.preventDefault();
      changed(false);
      clearTimeout(keyTimer);
      keyTimer = setTimeout(commit, 400);
    });
    var keyTimer = 0;
    // the strip draws the measure the chart shows (the first one chosen), so the two are about the same thing
    var stripSeq = 0;
    function redrawStrip() {
      var first = metricQuery().split('&metric=')[1];
      if (!first) return;
      var mine = ++stripSeq;
      fetch('/checks/' + check + '/overview?metric=' + first, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
        .then(function (r) {
          return r.json();
        })
        .then(function (o) {
          if (mine !== stripSeq || !o || !o.points) return;
          ov.points = o.points;
          ov.fails = o.fails || [];
          ov.hues = o.hues || null;
          draw();
        })
        .catch(function () {
          /* the strip keeps what it had */
        });
    }
    // Compare locations: one measure (the run's time) drawn once per place; pressed again, the measures chosen before come back
    var places = metricSel
      ? document.querySelector('[data-allplaces="' + metricSel.id + '"]')
      : null;
    var before = null;
    function onlyTotal() {
      var on = [].filter.call(metricSel.options, function (o) {
        return o.selected;
      });
      return on.length === 1 && on[0].value === 'total';
    }
    function markPlaces() {
      if (places) places.setAttribute('aria-pressed', onlyTotal() ? 'true' : 'false');
    }
    if (places) {
      markPlaces();
      places.addEventListener('click', function () {
        var all = !onlyTotal();
        if (all)
          before = [].filter
            .call(metricSel.options, function (o) {
              return o.selected;
            })
            .map(function (o) {
              return o.value;
            });
        [].forEach.call(metricSel.options, function (o) {
          o.selected = all ? o.value === 'total' : !!before && before.indexOf(o.value) >= 0;
        });
        if (!all && !before) metricSel.options[0].selected = true;
        metricSel.dispatchEvent(new Event('msel:refresh'));
        metricSel.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    if (metricSel)
      metricSel.addEventListener('change', function () {
        markPlaces();
        changed(true);
        redrawStrip();
      });
    if (window.ResizeObserver)
      new ResizeObserver(function () {
        if (strip.clientWidth !== W) draw();
      }).observe(strip);
    // the page found new results: the chart and the strip take them in for the window and measure that are chosen, without being rebuilt.
    // A window that ended at the latest data moves along with it; one the person moved to the past stays where it is.
    document.addEventListener('pulse:updated', function () {
      var now = Date.now(),
        following = win[1] >= to - 60e3;
      if (now > to) {
        if (following) win = [win[0] + (now - to), now];
        to = now;
      }
      changed(true, true);
      redrawStrip();
    });
    draw();
    var c0 = wrap.querySelector('.ichart');
    if (c0 && c0.__chart) {
      c0.__chart.span = win.slice();
      c0.__chart.draw();
    } // the chart starts on the window the strip shows, even where the data is thin
  }
  function all() {
    var l = document.querySelectorAll('.rangenav[data-overview]');
    for (var i = 0; i < l.length; i++)
      if (!l[i].__rn) {
        l[i].__rn = 1;
        init(l[i]);
      }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all);
  else all();
})();
