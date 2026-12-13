/* Lanes: several measurements stacked on one time axis, with one cursor through all of them.
 *
 * It is the opposite of a page of separate charts: move along the time axis (or press the arrow keys) and every lane shows its value at the
 * same moment, markers show what changed, and the page can follow the cursor (the endpoint view redraws its path ribbon from it).
 * A click pins the cursor; the Live button, or leaving the lanes, returns to the latest sample.
 *
 *   spec = { t0, t1, binMs, live: true,
 *            lanes: [{ id, label, unit, fmt: 'ms'|'pct'|'int', color, max, warn, bad, low, pts: [[t, v|null], ...] }],
 *            markers: [{ t, label, kind: 'change'|'issue' }] }
 *
 * A 'lanes-scrub' event is sent from the root on every move: detail = { t, pinned, live }.
 */
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var L = 172,
    R = 14,
    TOP = 4,
    LH = 60,
    GAP = 6,
    AX = 36;

  function fmt(lane, v) {
    if (v === null || v === undefined) return '–';
    if (lane.fmt === 'pct') return Math.round(v) + '%';
    if (lane.fmt === 'int') return String(Math.round(v));
    return v < 10 ? v.toFixed(1) : String(Math.round(v)); // ms
  }
  function unitOf(lane) {
    return lane.fmt === 'pct' ? '' : lane.fmt === 'int' ? '' : 'ms';
  }
  function niceMax(m) {
    if (m <= 0) return 1;
    var p = Math.pow(10, Math.floor(Math.log10(m))),
      f = m / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  function two(n) {
    return n < 10 ? '0' + n : String(n);
  }
  function clock(t, withDay) {
    var d = new Date(t),
      s = two(d.getHours()) + ':' + two(d.getMinutes());
    return withDay ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + s : s;
  }
  function node(tag, attrs, text) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function breach(lane, v) {
    return (
      v !== null &&
      v !== undefined &&
      (lane.low ? lane.bad !== undefined && v <= lane.bad : lane.bad !== undefined && v >= lane.bad)
    );
  }

  function mount(root, spec) {
    root.classList.add('ln');
    root.tabIndex = 0;
    root.setAttribute('role', 'group');
    root.setAttribute(
      'aria-label',
      'Measurements over time. Use the left and right arrow keys to move through time.',
    );
    var lanes = (spec.lanes || []).filter(function (l) {
      return (l.pts || []).some(function (p) {
        return p[1] !== null;
      });
    });
    var t0 = spec.t0,
      t1 = spec.t1,
      bin = spec.binMs || 60000;
    var times = [];
    lanes.forEach(function (l) {
      l.pts.forEach(function (p) {
        if (p[1] !== null) times.push(p[0]);
      });
    });
    times = Array.from(new Set(times)).sort(function (a, b) {
      return a - b;
    });
    var latest = times.length ? times[times.length - 1] : t1;
    // How near a problem must be to the cursor to be named beside it: about one sample away, never a whole chart bin, which on a day's view is
    // many minutes wide and would put a failure from minutes ago next to a healthy "now".
    var markTol = bin * 1.5;
    if (times.length > 2) {
      var gaps = [];
      for (var gi = 1; gi < times.length; gi++) gaps.push(times[gi] - times[gi - 1]);
      gaps.sort(function (a, b) {
        return a - b;
      });
      markTol = Math.min(markTol, Math.max(gaps[Math.floor(gaps.length / 2)] * 1.5, 30000));
    }
    var pinned = false,
      cursor = latest,
      hovering = false;

    var bar = document.createElement('div');
    bar.className = 'ln-bar';
    var when = document.createElement('span');
    when.className = 'ln-when';
    var pin = document.createElement('span');
    pin.className = 'ln-pin';
    var live = document.createElement('button');
    live.type = 'button';
    live.className = 'btn sm';
    live.textContent = 'Back to now';
    var mkLabel = document.createElement('span');
    mkLabel.className = 'mut';
    bar.appendChild(when);
    bar.appendChild(pin);
    bar.appendChild(mkLabel);
    bar.appendChild(live);
    var holder = document.createElement('div');
    root.textContent = '';
    root.appendChild(bar);
    root.appendChild(holder);
    var key = document.createElement('div');
    key.className = 'ln-key';
    if (
      (spec.markers || []).some(function (m) {
        return m.kind === 'change';
      })
    )
      key.innerHTML += '<span><i class="change"></i>network change</span>';
    if (
      (spec.markers || []).some(function (m) {
        return m.kind === 'issue';
      })
    )
      key.innerHTML += '<span><i class="issue"></i>problem detected</span>';
    if (key.innerHTML) root.appendChild(key);

    var svg,
      curLine,
      dots = [],
      vals = [],
      W = 0,
      plotW = 0,
      H = 0;
    var X = function (t) {
      return L + ((t - t0) / Math.max(1, t1 - t0)) * plotW;
    };

    function nearest(lane, t) {
      var best = null,
        bd = Infinity;
      for (var i = 0; i < lane.pts.length; i++) {
        var p = lane.pts[i];
        if (p[1] === null) continue;
        var d = Math.abs(p[0] - t);
        if (d < bd) {
          bd = d;
          best = p;
        }
      }
      return best && bd <= bin * 1.6 ? best : null;
    }

    function draw() {
      var avail = root.clientWidth || 800;
      L = avail < 600 ? 112 : 172;
      W = Math.max(300, avail);
      plotW = W - L - R;
      H = TOP + lanes.length * (LH + GAP) + AX;
      holder.textContent = '';
      svg = node('svg', {
        viewBox: '0 0 ' + W + ' ' + H,
        width: W,
        height: H,
        'aria-hidden': 'true',
      });
      dots = [];
      vals = [];
      lanes.forEach(function (lane, i) {
        var y0 = TOP + i * (LH + GAP),
          pad = 6,
          ph = LH - pad * 2;
        if (i % 2 === 0)
          svg.appendChild(
            node('rect', { x: 0, y: y0, width: W, height: LH, rx: 8, class: 'band' }),
          );
        var mx = 0;
        lane.pts.forEach(function (p) {
          if (p[1] !== null && p[1] > mx) mx = p[1];
        });
        var max = lane.max || niceMax(mx * 1.15);
        var Y = function (v) {
          return y0 + pad + ph - Math.min(1, v / max) * ph;
        };
        svg.appendChild(
          node('line', {
            x1: L,
            x2: L + plotW,
            y1: y0 + LH - pad,
            y2: y0 + LH - pad,
            class: 'grid',
          }),
        );
        if (lane.warn !== undefined)
          svg.appendChild(
            node('line', {
              x1: L,
              x2: L + plotW,
              y1: Y(lane.warn),
              y2: Y(lane.warn),
              class: 'grid',
              'stroke-dasharray': '2 4',
              style: 'stroke:var(--warn);opacity:.35',
            }),
          );
        if (lane.bad !== undefined)
          svg.appendChild(
            node('line', {
              x1: L,
              x2: L + plotW,
              y1: Y(lane.bad),
              y2: Y(lane.bad),
              class: 'grid',
              'stroke-dasharray': '2 4',
              style: 'stroke:var(--bad);opacity:.35',
            }),
          );
        // line and area, broken where there is no data
        var segs = [],
          cur = [];
        lane.pts.forEach(function (p) {
          if (p[1] === null) {
            if (cur.length) segs.push(cur);
            cur = [];
          } else cur.push(p);
        });
        if (cur.length) segs.push(cur);
        segs.forEach(function (s) {
          var d = s
            .map(function (p, k) {
              return (k ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1);
            })
            .join('');
          if (s.length > 1)
            svg.appendChild(
              node('path', {
                d:
                  d +
                  'L' +
                  X(s[s.length - 1][0]).toFixed(1) +
                  ' ' +
                  (y0 + LH - pad) +
                  'L' +
                  X(s[0][0]).toFixed(1) +
                  ' ' +
                  (y0 + LH - pad) +
                  'Z',
                fill: lane.color,
                opacity: 0.11,
              }),
            );
          svg.appendChild(
            node('path', {
              d: d,
              fill: 'none',
              stroke: lane.color,
              'stroke-width': 1.8,
              'stroke-linejoin': 'round',
              'stroke-linecap': 'round',
            }),
          );
          if (s.length === 1)
            svg.appendChild(
              node('circle', { cx: X(s[0][0]), cy: Y(s[0][1]), r: 2.4, fill: lane.color }),
            );
        });
        // the stretches past the "bad" line, drawn over in red
        if (lane.bad !== undefined)
          segs.forEach(function (s) {
            var run = [];
            var flush = function () {
              if (run.length > 1)
                svg.appendChild(
                  node('path', {
                    d: run
                      .map(function (p, k) {
                        return (k ? 'L' : 'M') + X(p[0]).toFixed(1) + ' ' + Y(p[1]).toFixed(1);
                      })
                      .join(''),
                    fill: 'none',
                    stroke: 'var(--bad)',
                    'stroke-width': 2.4,
                    'stroke-linecap': 'round',
                  }),
                );
              else if (run.length === 1)
                svg.appendChild(
                  node('circle', {
                    cx: X(run[0][0]),
                    cy: Y(run[0][1]),
                    r: 2.6,
                    fill: 'var(--bad)',
                  }),
                );
              run = [];
            };
            s.forEach(function (p) {
              if (breach(lane, p[1])) run.push(p);
              else flush();
            });
            flush();
          });
        svg.appendChild(node('text', { x: 0, y: y0 + 18, class: 'lbl' }, lane.label));
        var v = node('text', { x: 0, y: y0 + 43, class: 'val' }, '–');
        svg.appendChild(v);
        var u = node('text', { x: 0, y: y0 + 43, class: 'unit' }, unitOf(lane));
        svg.appendChild(u);
        vals.push({ lane: lane, v: v, u: u });
        var dot = node('circle', {
          r: 4,
          fill: lane.color,
          stroke: 'var(--bg,#fff)',
          'stroke-width': 2,
          visibility: 'hidden',
        });
        dots.push({ dot: dot, Y: Y });
      });
      (spec.markers || []).forEach(function (m) {
        if (m.t < t0 || m.t > t1) return;
        // a small marker on the time axis, not a line through every lane: what happened is named when the cursor is near it
        var y = H - AX + 4,
          x = X(m.t);
        var tri = node('path', {
          d:
            'M' + (x - 5) + ' ' + (y + 9) + 'L' + (x + 5) + ' ' + (y + 9) + 'L' + x + ' ' + y + 'Z',
          class: 'mkt ' + m.kind,
        });
        tri.appendChild(node('title', {}, m.label));
        svg.appendChild(tri);
      });
      // time axis
      var n = Math.max(2, Math.min(8, Math.floor(plotW / 110))),
        withDay = t1 - t0 > 36 * 3600e3;
      for (var k = 0; k <= n; k++) {
        var t = t0 + (k / n) * (t1 - t0);
        svg.appendChild(
          node(
            'text',
            {
              x: X(t),
              y: H - 5,
              'text-anchor': k === 0 ? 'start' : k === n ? 'end' : 'middle',
              class: 'tick',
            },
            clock(t, withDay),
          ),
        );
      }
      curLine = node('line', { y1: TOP, y2: H - AX, class: 'cur' });
      svg.appendChild(curLine);
      dots.forEach(function (d) {
        svg.appendChild(d.dot);
      });
      var cap = node('rect', {
        x: L,
        y: 0,
        width: plotW,
        height: H - AX,
        fill: 'transparent',
        style: 'cursor:crosshair',
      });
      svg.appendChild(cap);
      // dragging across the lanes selects a stretch of time; letting go asks the page to show just that
      var brush = node('rect', {
        y: TOP,
        height: H - AX - TOP,
        class: 'brush',
        visibility: 'hidden',
      });
      svg.insertBefore(brush, curLine);
      var from = null,
        dragged = false;
      var px = function (e) {
        var r = svg.getBoundingClientRect();
        return Math.max(L, Math.min(L + plotW, (e.clientX - r.left) * (W / r.width)));
      };
      cap.addEventListener('pointerdown', function (e) {
        if (e.button !== 0) return;
        from = px(e);
        dragged = false;
        cap.setPointerCapture(e.pointerId);
      });
      cap.addEventListener('pointerup', function (e) {
        if (from === null) return;
        var a = from,
          b = px(e);
        from = null;
        brush.setAttribute('visibility', 'hidden');
        if (dragged && Math.abs(b - a) > 8) {
          var lo = Math.min(a, b),
            hi = Math.max(a, b);
          root.dispatchEvent(
            new CustomEvent('lanes-zoom', {
              bubbles: true,
              detail: {
                from: Math.round(t0 + ((lo - L) / plotW) * (t1 - t0)),
                to: Math.round(t0 + ((hi - L) / plotW) * (t1 - t0)),
              },
            }),
          );
        }
      });
      cap.addEventListener('pointermove', function (e) {
        var x = px(e);
        if (from !== null && Math.abs(x - from) > 4) {
          dragged = true;
          brush.setAttribute('x', Math.min(from, x));
          brush.setAttribute('width', Math.abs(x - from));
          brush.setAttribute('visibility', 'visible');
        }
        hovering = true;
        if (!pinned) move(snap(t0 + ((x - L) / plotW) * (t1 - t0)));
      });
      cap.addEventListener('pointerleave', function () {
        hovering = false;
        if (!pinned) cursor = latest;
        paint();
      });
      cap.addEventListener('click', function (e) {
        if (dragged) {
          dragged = false;
          return;
        }
        var r = svg.getBoundingClientRect(),
          px = (e.clientX - r.left) * (W / r.width),
          t = snap(t0 + ((px - L) / plotW) * (t1 - t0));
        pinned = !pinned || Math.abs(cursor - t) > bin; // a click on the held moment releases it; a click elsewhere holds that one
        cursor = t;
        paint();
      });
      holder.appendChild(svg);
      paint();
    }

    function snap(t) {
      if (!times.length) return t;
      var lo = 0,
        hi = times.length - 1;
      while (hi - lo > 1) {
        var mid = (lo + hi) >> 1;
        if (times[mid] < t) lo = mid;
        else hi = mid;
      }
      return Math.abs(times[lo] - t) <= Math.abs(times[hi] - t) ? times[lo] : times[hi];
    }

    function paint() {
      var x = X(cursor);
      curLine.setAttribute('x1', x);
      curLine.setAttribute('x2', x);
      vals.forEach(function (o, i) {
        var p = nearest(o.lane, cursor);
        o.v.textContent = p ? fmt(o.lane, p[1]) : '–';
        o.v.setAttribute('style', p && breach(o.lane, p[1]) ? 'fill:var(--bad-ink)' : '');
        var w = o.v.getComputedTextLength ? o.v.getComputedTextLength() : 28;
        o.u.setAttribute('x', Math.min(L - 40, w + 4));
        if (p) {
          dots[i].dot.setAttribute('cx', X(p[0]));
          dots[i].dot.setAttribute('cy', dots[i].Y(p[1]));
          dots[i].dot.setAttribute('visibility', 'visible');
        } else dots[i].dot.setAttribute('visibility', 'hidden');
      });
      var isLive = cursor === latest && !pinned && !hovering;
      when.textContent = isLive
        ? 'Now (latest sample, ' + clock(latest, t1 - t0 > 36 * 3600e3) + ')'
        : clock(cursor, t1 - t0 > 36 * 3600e3);
      pin.textContent = pinned
        ? 'pinned: click to release'
        : hovering
          ? 'hover to look, click to pin'
          : '';
      pin.className = 'ln-pin' + (pinned ? ' on' : '');
      pin.hidden = !pin.textContent;
      live.hidden = isLive;
      var near = null;
      (spec.markers || []).forEach(function (m) {
        if (Math.abs(m.t - cursor) <= markTol) near = m;
      });
      mkLabel.textContent = near ? near.label : '';
      root.dispatchEvent(
        new CustomEvent('lanes-scrub', {
          bubbles: true,
          detail: { t: cursor, pinned: pinned, live: isLive },
        }),
      );
    }
    function move(t) {
      if (t === cursor && svg) return;
      cursor = t;
      if (svg) paint();
    }

    live.addEventListener('click', function () {
      pinned = false;
      hovering = false;
      move(latest);
      paint();
    });
    root.addEventListener('keydown', function (e) {
      if (
        e.key !== 'ArrowLeft' &&
        e.key !== 'ArrowRight' &&
        e.key !== 'Home' &&
        e.key !== 'End' &&
        e.key !== 'Escape'
      )
        return;
      e.preventDefault();
      var i = times.indexOf(cursor);
      if (i < 0) i = times.length - 1;
      if (e.key === 'Escape') {
        pinned = false;
        move(latest);
        paint();
        return;
      }
      i =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? times.length - 1
            : Math.max(0, Math.min(times.length - 1, i + (e.key === 'ArrowLeft' ? -1 : 1)));
      pinned = i !== times.length - 1;
      cursor = times[i];
      paint();
    });
    var rz = null;
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (Math.abs((root.clientWidth || 0) - W) > 8) {
          cancelAnimationFrame(rz);
          rz = requestAnimationFrame(draw);
        }
      }).observe(root);
    }
    draw();
    return {
      move: function (t) {
        pinned = true;
        cursor = snap(t);
        paint();
      },
    };
  }

  window.Lanes = { mount: mount };
  function init() {
    document.querySelectorAll('.ln[data-spec]').forEach(function (r) {
      if (r.__ln) return;
      r.__ln = true;
      try {
        r.__ln = mount(r, JSON.parse(r.getAttribute('data-spec')));
      } catch (e) {
        /* the page keeps its plain figures */
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
