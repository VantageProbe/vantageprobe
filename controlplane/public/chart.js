/* Interactive time-series charts. Progressive enhancement: the server renders a plain SVG inside
 * <div class="ichart" data-spec="...">; this script replaces it with a chart that has
 *   - a crosshair and tooltip that follow the pointer (or the arrow keys),
 *   - drag to select a period, then zoom in or open that period's details,
 *   - click a point to open its details, double-click to reset the zoom,
 *   - toggles for each series and for the overlays (failures, alerts, maintenance).
 *
 * spec: {
 *   unit: 'ms' | 'pct' | 'count',
 *   height: 260,
 *   bin: 3600,                          // seconds covered by one point (for the tooltip range and the details link)
 *   check: '<uuid>',                    // passed on to the details page
 *   label: 'Response time',
 *   series: [{ id, label, color, width, area, points: [[tMs, value, {runs, failed}?], ...] }],
 *   marks:  [{ t, w, n, of }],          // failed runs per interval (t = start ms, w = width ms)
 *   bands:  [{ from, to, kind: 'alert' | 'maint', label }]
 *   events: [{ t, label }]              // moments something changed, drawn as dashed lines with a marker
 *   limits: [{ value, label }]          // where an alert rule would fire, drawn as a horizontal dashed line (same unit as the chart)
 * }
 */
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function svg(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    for (var k in attrs)
      if (attrs[k] !== null && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function h(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs)
      for (var k in attrs) {
        if (k === 'class') e.className = attrs[k];
        else e.setAttribute(k, attrs[k]);
      }
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function pad(n) {
    return n < 10 ? '0' + n : '' + n;
  }
  function fmtVal(unit, v) {
    if (v === null || v === undefined || isNaN(v)) return '–';
    if (unit === 'pct')
      return (v >= 99 && v < 100 ? Math.floor(v * 100) / 100 : Math.round(v * 100) / 100) + '%';
    if (unit === 'count') return String(Math.round(v));
    if (unit === 'score') return (Math.round(v * 1000) / 1000).toString();
    if (v < 1000) return Math.round(v) + ' ms';
    if (v < 60000) return (v / 1000).toFixed(v < 10000 ? 2 : 1) + ' s';
    return (v / 60000).toFixed(1) + ' min';
  }
  // seconds are shown when what is drawn is finer than a minute (a point per 10 or 15 seconds, or a window of an hour or less)
  function fmtTime(ms, span, secs) {
    var d = new Date(ms);
    var hm =
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + (secs ? ':' + pad(d.getSeconds()) : '');
    if (span <= 36 * 3600e3) return hm;
    if (span <= 4 * 86400e3) return MONTHS[d.getMonth()] + ' ' + d.getDate() + ' ' + hm;
    return MONTHS[d.getMonth()] + ' ' + d.getDate();
  }
  function fmtFull(ms, secs) {
    var d = new Date(ms);
    return (
      MONTHS[d.getMonth()] +
      ' ' +
      d.getDate() +
      ', ' +
      pad(d.getHours()) +
      ':' +
      pad(d.getMinutes()) +
      (secs ? ':' + pad(d.getSeconds()) : '')
    );
  }
  function fmtSpan(ms) {
    var m = Math.round(ms / 60000);
    if (m < 1) return Math.round(ms / 1000) + ' s';
    if (m < 90) return m + ' min';
    if (m < 2880) return (m / 60).toFixed(1).replace(/\.0$/, '') + ' h';
    return (m / 1440).toFixed(1).replace(/\.0$/, '') + ' d';
  }
  // the top and grid lines fall on round steps (1, 2, 2.5 or 5 times a power of ten), two to four of them; counts step by whole numbers
  // The round step (1, 2, 2.5 or 5 times a power of ten) whose axis ends lowest above the data with three to five
  // intervals, the fewer when two end at the same place; whole steps for counts. The same rule as the server's charts.
  function niceScale(max, unit) {
    // shares run to 100%, except small ones (a few percent of segments resent, a little loss), which would lie flat on the floor
    if (unit === 'pct' && !(max < 20)) return { top: 100, step: 25 };
    var whole = unit === 'count';
    var m = Math.max(
      isFinite(max) ? max : 0,
      whole ? 1 : unit === 'score' ? 0.1 : unit === 'pct' ? 1 : 10,
    );
    var k = Math.floor(Math.log10(m / 4)),
      best = null;
    [k - 1, k, k + 1].forEach(function (e) {
      [1, 2, 2.5, 5].forEach(function (f) {
        var step = f * Math.pow(10, e);
        if (whole && (step < 1 || step % 1 !== 0)) return;
        var n = Math.ceil(m / step - 1e-9);
        if (n < 3 || n > 5) return;
        var top = n * step;
        if (!best || top < best.top - 1e-9 || (Math.abs(top - best.top) < 1e-9 && n < best.n))
          best = { top: top, n: n, step: step };
      });
    });
    if (best) return { top: best.top, step: best.step };
    var s1 = whole ? 1 : Math.pow(10, Math.ceil(Math.log10(m)));
    return { top: Math.max(1, Math.ceil(m / s1 - 1e-9)) * s1, step: s1 };
  }
  function timeTicks(t0, t1, n) {
    var steps = [
      5e3,
      10e3,
      15e3,
      30e3,
      60e3,
      5 * 60e3,
      10 * 60e3,
      15 * 60e3,
      30 * 60e3,
      3600e3,
      2 * 3600e3,
      3 * 3600e3,
      6 * 3600e3,
      12 * 3600e3,
      86400e3,
      2 * 86400e3,
      7 * 86400e3,
    ];
    var step = steps[steps.length - 1];
    for (var i = 0; i < steps.length; i++)
      if ((t1 - t0) / steps[i] <= n) {
        step = steps[i];
        break;
      }
    var off = new Date(t0).getTimezoneOffset() * 60000; // align to local midnight/hour boundaries
    var first = Math.ceil((t0 - off) / step) * step + off;
    var out = [];
    for (var t = first; t <= t1; t += step) out.push(t);
    out.step = step; // the labels show seconds when the ticks are closer than a minute
    return out;
  }
  function nearestIdx(pts, t) {
    var lo = 0,
      hi = pts.length - 1;
    if (hi < 0) return -1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (pts[mid][0] < t) lo = mid;
      else hi = mid;
    }
    return Math.abs(pts[lo][0] - t) <= Math.abs(pts[hi][0] - t) ? lo : hi;
  }

  // Every chart on the page: pointing at a moment on one shows the same moment on the others (same time axis, no tooltip of their own).
  var ALL = [];

  function Chart(root) {
    ALL.push(this);
    this.root = root;
    this.says = root.getAttribute('data-spec');
    this.spec = JSON.parse(this.says);
    this.hidden = {};
    this.zoom = null;
    this.real = this.spec.series || []; // the series as the server sent them: the views below draw from these
    this.view = 'together';
    try {
      var sv = window.localStorage.getItem('vantageprobe-agent-view');
      if (sv === 'split' || sv === 'spread') this.view = sv;
    } catch (e) {
      /* the choice is not remembered */
    }
    this.hover = null; // time (ms) of the point under the pointer
    this.sel = null; // { a, b } pixel x while dragging, or the settled selection
    this.root.textContent = '';
    this.root.classList.add('ichart-ready');
    this.root.setAttribute('tabindex', '0');
    this.root.setAttribute('role', 'group');
    this.root.setAttribute(
      'aria-label',
      (this.spec.label || 'Chart') +
        '. Use the arrow keys to inspect points' +
        (this.spec.noLink ? '' : ', Enter to open the details') +
        ', F for the next failed run, P to pin a run and compare two, T for a table of the values, question mark for all keys.',
    );
    this.legend = h('div', { class: 'legend ichart-legend' });
    this.stage = h('div', { class: 'ichart-stage' });
    this.tip = h('div', { class: 'ichart-tip', role: 'status' });
    this.menu = h('div', { class: 'ichart-menu' });
    this.tip.hidden = true;
    this.menu.hidden = true;
    this.root.appendChild(this.legend);
    this.root.appendChild(this.stage);
    this.pins = []; // up to two runs pinned to compare: { t, uid }
    this.pinbar = h('div', { class: 'ichart-pins', role: 'status', 'aria-live': 'polite' });
    this.pinbar.hidden = true;
    this.root.appendChild(this.pinbar);
    this.keyhelp = h('div', { class: 'ichart-keys' });
    this.keyhelp.hidden = true;
    this.root.appendChild(this.keyhelp);
    this.table = h('div', { class: 'ichart-table' });
    this.table.hidden = true;
    this.root.appendChild(this.table);
    this.stage.appendChild(this.tip);
    this.stage.appendChild(this.menu);
    var self = this;
    this.applyView();
    this.buildLegend();
    this.draw();
    this.rebuildSplit();
    if (window.ResizeObserver)
      new ResizeObserver(function () {
        if (self.stage.clientWidth !== self.w) self.draw();
      }).observe(this.stage);
    root.addEventListener('keydown', function (e) {
      self.key(e);
    });
    document.addEventListener('pointerdown', function (e) {
      if (!self.menu.hidden && !self.menu.contains(e.target) && !self.stage.contains(e.target))
        self.clearSel();
    });
  }

  // The usual range of the run's time from the one place drawn (spec.usual): steps of [from, lo, hi], and where the "slower than usual"
  // alert would fire when a rule covers the check. Only while its line is on the chart.
  Chart.prototype.usualSeries = function () {
    var u = this.spec.usual;
    if (!u || !u.pts || !u.pts.length) return null;
    return (this.spec.series || []).some(function (se) {
      return se.id === u.series;
    })
      ? u
      : null;
  };
  Chart.prototype.usualAt = function (t) {
    var u = this.usualSeries();
    if (!u) return null;
    var pts = u.pts,
      lo = 0,
      hi = pts.length - 1;
    if (t < pts[0][0]) return null;
    while (lo < hi) {
      var mid = (lo + hi + 1) >> 1;
      if (pts[mid][0] <= t) lo = mid;
      else hi = mid - 1;
    }
    return { lo: pts[lo][1], hi: pts[lo][2], alert: u.alert ? u.alert[lo] : null };
  };
  Chart.prototype.buildLegend = function () {
    var self = this,
      s = this.spec;
    this.legend.textContent = '';
    var add = function (id, label, color, opts) {
      var b = h('button', {
        type: 'button',
        class: 'lg-btn',
        'aria-pressed': 'true',
        title:
          opts && opts.agent
            ? 'Hide or show ' +
              opts.agent +
              '’s line on the chart (the run shown below does not change)'
            : 'Click to show or hide',
      });
      var dot = h('i', opts && opts.square ? { class: 'sq' } : null);
      dot.style.background = color;
      if (opts && opts.dim) dot.style.opacity = opts.dim;
      b.appendChild(dot);
      b.appendChild(document.createTextNode(label));
      b.addEventListener('click', function () {
        self.hidden[id] = !self.hidden[id];
        b.setAttribute('aria-pressed', self.hidden[id] ? 'false' : 'true');
        b.classList.toggle('off', !!self.hidden[id]);
        self.draw();
      });
      self.legend.appendChild(b);
      self.lgBtns[id] = b;
    };
    this.lgBtns = {};
    if (this.multi())
      this.legend.appendChild(h('span', { class: 'lg-lab' }, 'Agents on the chart'));
    (s.series || []).forEach(function (se) {
      add('s:' + se.id, se.label, se.color, {
        square: se.stack && !self.unstack,
        agent: self.multi() ? se.agent : null,
      });
    });
    if (this.usualSeries()) add('usual', 'Usual range', 'var(--acc)', { dim: 0.3, square: true });
    if ((s.marks || []).length)
      add('marks', 'Failed runs', 'var(--bad)', { dim: 0.55, square: true });
    var kinds = {};
    (s.bands || []).forEach(function (b) {
      kinds[b.kind] = true;
    });
    if (kinds.alert) add('alert', 'Alert firing', 'var(--bad)', { dim: 0.9, square: true });
    if (kinds.maint) add('maint', 'Maintenance', 'var(--acc)', { dim: 0.35, square: true });
    if ((s.events || []).length) add('events', 'Settings changed', 'var(--ink2)', { dim: 0.9 });
    // parts of a whole are drawn as layers; as lines, each is seen against its own baseline (to compare one part over time)
    if (
      (s.series || []).some(function (se) {
        return se.stack;
      })
    ) {
      var sw = h(
        'button',
        {
          type: 'button',
          class: 'lg-btn lg-mode',
          'aria-pressed': self.unstack ? 'true' : 'false',
        },
        self.unstack ? 'Show as layers' : 'Show as lines',
      );
      sw.title = self.unstack
        ? 'Pile the phases up under the transaction time, so each one’s share is seen'
        : 'Draw each phase as its own line, so one phase is easy to follow over time';
      sw.addEventListener('click', function () {
        self.unstack = !self.unstack;
        self.buildLegend();
        self.draw();
      });
      this.legend.appendChild(sw);
    }
    // several agents on one measure: drawn together, one chart each on the same scale, or as a band with their median
    if (this.multi()) {
      var vw = h('span', {
        class: 'lg-views',
        role: 'group',
        'aria-label': 'How to draw the agents',
      });
      [
        ['together', 'Together', 'Every agent as its own line on one chart'],
        ['split', 'Split', 'One chart for each agent, on the same time axis and the same scale'],
        ['spread', 'Spread', 'The median of the agents with a band from the best to the worst'],
      ].forEach(function (v) {
        if (v[0] === 'spread' && self.spec.exact) return;
        var b = h(
          'button',
          {
            type: 'button',
            class: 'lg-btn lg-mode',
            'aria-pressed': self.view === v[0] ? 'true' : 'false',
            'data-view': v[0],
            title: v[2],
          },
          v[1],
        );
        b.addEventListener('click', function () {
          self.view = v[0];
          try {
            window.localStorage.setItem('vantageprobe-agent-view', v[0]);
          } catch (e) {
            /* not remembered */
          }
          self.applyView();
          self.buildLegend();
          self.draw();
          self.rebuildSplit();
        });
        vw.appendChild(b);
      });
      this.legend.appendChild(vw);
    }
    // the same numbers as a table, for reading exact values, a screen reader, or copying out
    var tb = h(
      'button',
      {
        type: 'button',
        class: 'lg-btn lg-mode',
        'aria-pressed': self.showTable ? 'true' : 'false',
      },
      self.showTable ? 'Hide table' : 'Table',
    );
    tb.title = 'Show the values in the window as a table';
    tb.addEventListener('click', function () {
      self.showTable = !self.showTable;
      self.buildLegend();
      self.renderTable();
    });
    this.legend.appendChild(tb);
    this.reset = h('button', { type: 'button', class: 'lg-btn lg-reset' }, 'Reset zoom');
    this.reset.hidden = true;
    this.reset.addEventListener('click', function () {
      self.zoom = null;
      self.clearSel();
      self.draw();
    });
    this.legend.appendChild(this.reset);
    this.hint = h(
      'span',
      { class: 'lg-hint mut' },
      'Drag to select a period · Shift+click pins a run · ? for keys',
    );
    this.legend.appendChild(this.hint);
  };

  // Replace what the chart shows with another window of the same check. span = [from, to] in ms.
  // keep: new data for the same view (a live update), so the zoom and the series switched off stay as they are
  Chart.prototype.setData = function (part, span, keep) {
    this.real = part.series || [];
    this.spec.series = this.real;
    this.spec.marks = part.marks || [];
    this.spec.usual = part.usual || null;
    this.spec.agent = part.agent || null;
    if (part.bin) this.spec.bin = part.bin;
    this.spec.exact = !!part.exact;
    if (part.unit) this.spec.unit = part.unit;
    if (part.label) {
      this.spec.label = part.label;
      this.root.setAttribute('aria-label', part.label + '. Use the arrow keys to inspect points.');
    }
    if (span || !keep) this.span = span || null;
    if (!keep) {
      this.zoom = null;
      this.hidden = {};
    }
    var at = keep ? this.hover : null; // what is being pointed at stays pointed at
    this.hover = null;
    this.clearSel();
    var lg = this.legend;
    lg.style.minHeight = lg.offsetHeight + 'px';
    this.applyView();
    this.buildLegend();
    if (at !== null) this.hover = this.snap(at);
    this.draw();
    this.rebuildSplit();
    requestAnimationFrame(function () {
      lg.style.minHeight = '';
    });
  };

  // Several agents have run the one measure on this chart.
  Chart.prototype.multi = function () {
    // distinct agents: the phases of one agent's runs each name that agent, and are not several places
    var seen = {};
    (this.real || []).forEach(function (se) {
      if (se.agent) seen[se.agent] = 1;
    });
    return Object.keys(seen).length > 1;
  };

  // What the chart itself draws for the chosen view: every agent (together), none of them (split: the charts below draw them), or one
  // series, the median of the agents with the best and the worst as its range (spread).
  Chart.prototype.applyView = function () {
    var real = this.real || [];
    if (!this.multi() || this.view === 'together') {
      this.spec.series = real;
      return;
    }
    if (this.view === 'split') {
      this.spec.series = real;
      return;
    }
    var by = {},
      agents = real.filter(function (se) {
        return se.agent;
      });
    agents.forEach(function (se) {
      se.points.forEach(function (p) {
        (by[p[0]] = by[p[0]] || []).push({ v: p[1], m: p[2] || {}, a: se.agent });
      });
    });
    var pts = Object.keys(by)
      .map(Number)
      .sort(function (a, b) {
        return a - b;
      })
      .map(function (t) {
        var vs = by[t].filter(function (q) {
          return q.v !== null && q.v !== undefined;
        });
        if (!vs.length) return [t, null, { runs: by[t].length, failed: by[t].length }];
        vs.sort(function (a, b) {
          return a.v - b.v;
        });
        var mid =
          vs.length % 2
            ? vs[(vs.length - 1) / 2].v
            : (vs[vs.length / 2 - 1].v + vs[vs.length / 2].v) / 2;
        var worst = vs[vs.length - 1];
        return [
          t,
          Math.round(mid * 10) / 10,
          {
            runs: vs.length,
            failed: by[t].length - vs.length,
            min: vs[0].v,
            max: worst.v,
            uid: worst.m.uid,
          },
        ];
      });
    this.spec.series = [
      {
        id: 'spread',
        label: 'Median of ' + agents.length + ' agents (band: best to worst)',
        color: 'var(--s1)',
        width: 2,
        points: pts,
      },
    ];
  };

  Chart.prototype.dropSplit = function () {
    if (!this.split) return;
    var kids = this.kids || [];
    ALL = ALL.filter(function (c) {
      return kids.indexOf(c) < 0;
    });
    this.split.remove();
    this.split = null;
    this.kids = [];
  };

  // Split: a chart for each agent under the legend, all on the time axis and the scale of the window, so a place that is slow or down stands out
  // next to the others and nothing lies on top of anything else. The pointer on one shows the same moment on all of them.
  Chart.prototype.rebuildSplit = function () {
    var self = this;
    this.dropSplit();
    var on = this.multi() && this.view === 'split';
    this.stage.style.display = on ? 'none' : '';
    if (!on) return;
    var dom = this.domain(),
      max = 0;
    this.real.forEach(function (se) {
      se.points.forEach(function (p) {
        if (p[0] >= dom[0] && p[0] <= dom[1]) {
          if (p[1] !== null && p[1] > max) max = p[1];
          if (p[2] && typeof p[2].max === 'number' && p[2].max > max) max = p[2].max;
        }
      });
    });
    this.split = h('div', { class: 'ichart-split' });
    this.legend.parentNode.insertBefore(this.split, this.legend.nextSibling);
    this.kids = [];
    this.real
      .filter(function (se) {
        return se.agent;
      })
      .forEach(function (se) {
        var box = h('div', { class: 'split-one' });
        var head = h('div', { class: 'split-head' });
        var dot = h('i', {});
        dot.style.background = se.color;
        head.appendChild(dot);
        head.appendChild(h('b', {}, se.agent));
        var failed = (self.spec.marks || []).filter(function (m) {
          return m.a === se.agent;
        });
        var n = failed.reduce(function (a, m) {
          return a + (m.n || 1);
        }, 0);
        head.appendChild(
          h('span', { class: 'mut' }, n ? n + ' failed in view' : 'no failures in view'),
        );
        box.appendChild(head);
        var kid = h('div', { class: 'ichart' });
        var sub = JSON.parse(JSON.stringify(self.spec));
        sub.series = [se];
        sub.marks = (sub.marks || []).filter(function (m) {
          return !m.a || m.a === se.agent;
        });
        sub.agent = se.agent;
        sub.height = 150;
        sub.noLane = true;
        sub.yMax = max;
        sub.select = false;
        kid.setAttribute('data-spec', JSON.stringify(sub));
        box.appendChild(kid);
        self.split.appendChild(box);
        var c = new Chart(kid);
        c.span = self.span;
        c.zoom = self.zoom;
        c.view = 'together';
        c.draw();
        kid.__chart = c;
        self.kids.push(c);
      });
  };

  // Mark the run that is open below the chart (time in ms), or clear it with null.
  Chart.prototype.select = function (t) {
    this.selected = t;
    this.draw();
  };

  Chart.prototype.domain = function () {
    if (this.zoom) return this.zoom;
    if (this.span) return this.span; // a window chosen from outside (the range buttons or the overview strip)
    var lo = Infinity,
      hi = -Infinity;
    (this.spec.series || []).forEach(function (se) {
      se.points.forEach(function (p) {
        if (p[0] < lo) lo = p[0];
        if (p[0] > hi) hi = p[0];
      });
    });
    (this.spec.marks || []).forEach(function (m) {
      if (m.t < lo) lo = m.t;
      if (m.t + (m.w || 0) > hi) hi = m.t + (m.w || 0);
    });
    if (!isFinite(lo)) {
      lo = Date.now() - 3600e3;
      hi = Date.now();
    }
    if (hi <= lo) hi = lo + 60e3;
    return [lo, hi];
  };

  // The longest wait between two points that still counts as one stretch: three times the usual spacing, and never less than three of the chart's own buckets.
  function gapLimit(points, binMs) {
    var d = [];
    for (var i = 1; i < points.length; i++) d.push(points[i][0] - points[i - 1][0]);
    d.sort(function (p, q) {
      return p - q;
    });
    var median = d.length ? d[Math.floor(d.length / 2)] : 0;
    return Math.max(3 * median, 3 * binMs);
  }

  // Every run (or period of runs) the chart knows of, with whether it failed: what the run lane draws.
  Chart.prototype.laneRuns = function () {
    var s = this.spec,
      by = {};
    (s.series || []).forEach(function (se) {
      se.points.forEach(function (p) {
        var m = p[2] || {};
        if (!m.uid && typeof m.runs !== 'number') return;
        var r = (by[p[0]] = by[p[0]] || { t: p[0], w: 0, failed: 0, of: 0 });
        if (typeof m.runs === 'number') {
          r.w = (s.bin || 0) * 1000;
          // several measures of the same runs repeat the count: the largest is the period's
          r.of = Math.max(r.of, m.runs);
          r.failed = Math.max(r.failed, m.failed || 0);
        }
      });
    });
    (s.marks || []).forEach(function (m) {
      var r = (by[m.t] = by[m.t] || { t: m.t, w: m.w || 0, failed: 0, of: 0 });
      if (m.w) {
        r.w = m.w;
        r.failed = (r.mw ? r.failed : 0) + (m.n || 1);
        r.mw = true;
        r.of = Math.max(r.of, m.of || 0);
      } else r.failed = 1;
    });
    return Object.keys(by).map(function (k) {
      return by[k];
    });
  };

  Chart.prototype.draw = function () {
    var self = this,
      s = this.spec;
    var old = this.stage.querySelector('svg');
    if (old) {
      // hold the height while the drawing is replaced, so the page does not shrink and scroll back for an instant
      this.stage.style.minHeight = old.getBoundingClientRect().height + 'px';
      old.remove();
      var stage = this.stage;
      requestAnimationFrame(function () {
        stage.style.minHeight = '';
      });
    }
    var W = Math.max(320, this.stage.clientWidth || 640),
      H = s.height || (W < 520 ? 220 : 260);
    this.w = this.stage.clientWidth;
    this.W = W;
    this.H = H;
    var runs = s.noLane ? [] : this.laneRuns(),
      LANE = runs.length ? 20 : 0;
    var L = 56,
      R = 14,
      T = s.select ? 22 : 14,
      B = 28 + LANE;
    this.pl = { L: L, R: W - R, T: T, B: H - B };
    var dom = this.domain(),
      t0 = dom[0],
      t1 = dom[1];
    this.t0 = t0;
    this.t1 = t1;
    var x = function (t) {
      return L + ((t - t0) / (t1 - t0)) * (W - L - R);
    };
    this.x = x;
    // layers: each visible part sits on the ones before it, at the same moment
    var layers = this.unstack
      ? []
      : (s.series || []).filter(function (se) {
          return se.stack && !self.hidden['s:' + se.id];
        });
    var acc = {};
    this.layerAt = {}; // series id -> { t: [base, top] }
    layers.forEach(function (se) {
      var m = {};
      se.points.forEach(function (p) {
        if (p[1] === null || p[1] === undefined) return;
        var base = acc[p[0]] || 0;
        acc[p[0]] = base + p[1];
        m[p[0]] = [base, base + p[1]];
      });
      self.layerAt[se.id] = m;
    });
    this.layerSum = acc;
    // y range from what is visible
    var max = s.yMax || 0;
    for (var lt in acc) if (+lt >= t0 && +lt <= t1 && acc[lt] > max) max = acc[lt];
    (s.series || []).forEach(function (se) {
      if (self.hidden['s:' + se.id]) return;
      se.points.forEach(function (p) {
        if (p[0] >= t0 && p[0] <= t1 && p[1] !== null && p[1] > max) max = p[1];
        if (p[0] >= t0 && p[0] <= t1 && p[2] && typeof p[2].max === 'number' && p[2].max > max)
          max = p[2].max;
      });
    });
    // a limit joins the scale when it is near the data (within three times it); one far above would flatten the line it is meant to be compared with
    var limits = (s.limits || []).filter(function (l) {
      return typeof l.value === 'number' && l.value > 0 && l.value <= Math.max(max, 1) * 3;
    });
    limits.forEach(function (l) {
      if (l.value > max) max = l.value;
    });
    this.limitsShown = limits;
    var scale = niceScale(max * 1.05, s.unit);
    var top = scale.top;
    var y = function (v) {
      return T + (1 - v / top) * (H - T - B);
    };
    this.y = y;
    this.top = top;

    var el = svg('svg', {
      class: 'chart ichart-svg',
      width: W,
      height: H,
      viewBox: '0 0 ' + W + ' ' + H,
      role: 'img',
      'aria-label': s.label || 'Chart',
    });
    this.stage.insertBefore(el, this.tip);
    this.svgEl = el;
    var defs = svg('defs', {}, el);
    var pat = svg(
      'pattern',
      {
        id: 'hatch' + (this.uid = this.uid || Math.random().toString(36).slice(2, 7)),
        width: 6,
        height: 6,
        patternUnits: 'userSpaceOnUse',
        patternTransform: 'rotate(45)',
      },
      defs,
    );
    svg('rect', { width: 6, height: 6, fill: 'var(--bad)', opacity: 0.1 }, pat);
    svg(
      'line',
      { x1: 0, y1: 0, x2: 0, y2: 6, stroke: 'var(--bad)', 'stroke-width': 2, opacity: 0.45 },
      pat,
    );

    // grid + y labels
    for (var gi = 0; gi * scale.step <= top + 1e-9; gi++) {
      var gv = gi * scale.step;
      svg(
        'line',
        { class: 'grid', x1: L, x2: W - R, y1: y(gv).toFixed(1), y2: y(gv).toFixed(1) },
        el,
      );
      var tx = svg(
        'text',
        { x: L - 8, y: (y(gv) + 4).toFixed(1), 'text-anchor': 'end', class: 'tick' },
        el,
      );
      tx.textContent = fmtVal(s.unit, gv);
    }
    // x labels
    var n = Math.max(3, Math.floor((W - L - R) / 110));
    var ticks = timeTicks(t0, t1, n);
    // seconds when the ticks are closer than a minute, and for any window of ten minutes or less: that is where a run every 10 seconds is told apart
    var tickSecs = ticks.step < 60e3 || t1 - t0 <= 10 * 60e3;
    ticks.forEach(function (t) {
      var px = x(t);
      svg(
        'line',
        { class: 'grid vgrid', x1: px.toFixed(1), x2: px.toFixed(1), y1: T, y2: H - B },
        el,
      );
      var tx = svg(
        'text',
        { x: px.toFixed(1), y: H - 8, 'text-anchor': 'middle', class: 'tick' },
        el,
      );
      tx.textContent = fmtTime(t, t1 - t0, tickSecs);
    });
    // the run lane: one tick per run under the plot, green when it passed and red when it failed (a period of runs is red as far as
    // its share of failures), so which runs failed is read at a glance however busy the lines above are
    if (LANE) {
      var ly = H - B + 10,
        lh = 8,
        lane = svg('g', { class: 'runlane' }, el);
      svg('rect', { x: L, y: ly, width: W - L - R, height: lh, rx: 3, class: 'lane-track' }, lane);
      var lt0 = svg(
        'text',
        { x: L - 8, y: ly + 7.5, 'text-anchor': 'end', class: 'tick lane-label' },
        lane,
      );
      lt0.textContent = 'Runs';
      var inView = runs.filter(function (r) {
        return r.t + (r.w || 0) >= t0 && r.t <= t1;
      });
      var spacing = inView.length > 1 ? (W - L - R) / inView.length : 8;
      var tw = Math.max(1.5, Math.min(5, spacing * 0.55));
      // passes first, failures over them
      inView
        .slice()
        .sort(function (a, b) {
          return (a.failed ? 1 : 0) - (b.failed ? 1 : 0);
        })
        .forEach(function (r) {
          var a = x(Math.max(t0, r.t)),
            z = r.w ? x(Math.min(t1, r.t + r.w)) : a;
          var wid = r.w ? Math.max(1.5, z - a - 1) : r.failed ? Math.max(3, tw) : tw;
          var cx = r.w ? a : a - wid / 2;
          var share = r.of ? r.failed / r.of : r.failed ? 1 : 0;
          svg(
            'rect',
            {
              x: cx.toFixed(1),
              y: r.failed ? ly - 2 : ly + 1,
              width: wid.toFixed(1),
              height: r.failed ? lh + 4 : lh - 2,
              rx: 1,
              class: r.failed ? 'lane-bad' : 'lane-ok',
              opacity: r.failed ? (0.45 + 0.55 * share).toFixed(2) : null,
            },
            lane,
          );
        });
    }
    // where an alert would fire
    (this.limitsShown || []).forEach(function (l) {
      var py = y(l.value);
      svg(
        'line',
        {
          x1: L,
          x2: W - R,
          y1: py.toFixed(1),
          y2: py.toFixed(1),
          stroke: 'var(--bad)',
          'stroke-width': 1,
          'stroke-dasharray': '6 4',
          opacity: 0.7,
          class: 'limit',
        },
        el,
      );
      var lt = svg(
        'text',
        { x: W - R - 4, y: (py - 4).toFixed(1), 'text-anchor': 'end', class: 'tick limit-label' },
        el,
      );
      lt.textContent = l.label;
    });
    // the usual range (behind the data): a soft band that steps with the hour of the day, and the alert's limit as a dashed line over it
    var usual = this.usualSeries();
    if (usual && !self.hidden.usual && !self.hidden['s:' + usual.series]) {
      var up = [],
        down = [],
        al = [];
      var clampY = function (v) {
        return Math.max(T, Math.min(H - B, y(v)));
      };
      usual.pts.forEach(function (p, i) {
        var a = Math.max(p[0], t0),
          z = Math.min(i + 1 < usual.pts.length ? usual.pts[i + 1][0] : t1, t1);
        if (z <= a) return;
        up.push(
          x(a).toFixed(1) + ',' + clampY(p[2]).toFixed(1),
          x(z).toFixed(1) + ',' + clampY(p[2]).toFixed(1),
        );
        down.unshift(
          x(z).toFixed(1) + ',' + clampY(p[1]).toFixed(1),
          x(a).toFixed(1) + ',' + clampY(p[1]).toFixed(1),
        );
        if (usual.alert && usual.alert[i] <= top)
          al.push(
            x(a).toFixed(1) + ',' + y(usual.alert[i]).toFixed(1),
            x(z).toFixed(1) + ',' + y(usual.alert[i]).toFixed(1),
          );
      });
      if (up.length) {
        var ub = svg('polygon', { points: up.concat(down).join(' '), class: 'usual-band' }, el);
        svg('title', {}, ub).textContent = 'Usual range, from ' + (usual.basis || 'earlier runs');
        svg('polyline', { points: up.join(' '), class: 'usual-edge' }, el);
        if (al.length) {
          svg('polyline', { points: al.join(' '), class: 'usual-alert' }, el);
        }
      }
    }
    // An alert belongs to the agent whose runs it followed. One agent's chart shows only its own; where several agents are drawn together
    // an agent's alert is a strip in that agent's colour (a full-height shade would read as if every agent had the problem), and an alert
    // about the check as a whole (no agent) shades the full height.
    var seriesOf = {};
    (s.series || []).forEach(function (se) {
      seriesOf[se.id] = se;
    });
    var several = (s.series || []).length > 1;
    var laneAgents = [];
    (s.bands || []).forEach(function (b) {
      if (
        b.kind === 'alert' &&
        b.agent &&
        seriesOf[b.agent] &&
        several &&
        laneAgents.indexOf(b.agent) < 0 &&
        b.to > t0 &&
        b.from < t1
      )
        laneAgents.push(b.agent);
    });
    var applies = function (b) {
      return !(b.agent && s.agent && b.agent !== s.agent);
    };
    var lane = function (b) {
      return b.kind === 'alert' && b.agent && several && seriesOf[b.agent]
        ? laneAgents.indexOf(b.agent)
        : -1;
    };
    // bands (behind the data)
    (s.bands || []).forEach(function (b) {
      if (self.hidden[b.kind]) return;
      if (!applies(b)) return;
      if (lane(b) >= 0) return; // drawn as a strip, below
      var a = Math.max(b.from, t0),
        z = Math.min(b.to, t1);
      if (z <= a) return;
      // one agent's alert on a chart of every agent together (a fleet chart): a strip along the top naming that agent, not a
      // hatch over the whole chart, which would say every place was in trouble
      if (b.kind === 'alert' && b.agent && !s.agent && !seriesOf[b.agent]) {
        var st = svg(
          'rect',
          {
            x: x(a).toFixed(1),
            y: T,
            width: Math.max(3, x(z) - x(a)).toFixed(1),
            height: 5,
            rx: 2,
            fill: 'var(--bad)',
            opacity: 0.85,
            class: 'band band-alert band-agent',
          },
          el,
        );
        svg('title', {}, st).textContent = 'Alert: ' + b.label + ' (' + b.agent + ' only)';
        if (x(z) - x(a) > 120)
          svg(
            'text',
            {
              x: (x(a) + 6).toFixed(1),
              y: T + 17,
              class: 'tick band-label',
              style: 'font-weight:600;fill:var(--bad)',
            },
            el,
          ).textContent = b.agent + ': alert firing';
        return;
      }
      var r = svg(
        'rect',
        {
          x: x(a).toFixed(1),
          y: T,
          width: Math.max(2, x(z) - x(a)).toFixed(1),
          height: H - T - B,
          fill: b.kind === 'alert' ? 'url(#hatch' + self.uid + ')' : 'var(--acc)',
          opacity: b.kind === 'alert' ? 1 : 0.14,
          class: 'band band-' + b.kind,
        },
        el,
      );
      var title = svg('title', {}, r);
      title.textContent = (b.kind === 'alert' ? 'Alert: ' : 'Maintenance: ') + b.label;
      if (x(z) - x(a) > 84)
        svg(
          'text',
          {
            x: (x(a) + 6).toFixed(1),
            y: T + 15,
            class: 'tick band-label',
            // a style, because the stylesheet's colour for chart text would win over an attribute
            style: 'font-weight:600;fill:' + (b.kind === 'alert' ? 'var(--bad)' : 'var(--acc)'),
          },
          el,
        ).textContent = b.kind === 'alert' ? 'Alert firing' : 'Maintenance';
      svg(
        'rect',
        {
          x: x(a).toFixed(1),
          y: T,
          width: Math.max(2, x(z) - x(a)).toFixed(1),
          height: 3,
          fill: b.kind === 'alert' ? 'var(--bad)' : 'var(--acc)',
        },
        el,
      );
    });
    // the strips of the agents that alerted: one lane each, in the agent's own colour
    if (!self.hidden.alert)
      (s.bands || []).forEach(function (b) {
        var ln = lane(b);
        if (ln < 0) return;
        var a = Math.max(b.from, t0),
          z = Math.min(b.to, t1);
        if (z <= a) return;
        var col = seriesOf[b.agent].color,
          yy = T + 4 + ln * 8;
        var r = svg(
          'rect',
          {
            x: x(a).toFixed(1),
            y: yy,
            width: Math.max(3, x(z) - x(a)).toFixed(1),
            height: 6,
            rx: 2,
            fill: col,
            stroke: 'var(--bad)',
            'stroke-width': 1,
            opacity: 0.9,
            class: 'band band-alert band-agent',
          },
          el,
        );
        svg('title', {}, r).textContent = 'Alert: ' + b.label + ' (' + b.agent + ')';
        if (x(z) - x(a) > 120)
          svg(
            'text',
            {
              x: (x(a) + 6).toFixed(1),
              y: yy + 14,
              class: 'tick band-label',
              style: 'font-weight:600;fill:' + col,
            },
            el,
          ).textContent = b.agent + ': alert firing';
      });
    // A failure is a bar with a dot; failures too close to tell apart (and buckets of runs on a long window) share one marker that gives the count.
    if (!this.hidden.marks) {
      var items = (s.marks || [])
        .filter(function (m) {
          return m.t + (m.w || 0) >= t0 && m.t <= t1;
        })
        .map(function (m) {
          var lo = x(Math.max(t0, m.t)),
            hi = x(Math.min(t1, m.t + (m.w || 0)));
          return { px: (lo + hi) / 2, wid: hi - lo, n: m.n || 1, v: m.w ? undefined : m.v, a: m.a };
        })
        .sort(function (a, b) {
          return a.px - b.px;
        });
      var groups = [];
      items.forEach(function (it) {
        var g = groups[groups.length - 1];
        if (g && it.px - g.last < 7) {
          if (it.a && g.ags.indexOf(it.a) < 0) g.ags.push(it.a);
          g.n += it.n;
          g.v = undefined;
          g.last = it.px;
          g.hi = Math.max(g.hi, it.px + it.wid / 2);
        } else
          groups.push({
            first: it.px,
            last: it.px,
            n: it.n,
            v: it.v,
            ags: it.a ? [it.a] : [],
            lo: it.px - it.wid / 2,
            hi: it.px + it.wid / 2,
          });
      });
      groups.forEach(function (g) {
        var cx = (g.first + g.last) / 2,
          // failures one after another are one stretch: the tint covers all of it, not only its middle
          bw = Math.max(6, g.n > 1 ? g.hi - g.lo + 6 : Math.min(18, g.hi - g.lo)),
          gm = svg('g', { class: 'fmark', 'data-n': g.n }, el);
        svg('title', {}, gm).textContent =
          g.n +
          (g.n === 1 ? ' failed run' : ' failed runs') +
          (g.ags.length ? ' (' + g.ags.join(', ') + ')' : '');
        svg(
          'rect',
          {
            x: (cx - bw / 2).toFixed(1),
            y: T,
            width: bw.toFixed(1),
            height: H - T - B,
            class: 'fcol',
            rx: 2,
          },
          gm,
        );
        if (g.n === 1 || bw < 14)
          svg(
            'line',
            { x1: cx.toFixed(1), x2: cx.toFixed(1), y1: T, y2: H - B, class: 'fline' },
            gm,
          );
        if (g.n > 1) {
          svg(
            'circle',
            { cx: cx.toFixed(1), cy: T + 8, r: 8, fill: 'var(--bad)', class: 'fbadge' },
            gm,
          );
          svg(
            'text',
            {
              x: cx.toFixed(1),
              y: T + 11.5,
              'text-anchor': 'middle',
              fill: '#fff',
              'font-size': 10,
              'font-weight': 700,
              class: 'fcount',
            },
            gm,
          ).textContent = g.n > 99 ? '99+' : String(g.n);
        } else if (g.v !== undefined && g.v !== null) {
          // a single failed run that measured something: a red cross on the plot where it stands
          var fy = Math.max(T + 6, Math.min(H - B - 6, y(Math.min(g.v, top))));
          svg('circle', { cx: cx.toFixed(1), cy: fy.toFixed(1), r: 6.5, class: 'fx-ring' }, gm);
          svg(
            'path',
            {
              d:
                'M' +
                (cx - 2.8).toFixed(1) +
                ' ' +
                (fy - 2.8).toFixed(1) +
                'l5.6 5.6m0 -5.6l-5.6 5.6',
              class: 'fx-cross',
            },
            gm,
          );
        } else svg('circle', { cx: cx.toFixed(1), cy: T + 5, r: 5, class: 'fx-ring' }, gm);
      });
    }
    // moments the check's settings changed: dashed line, a diamond at the top, details in the tooltip
    if (!this.hidden.events)
      (s.events || []).forEach(function (ev) {
        if (ev.t < t0 || ev.t > t1) return;
        var px = x(ev.t);
        svg(
          'line',
          {
            x1: px.toFixed(1),
            x2: px.toFixed(1),
            y1: T,
            y2: H - B,
            stroke: 'var(--ink2)',
            'stroke-width': 1,
            'stroke-dasharray': '4 3',
            opacity: 0.55,
            class: 'event',
          },
          el,
        );
        svg(
          'path',
          {
            d: 'M' + px.toFixed(1) + ' ' + (T - 1) + 'l4 4-4 4-4-4z',
            fill: 'var(--ink2)',
            class: 'event',
          },
          el,
        );
      });
    // layers, under every line
    layers.forEach(function (se) {
      var gap = gapLimit(se.points, (s.bin || 0) * 1000),
        at = self.layerAt[se.id],
        segs = [],
        cur = [],
        prevT = null;
      se.points.forEach(function (p) {
        if (prevT !== null && p[0] - prevT > gap && cur.length) {
          segs.push(cur);
          cur = [];
        }
        prevT = p[0];
        var v = at[p[0]];
        if (!v) {
          if (cur.length) segs.push(cur);
          cur = [];
          return;
        }
        cur.push([x(p[0]), y(v[1]), y(v[0])]);
      });
      if (cur.length) segs.push(cur);
      segs.forEach(function (sg) {
        if (sg.length < 2) {
          var q = sg[0];
          svg(
            'line',
            {
              x1: q[0].toFixed(1),
              x2: q[0].toFixed(1),
              y1: q[1].toFixed(1),
              y2: q[2].toFixed(1),
              stroke: se.color,
              'stroke-width': 3,
            },
            el,
          );
          return;
        }
        var up = sg.map(function (q) {
          return q[0].toFixed(1) + ',' + q[1].toFixed(1);
        });
        var down = sg
          .slice()
          .reverse()
          .map(function (q) {
            return q[0].toFixed(1) + ',' + q[2].toFixed(1);
          });
        svg(
          'polygon',
          {
            points: up.concat(down).join(' '),
            fill: se.color,
            'fill-opacity': 0.78,
            class: 'layer',
            'data-series': se.id,
          },
          el,
        );
        // a hairline of the page's colour between two layers, so neighbours of similar colour stay apart
        svg(
          'polyline',
          {
            points: up.join(' '),
            fill: 'none',
            stroke: 'var(--panel)',
            'stroke-width': 1,
            'stroke-linejoin': 'round',
          },
          el,
        );
      });
    });
    // series
    var soft =
      !layers.length &&
      (s.series || []).filter(function (se) {
        return !self.hidden['s:' + se.id];
      }).length <= 2;
    (s.series || []).forEach(function (se, si) {
      if (self.hidden['s:' + se.id]) return;
      if (se.stack && !self.unstack) return; // drawn above as a layer
      if (soft && !se.area) {
        var gid = 'g' + self.uid + '-' + si,
          lg = svg('linearGradient', { id: gid, x1: 0, x2: 0, y1: 0, y2: 1 }, defs);
        svg('stop', { offset: '0', style: 'stop-color:' + se.color + ';stop-opacity:0.22' }, lg);
        svg('stop', { offset: '1', style: 'stop-color:' + se.color + ';stop-opacity:0' }, lg);
        se._grad = gid;
      } else se._grad = null;
      // A stretch with no runs at all is no data either: the line breaks where the wait is much longer than the usual spacing (a paused check, an agent
      // that was away), instead of joining the two sides as if the check had been measured in between.
      var gap = gapLimit(se.points, (s.bin || 0) * 1000);
      var segs = [],
        cur = [],
        prevT = null;
      se.points.forEach(function (p) {
        if (prevT !== null && p[0] - prevT > gap && cur.length) {
          segs.push(cur);
          cur = [];
        }
        prevT = p[0];
        if (p[1] === null || p[1] === undefined) {
          if (cur.length) segs.push(cur);
          cur = [];
          return;
        }
        cur.push(x(p[0]).toFixed(1) + ',' + y(p[1]).toFixed(1));
      });
      if (cur.length) segs.push(cur);
      // the range an averaged point hides: from the fastest to the slowest run in it, so a spike is seen even where the line smooths it
      var band = [],
        bandSegs = [],
        bandPrev = null;
      se.points.forEach(function (p) {
        if (bandPrev !== null && p[0] - bandPrev > gap && band.length) {
          bandSegs.push(band);
          band = [];
        }
        bandPrev = p[0];
        if (p[1] === null || p[1] === undefined) {
          if (band.length) bandSegs.push(band);
          band = [];
          return;
        }
        var m = p[2] || {};
        band.push([
          x(p[0]),
          y(typeof m.max === 'number' ? m.max : p[1]),
          y(typeof m.min === 'number' ? m.min : p[1]),
        ]);
      });
      if (band.length) bandSegs.push(band);
      bandSegs.forEach(function (bs) {
        if (
          bs.length < 2 ||
          !bs.some(function (q) {
            return q[1] !== q[2];
          })
        )
          return;
        var up = bs.map(function (q) {
          return q[0].toFixed(1) + ',' + q[1].toFixed(1);
        });
        var down = bs
          .slice()
          .reverse()
          .map(function (q) {
            return q[0].toFixed(1) + ',' + q[2].toFixed(1);
          });
        svg(
          'polygon',
          { points: up.concat(down).join(' '), fill: se.color, opacity: 0.3, class: 'range' },
          el,
        );
      });
      segs.forEach(function (sg) {
        if (se._grad && sg.length > 1)
          svg(
            'polygon',
            {
              points:
                sg.join(' ') +
                ' ' +
                sg[sg.length - 1].split(',')[0] +
                ',' +
                y(0).toFixed(1) +
                ' ' +
                sg[0].split(',')[0] +
                ',' +
                y(0).toFixed(1),
              fill: 'url(#' + se._grad + ')',
              class: 'soft',
            },
            el,
          );
        if (se.area && sg.length > 1) {
          svg(
            'polygon',
            {
              points:
                sg.join(' ') +
                ' ' +
                sg[sg.length - 1].split(',')[0] +
                ',' +
                y(0).toFixed(1) +
                ' ' +
                sg[0].split(',')[0] +
                ',' +
                y(0).toFixed(1),
              fill: se.color,
              opacity: 0.08,
            },
            el,
          );
        }
        if (sg.length === 1) {
          var q = sg[0].split(',');
          svg('circle', { cx: q[0], cy: q[1], r: 3, fill: se.color }, el);
        } else
          svg(
            'polyline',
            {
              points: sg.join(' '),
              fill: 'none',
              stroke: se.color,
              'stroke-width': se.width || 2,
              'stroke-linejoin': 'round',
              'stroke-linecap': 'round',
            },
            el,
          );
      });
    });
    // runs above the usual range stand out on the line: a small amber ring on each (only where the points are runs, and not too many)
    if (usual && !self.hidden.usual && !self.hidden['s:' + usual.series]) {
      var useries = (s.series || []).filter(function (se) {
        return se.id === usual.series;
      })[0];
      var outs = [];
      (useries ? useries.points : []).forEach(function (p) {
        if (p[1] === null || p[0] < t0 || p[0] > t1) return;
        var ua = self.usualAt(p[0]);
        if (ua && p[1] > ua.hi) outs.push(p);
      });
      if (outs.length <= 400)
        outs.forEach(function (p) {
          svg(
            'circle',
            {
              cx: x(p[0]).toFixed(1),
              cy: y(Math.min(p[1], top)).toFixed(1),
              r: 4,
              class: 'usual-out',
            },
            el,
          );
        });
    }
    // the run chosen below the chart
    if (
      this.selected !== undefined &&
      this.selected !== null &&
      this.selected >= t0 &&
      this.selected <= t1
    ) {
      var sx = x(this.selected),
        selT = this.selected,
        selFailed = (s.marks || []).some(function (m) {
          return !m.w && m.t === selT;
        }),
        sg = svg('g', { class: 'selected-run' + (selFailed ? ' is-bad' : '') }, el);
      svg(
        'rect',
        {
          x: (sx - 7).toFixed(1),
          y: T,
          width: 14,
          height: H - T - B + LANE,
          class: 'sel-col',
          rx: 3,
        },
        sg,
      );
      svg(
        'line',
        { x1: sx.toFixed(1), x2: sx.toFixed(1), y1: T, y2: H - B + LANE, class: 'sel-line' },
        sg,
      );
      // the run's own point on each line, ringed
      (s.series || []).forEach(function (se) {
        if (self.hidden['s:' + se.id] || (se.stack && !self.unstack)) return;
        var i = nearestIdx(se.points, selT);
        if (i < 0 || se.points[i][0] !== selT || se.points[i][1] === null) return;
        var py = y(se.points[i][1]);
        svg('circle', { cx: sx.toFixed(1), cy: py.toFixed(1), r: 7, class: 'sel-halo' }, sg);
        svg(
          'circle',
          { cx: sx.toFixed(1), cy: py.toFixed(1), r: 3.5, fill: se.color, class: 'sel-dot' },
          sg,
        );
      });
      // a flag above the plot that names it
      var flagText =
          (selFailed ? 'Failed run · ' : 'Selected run · ') +
          fmtFull(selT, true).replace(/^.*?, /, ''),
        fw = flagText.length * 6.1 + 16,
        fx = Math.max(L, Math.min(W - R - fw, sx - fw / 2));
      svg(
        'rect',
        { x: fx.toFixed(1), y: 1, width: fw.toFixed(1), height: 17, rx: 8.5, class: 'sel-flag' },
        sg,
      );
      var ft = svg(
        'text',
        { x: (fx + fw / 2).toFixed(1), y: 13, 'text-anchor': 'middle', class: 'sel-flag-t' },
        sg,
      );
      ft.textContent = flagText;
    }
    // interaction layer
    this.cross = svg(
      'line',
      { class: 'cross', y1: T, y2: H - B, x1: 0, x2: 0, visibility: 'hidden' },
      el,
    );
    this.dots = svg('g', {}, el);
    this.pinLayer = svg('g', { class: 'pins' }, el);
    this.selRect = svg(
      'rect',
      { class: 'selrect', y: T, height: H - T - B, visibility: 'hidden' },
      el,
    );
    this.selLabel = svg(
      'text',
      { class: 'sellabel', y: T + 12, 'text-anchor': 'middle', visibility: 'hidden' },
      el,
    );
    this.cap = svg(
      'rect',
      { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent', class: 'cap' },
      el,
    );
    this.wire();
    this.paintPins();
    if (this.sel && this.sel.settled) this.paintSel();
    else this.sel = null;
    if (this.hover !== null) this.show(this.hover);
    this.reset.hidden = !this.zoom;
    this.hint.hidden = !!this.zoom;
    // an overlay's switch is offered only while something of it is in view: a "Maintenance" entry with no maintenance drawn reads as a series that is missing
    var inView = {
      marks: (s.marks || []).some(function (m) {
        return m.t + (m.w || 0) >= t0 && m.t <= t1;
      }),
      events: (s.events || []).some(function (ev) {
        return ev.t >= t0 && ev.t <= t1;
      }),
      alert: false,
      maint: false,
    };
    (s.bands || []).forEach(function (b) {
      if (b.agent && s.agent && b.agent !== s.agent) return;
      if (b.to >= t0 && b.from <= t1) inView[b.kind] = true;
    });
    for (var k in inView) if (this.lgBtns[k]) this.lgBtns[k].hidden = !inView[k];
    if (this.showTable) this.renderTable();
  };

  // The values of the visible series in the window, newest first: a row per moment, a column per series.
  var TABLE_ROWS = 500;
  Chart.prototype.renderTable = function () {
    var self = this,
      s = this.spec,
      t0 = this.t0,
      t1 = this.t1;
    this.table.hidden = !this.showTable;
    this.table.textContent = '';
    if (!this.showTable) return;
    var cols = (s.series || []).filter(function (se) {
      return !self.hidden['s:' + se.id];
    });
    var rows = {};
    cols.forEach(function (se, ci) {
      se.points.forEach(function (p) {
        if (p[0] < t0 || p[0] > t1) return;
        var r = (rows[p[0]] = rows[p[0]] || { t: p[0], v: [], runs: null, failed: 0 });
        r.v[ci] = p[1];
        if (p[2] && typeof p[2].runs === 'number') r.runs = Math.max(r.runs || 0, p[2].runs);
      });
    });
    (s.marks || []).forEach(function (m) {
      if (m.t < t0 || m.t > t1) return;
      var r = (rows[m.t] = rows[m.t] || { t: m.t, v: [], runs: null, failed: 0 });
      r.failed += m.n || 1;
    });
    var list = Object.keys(rows)
      .map(function (k) {
        return rows[k];
      })
      .sort(function (a, b) {
        return b.t - a.t;
      });
    var secs = !!s.exact || this.t1 - this.t0 <= 90 * 60e3;
    var bucket = !s.exact && s.bin;
    var tbl = h('table', { class: 'tight' });
    var cap = h(
      'caption',
      { class: 'mut' },
      (s.label || 'Chart') +
        ': ' +
        (list.length > TABLE_ROWS
          ? 'the newest ' + TABLE_ROWS + ' of ' + list.length + ' rows in this window'
          : list.length + ' row' + (list.length === 1 ? '' : 's') + ' in this window') +
        (bucket ? ', each the average of a ' + fmtSpan(this.binMs()) + ' period' : ''),
    );
    tbl.appendChild(cap);
    var head = h('tr');
    head.appendChild(h('th', { scope: 'col' }, bucket ? 'Period from' : 'Time'));
    cols.forEach(function (se) {
      head.appendChild(h('th', { scope: 'col', class: 'n' }, se.label));
    });
    if (bucket) head.appendChild(h('th', { scope: 'col', class: 'n' }, 'Runs'));
    if ((s.marks || []).length) head.appendChild(h('th', { scope: 'col', class: 'n' }, 'Failed'));
    tbl.appendChild(head);
    list.slice(0, TABLE_ROWS).forEach(function (r) {
      var tr = h('tr');
      tr.appendChild(h('td', null, fmtFull(r.t, secs)));
      cols.forEach(function (_se, ci) {
        tr.appendChild(h('td', { class: 'n' }, fmtVal(s.unit, r.v[ci])));
      });
      if (bucket) tr.appendChild(h('td', { class: 'n' }, r.runs === null ? '–' : String(r.runs)));
      if ((s.marks || []).length)
        tr.appendChild(h('td', { class: 'n' + (r.failed ? ' bad' : ' mut') }, String(r.failed)));
      tbl.appendChild(tr);
    });
    this.table.appendChild(tbl);
  };

  Chart.prototype.wire = function () {
    var self = this,
      cap = this.cap,
      down = null;
    var px = function (e) {
      var r = self.svgEl.getBoundingClientRect();
      return (e.clientX - r.left) * (self.W / r.width);
    };
    var tOf = function (p) {
      return self.t0 + ((p - self.pl.L) / (self.pl.R - self.pl.L)) * (self.t1 - self.t0);
    };
    cap.addEventListener('pointermove', function (e) {
      var p = Math.min(self.pl.R, Math.max(self.pl.L, px(e)));
      if (down) {
        if (Math.abs(p - down.x) > 5) down.moved = true;
        if (down.moved) {
          self.sel = { a: down.x, b: p, settled: false };
          self.paintSel();
          self.hideTip();
          return;
        }
      }
      if (self.sel && self.sel.settled) return;
      var t = self.snap(tOf(p));
      self.show(t);
      self.echo(t);
    });
    cap.addEventListener('pointerleave', function () {
      if (!down) {
        self.hover = null;
        self.hideTip();
        self.echo(null);
      }
    });
    cap.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (self.sel && self.sel.settled) self.clearSel();
      down = { x: Math.min(self.pl.R, Math.max(self.pl.L, px(e))), moved: false };
      try {
        cap.setPointerCapture(e.pointerId);
      } catch (_) {
        /* not all browsers */
      }
    });
    cap.addEventListener('pointerup', function (e) {
      var d = down;
      down = null;
      try {
        cap.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* ignore */
      }
      if (!d) return;
      if (d.moved && self.sel) {
        self.sel.settled = true;
        if (Math.abs(self.sel.b - self.sel.a) < 8) {
          self.clearSel();
          return;
        }
        self.openMenu();
      } else {
        var t = self.snap(tOf(d.x));
        if (t !== null && e.shiftKey) {
          self.pin(t); // Shift+click pins the run, as P does
          return;
        }
        if (t !== null && self.spec.select) {
          self.root.dispatchEvent(
            new CustomEvent('chart-select', {
              bubbles: true,
              detail: { t: t, uid: self.uidAt(t), href: self.target(t) },
            }),
          );
        } else if (t !== null && !self.spec.noLink) window.location.href = self.target(t);
      }
    });
    cap.addEventListener('dblclick', function () {
      if (self.zoom) {
        self.zoom = null;
        self.clearSel();
        self.draw();
      }
    });
  };

  // a point that stands for one run opens that run; a bucket of runs opens the period's details
  Chart.prototype.uidAt = function (t) {
    var self = this,
      uid = null;
    (this.spec.series || []).forEach(function (se) {
      if (uid || self.hidden['s:' + se.id]) return;
      se.points.forEach(function (p) {
        if (!uid && p[0] === t && p[2] && p[2].uid) uid = p[2].uid;
      });
    });
    if (!uid && !this.hidden.marks)
      (this.spec.marks || []).forEach(function (m) {
        if (!uid && m.t === t && m.uid) uid = m.uid;
      });
    return uid;
  };
  Chart.prototype.target = function (t) {
    var u = this.uidAt(t);
    return u ? '/runs/' + encodeURIComponent(u) : this.href(t, t + this.binMs());
  };

  Chart.prototype.binMs = function () {
    return (this.spec.bin || 60) * 1000;
  };
  Chart.prototype.href = function (a, b) {
    return (
      '/window?from=' +
      encodeURIComponent(new Date(a).toISOString()) +
      '&to=' +
      encodeURIComponent(new Date(b).toISOString()) +
      (this.spec.check ? '&check=' + encodeURIComponent(this.spec.check) : '')
    );
  };

  // the time of the data point closest to t (over all visible series and failure columns)
  Chart.prototype.snap = function (t) {
    var best = null,
      bd = Infinity,
      self = this;
    (this.spec.series || []).forEach(function (se) {
      if (self.hidden['s:' + se.id]) return;
      var i = nearestIdx(se.points, t);
      if (i < 0) return;
      var d = Math.abs(se.points[i][0] - t);
      if (d < bd) {
        bd = d;
        best = se.points[i][0];
      }
    });
    if (!this.hidden.marks)
      (this.spec.marks || []).forEach(function (m) {
        var d = Math.abs(m.t - t);
        if (d < bd) {
          bd = d;
          best = m.t;
        }
      });
    return best;
  };

  // Show moment t on every other chart of the page whose window holds it: the crosshair and the points there, without a tooltip.
  Chart.prototype.echo = function (t) {
    for (var i = 0; i < ALL.length; i++) {
      var c = ALL[i];
      if (c === this || !c.cross || !c.root.isConnected || c.spec.noSync) continue;
      if (t === null || t < c.t0 || t > c.t1 || c.root.offsetParent === null) {
        if (c.echoing) {
          c.echoing = false;
          c.hideTip();
        }
        continue;
      }
      c.echoing = true;
      c.show(t);
      c.hover = null; // an echo is not this chart's own choice: a redraw does not bring it back
      c.tip.hidden = true;
    }
  };

  Chart.prototype.hideTip = function () {
    this.tip.hidden = true;
    this.cross.setAttribute('visibility', 'hidden');
    this.dots.textContent = '';
  };

  Chart.prototype.show = function (t) {
    if (t === null || t === undefined) return this.hideTip();
    this.hover = t;
    var self = this,
      s = this.spec,
      unit = s.unit;
    var px = this.x(t);
    this.cross.setAttribute('x1', px.toFixed(1));
    this.cross.setAttribute('x2', px.toFixed(1));
    this.cross.setAttribute('visibility', 'visible');
    this.dots.textContent = '';
    var tip = this.tip;
    tip.textContent = '';
    var bin = this.binMs();
    // a bucket of two and a half minutes starts at odd seconds: the range says so
    var secs = !!s.exact || bin % 60e3 !== 0 || this.t1 - this.t0 <= 90 * 60e3;
    var head = h(
      'div',
      { class: 'tt-head' },
      s.bin && !s.exact
        ? fmtFull(t, secs) +
            ' – ' +
            (function () {
              var e = new Date(t + bin);
              return (
                pad(e.getHours()) +
                ':' +
                pad(e.getMinutes()) +
                (secs ? ':' + pad(e.getSeconds()) : '')
              );
            })()
        : fmtFull(t, secs),
    );
    tip.appendChild(head);
    if (s.exact && this.uidAt(t)) {
      var failedHere = (s.marks || []).some(function (m) {
        return !m.w && m.t === t;
      });
      head.appendChild(
        h(
          'span',
          { class: 'tt-st ' + (failedHere ? 'bad' : 'ok') },
          failedHere ? 'Failed' : 'Passed',
        ),
      );
    }
    var tol = Math.max(bin, 1) * 1.5,
      runsLine = '';
    // agents side by side, the worst first: the place that failed, then the slowest, so what needs a look is at the top
    var ordered = (s.series || []).slice();
    if (
      ordered.length > 1 &&
      ordered.every(function (se) {
        return se.agent && se.id === se.agent;
      })
    ) {
      var worst = function (se) {
        var i = nearestIdx(se.points, t);
        var p = i < 0 ? null : se.points[i];
        if (!p || Math.abs(p[0] - t) > tol) return -2;
        return p[1] === null ? Infinity : p[1];
      };
      ordered.sort(function (a, b) {
        return worst(b) - worst(a);
      });
    }
    ordered.forEach(function (se) {
      if (self.hidden['s:' + se.id]) return;
      var i = nearestIdx(se.points, t);
      if (i < 0) return;
      var p = se.points[i];
      if (Math.abs(p[0] - t) > tol && s.bin) return;
      if (Math.abs(p[0] - t) > 1 && !s.bin && Math.abs(p[0] - t) > (self.t1 - self.t0) / 40) return;
      var row = h('div', { class: 'tt-row' });
      var dot = h('i');
      dot.style.background = se.color;
      row.appendChild(dot);
      var layer = se.stack && !self.unstack && self.layerAt[se.id] && self.layerAt[se.id][p[0]];
      if (layer) dot.className = 'sq';
      row.appendChild(h('span', { class: 'tt-l' }, se.label));
      var sum = layer ? self.layerSum[p[0]] : 0;
      row.appendChild(
        h(
          'b',
          { class: p[1] === null && p[2] && p[2].failed ? 'tt-failed' : '' },
          (p[1] === null && p[2] && p[2].failed ? 'Failed' : fmtVal(unit, p[1])) +
            (layer && sum > 0 ? ' · ' + Math.round((p[1] / sum) * 100) + '%' : ''),
        ),
      );
      tip.appendChild(row);
      var ua =
        !self.hidden.usual && self.spec.usual && self.spec.usual.series === se.id
          ? self.usualAt(p[0])
          : null;
      if (ua && p[1] !== null) {
        var over = p[1] > ua.hi,
          under = p[1] < ua.lo;
        tip.appendChild(
          h(
            'div',
            { class: 'tt-sub' + (over ? ' tt-over' : '') },
            over
              ? Math.round((p[1] / ua.hi - 1) * 100) +
                  '% above the usual ' +
                  fmtVal(unit, ua.lo) +
                  ' to ' +
                  fmtVal(unit, ua.hi) +
                  (ua.alert && p[1] > ua.alert ? ' · past the alert limit' : '')
              : under
                ? 'faster than the usual ' + fmtVal(unit, ua.lo) + ' to ' + fmtVal(unit, ua.hi)
                : 'within the usual ' + fmtVal(unit, ua.lo) + ' to ' + fmtVal(unit, ua.hi),
          ),
        );
      }
      if (p[2] && typeof p[2].min === 'number' && typeof p[2].max === 'number')
        tip.appendChild(
          h(
            'div',
            { class: 'tt-sub' },
            'average of ' +
              p[2].runs +
              ' runs: ' +
              fmtVal(unit, p[2].min) +
              ' to ' +
              fmtVal(unit, p[2].max),
          ),
        );
      if (p[1] !== null && !layer)
        svg(
          'circle',
          {
            cx: self.x(p[0]).toFixed(1),
            cy: self.y(p[1]).toFixed(1),
            r: 4.5,
            fill: se.color,
            stroke: 'var(--panel)',
            'stroke-width': 2,
          },
          self.dots,
        );
      if (p[2] && p[2].runs !== undefined && !runsLine && typeof p[2].min !== 'number')
        runsLine =
          p[2].runs +
          ' run' +
          (p[2].runs === 1 ? '' : 's') +
          (p[2].failed ? ', ' + p[2].failed + ' failed' : '');
    });
    if (runsLine) tip.appendChild(h('div', { class: 'tt-sub' }, runsLine));
    (s.marks || []).forEach(function (m) {
      if (self.hidden.marks || t < m.t - 1 || t >= m.t + (m.w || 1)) return;
      tip.appendChild(
        h(
          'div',
          { class: 'tt-flag bad' },
          (m.a ? m.a + ': ' : '') +
            m.n +
            (m.of ? ' of ' + m.of : '') +
            ' run' +
            (m.n === 1 ? '' : 's') +
            ' failed',
        ),
      );
    });
    var evTol = Math.max(bin, (this.t1 - this.t0) / 70);
    if (!this.hidden.events)
      (s.events || []).forEach(function (ev) {
        if (Math.abs(ev.t - t) <= evTol)
          tip.appendChild(h('div', { class: 'tt-flag info' }, 'Settings changed: ' + ev.label));
      });
    (s.bands || []).forEach(function (b) {
      if (self.hidden[b.kind] || t < b.from || t > b.to) return;
      if (b.agent && s.agent && b.agent !== s.agent) return;
      tip.appendChild(
        h(
          'div',
          { class: 'tt-flag ' + (b.kind === 'alert' ? 'bad' : 'info') },
          (b.kind === 'alert'
            ? 'Alert firing' + (b.agent ? ' for ' + b.agent : '') + ': '
            : 'Maintenance: ') + b.label,
        ),
      );
    });
    tip.appendChild(
      h(
        'div',
        { class: 'tt-sub' },
        this.uidAt(t)
          ? this.spec.select
            ? this.spec.exact
              ? 'Click to see this run'
              : this.spec.unit === 'pct' || this.spec.unit === 'count'
                ? 'Click to see the run with the highest value in this period'
                : 'Click to see the slowest run in this period'
            : 'Click to open this run’s page'
          : 'Click to see the runs and alerts in this period',
      ),
    );
    tip.hidden = false;
    // place beside the pointer, flipping at the right edge
    var sw = this.stage.clientWidth,
      tw = tip.offsetWidth,
      scale = sw / this.W;
    var left = px * scale + 14;
    if (left + tw > sw - 4) left = px * scale - tw - 14;
    if (left < 4) left = 4;
    tip.style.left = left + 'px';
    tip.style.top = '8px';
  };

  Chart.prototype.paintSel = function () {
    var a = Math.min(this.sel.a, this.sel.b),
      b = Math.max(this.sel.a, this.sel.b);
    this.selRect.setAttribute('x', a);
    this.selRect.setAttribute('width', b - a);
    this.selRect.setAttribute('visibility', 'visible');
    var span = ((b - a) / (this.pl.R - this.pl.L)) * (this.t1 - this.t0);
    this.selLabel.setAttribute('x', (a + b) / 2);
    this.selLabel.textContent = fmtSpan(span);
    this.selLabel.setAttribute('visibility', b - a > 44 ? 'visible' : 'hidden');
  };
  Chart.prototype.selRange = function () {
    var a = Math.min(this.sel.a, this.sel.b),
      b = Math.max(this.sel.a, this.sel.b),
      k = (this.t1 - this.t0) / (this.pl.R - this.pl.L);
    return [Math.round(this.t0 + (a - this.pl.L) * k), Math.round(this.t0 + (b - this.pl.L) * k)];
  };
  Chart.prototype.openMenu = function () {
    var self = this,
      r = this.selRange(),
      m = this.menu;
    m.textContent = '';
    m.appendChild(
      h(
        'div',
        { class: 'tt-head' },
        fmtFull(r[0]) + ' – ' + fmtFull(r[1]) + ' (' + fmtSpan(r[1] - r[0]) + ')',
      ),
    );
    var zoom = h('button', { type: 'button', class: 'btn sm pri' }, 'Zoom in');
    zoom.addEventListener('click', function () {
      self.zoom = [r[0], r[1]];
      self.sel = null;
      self.menu.hidden = true;
      self.hover = null;
      self.draw();
    });
    var det = h('a', { class: 'btn sm', href: this.href(r[0], r[1]) }, 'Runs and alerts');
    var no = h('button', { type: 'button', class: 'btn sm' }, 'Cancel');
    no.addEventListener('click', function () {
      self.clearSel();
    });
    var row = h('div', { class: 'tt-actions' });
    row.appendChild(zoom);
    if (!this.spec.noLink) row.appendChild(det);
    row.appendChild(no);
    m.appendChild(row);
    m.hidden = false;
    var sw = this.stage.clientWidth,
      scale = sw / this.W,
      mid = ((Math.min(this.sel.a, this.sel.b) + Math.max(this.sel.a, this.sel.b)) / 2) * scale;
    var left = mid - m.offsetWidth / 2;
    left = Math.max(4, Math.min(sw - m.offsetWidth - 4, left));
    m.style.left = left + 'px';
    m.style.top = this.pl.T + 22 + 'px';
    zoom.focus({ preventScroll: true });
  };
  Chart.prototype.clearSel = function () {
    this.sel = null;
    this.menu.hidden = true;
    if (this.selRect) {
      this.selRect.setAttribute('visibility', 'hidden');
      this.selLabel.setAttribute('visibility', 'hidden');
    }
  };

  Chart.prototype.key = function (e) {
    var s = this.spec,
      ts = [];
    var self = this;
    (s.series || []).forEach(function (se) {
      if (!self.hidden['s:' + se.id])
        se.points.forEach(function (p) {
          if (p[0] >= self.t0 && p[0] <= self.t1) ts.push(p[0]);
        });
    });
    ts = ts
      .filter(function (v, i, a) {
        return a.indexOf(v) === i;
      })
      .sort(function (a, b) {
        return a - b;
      });
    if (!ts.length) return;
    var i = this.hover === null ? -1 : ts.indexOf(this.hover);
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'f' || e.key === 'F') {
      this.nextFailure(e.shiftKey ? -1 : 1);
      e.preventDefault();
      return;
    } else if (e.key === 'p' || e.key === 'P') {
      if (this.hover !== null) this.pin(this.hover);
      else this.say('Move to a run first (arrow keys), then press P to pin it.');
      e.preventDefault();
      return;
    } else if (e.key === '?') {
      this.toggleKeys();
      e.preventDefault();
      return;
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      var step = e.key === 'PageDown' ? 10 : -10;
      this.show(ts[Math.max(0, Math.min(ts.length - 1, (i < 0 ? 0 : i) + step))]);
      this.echo(this.hover);
      e.preventDefault();
      return;
    }
    if (e.key === 'ArrowRight') {
      this.show(ts[Math.min(ts.length - 1, i + 1)]);
      this.echo(this.hover);
      e.preventDefault();
    } else if (e.key === 'ArrowLeft') {
      this.show(ts[Math.max(0, i < 0 ? ts.length - 1 : i - 1)]);
      this.echo(this.hover);
      e.preventDefault();
    } else if (e.key === 'Home') {
      this.show(ts[0]);
      e.preventDefault();
    } else if (e.key === 'End') {
      this.show(ts[ts.length - 1]);
      e.preventDefault();
    } else if (e.key === 't' || e.key === 'T') {
      // the table of the same values, from the keyboard
      this.showTable = !this.showTable;
      this.buildLegend();
      this.renderTable();
      e.preventDefault();
      return;
    } else if (e.key === 'Enter' && this.hover !== null && this.spec.select) {
      this.root.dispatchEvent(
        new CustomEvent('chart-select', {
          bubbles: true,
          detail: { t: this.hover, uid: this.uidAt(this.hover) },
        }),
      );
    } else if (e.key === 'Enter' && this.hover !== null && !this.spec.noLink) {
      window.location.href = this.target(this.hover);
    } else if (e.key === 'Escape') {
      // one press closes what is open, from the most recent thing outward: help, the tooltip and selection, then the pins
      if (!this.keyhelp.hidden) {
        this.toggleKeys();
        return;
      }
      if (
        this.hover === null &&
        !this.zoom &&
        !(this.sel && this.sel.settled) &&
        this.pins.length
      ) {
        this.pins = [];
        this.paintPins();
        return;
      }
      this.clearSel();
      this.hover = null;
      this.hideTip();
      if (this.zoom) {
        this.zoom = null;
        this.draw();
      }
    }
  };

  // F: the next failed run after the one shown (Shift+F the one before), in the part of the chart in view.
  Chart.prototype.nextFailure = function (dir) {
    var self = this,
      from = this.hover === null ? (dir > 0 ? -Infinity : Infinity) : this.hover;
    var bad = this.laneRuns()
      .filter(function (r) {
        return r.failed && r.t + (r.w || 0) >= self.t0 && r.t <= self.t1;
      })
      .map(function (r) {
        return r.t;
      })
      .sort(function (a, b) {
        return a - b;
      });
    if (!bad.length) return this.say('No failed runs in view.');
    var next = null;
    for (var i = 0; i < bad.length; i++) {
      var k = dir > 0 ? i : bad.length - 1 - i;
      if (dir > 0 ? bad[k] > from : bad[k] < from) {
        next = bad[k];
        break;
      }
    }
    var wrapped = next === null;
    if (wrapped) next = dir > 0 ? bad[0] : bad[bad.length - 1];
    var t = this.snap(next);
    this.show(t === null ? next : t);
    this.echo(this.hover);
    var n = bad.indexOf(next) + 1;
    this.say(
      'Failed run ' +
        n +
        ' of ' +
        bad.length +
        (wrapped ? ' (back to the ' + (dir > 0 ? 'first' : 'last') + ')' : '') +
        '.',
    );
  };

  // P or Shift+click: pin the run at t; a second pin offers to compare the two. Pinning a pinned run unpins it, and a third
  // replaces the second. Only a point that is one run can be pinned: a period of runs has no single run to compare.
  Chart.prototype.pin = function (t) {
    var uid = this.uidAt(t);
    if (!uid)
      return this.say(
        'This point is a period of several runs. Zoom in until each point is one run to pin it.',
      );
    var at = -1;
    this.pins.forEach(function (p, i) {
      if (p.uid === uid) at = i;
    });
    if (at >= 0) this.pins.splice(at, 1);
    else if (this.pins.length < 2) this.pins.push({ t: t, uid: uid });
    else this.pins[1] = { t: t, uid: uid };
    this.paintPins();
  };

  Chart.prototype.paintPins = function () {
    var self = this,
      L = this.pl.L,
      R = this.pl.R;
    if (this.pinLayer) {
      this.pinLayer.textContent = '';
      this.pins.forEach(function (p, i) {
        var x = self.x(p.t);
        if (x < L - 0.5 || x > R + 0.5) return;
        svg(
          'line',
          { class: 'pin-line', x1: x.toFixed(1), x2: x.toFixed(1), y1: self.pl.T, y2: self.pl.B },
          self.pinLayer,
        );
        svg(
          'circle',
          { class: 'pin-dot', cx: x.toFixed(1), cy: self.pl.B - 10, r: 8 },
          self.pinLayer,
        );
        svg(
          'text',
          { class: 'pin-tag', x: x.toFixed(1), y: self.pl.B - 6.5, 'text-anchor': 'middle' },
          self.pinLayer,
        ).textContent = i ? 'B' : 'A';
      });
    }
    var bar = this.pinbar;
    bar.textContent = '';
    bar.classList.remove('note');
    if (!this.pins.length) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    var when = function (p) {
      return new Date(p.t).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    };
    this.pins.forEach(function (p, i) {
      var chip = h('span', { class: 'pin-chip' });
      chip.appendChild(h('b', {}, i ? 'B' : 'A'));
      chip.appendChild(document.createTextNode(' ' + when(p)));
      bar.appendChild(chip);
    });
    if (this.pins.length === 2) {
      // the later run compared with the earlier one: what changed since
      var sorted = this.pins.slice().sort(function (a, b) {
        return a.t - b.t;
      });
      bar.appendChild(
        h(
          'a',
          {
            class: 'btn sm pri',
            href:
              '/runs/' +
              encodeURIComponent(sorted[1].uid) +
              '/compare?with=' +
              encodeURIComponent(sorted[0].uid),
          },
          'Compare these two runs',
        ),
      );
    } else
      bar.appendChild(
        h('span', { class: 'mut' }, 'Pin a second run (P or Shift+click) to compare them.'),
      );
    var clear = h('button', { type: 'button', class: 'btn sm' }, 'Clear');
    clear.addEventListener('click', function () {
      self.pins = [];
      self.paintPins();
      self.root.focus();
    });
    bar.appendChild(clear);
  };

  // A short spoken and shown note (no failed runs in view, cannot pin a period); the pins come back after it.
  Chart.prototype.say = function (text) {
    var self = this,
      bar = this.pinbar;
    clearTimeout(this.sayTimer);
    bar.hidden = false;
    bar.classList.add('note');
    bar.textContent = text;
    this.sayTimer = setTimeout(function () {
      self.paintPins();
    }, 2600);
  };

  Chart.prototype.toggleKeys = function () {
    var k = this.keyhelp;
    if (!k.hidden) {
      k.hidden = true;
      return;
    }
    k.textContent = '';
    var rows = [
      ['← →', 'Previous or next point'],
      ['Page Up / Page Down', 'Ten points back or forward'],
      ['Home / End', 'First or last point in view'],
      ['F / Shift+F', 'Next or previous failed run'],
      ['Enter', this.spec.select ? 'Show that run' : 'Open the details'],
      ['P or Shift+click', 'Pin a run; pin two to compare them'],
      ['T', 'Table of the values'],
      ['Esc', 'Close the tooltip, the zoom, then the pins'],
    ];
    var dl = h('dl', {});
    rows.forEach(function (r) {
      var dt = h('dt', {});
      dt.appendChild(h('kbd', {}, r[0]));
      dl.appendChild(dt);
      dl.appendChild(h('dd', {}, r[1]));
    });
    k.appendChild(h('b', {}, 'Keys on this chart'));
    k.appendChild(dl);
    k.hidden = false;
  };

  function init() {
    var list = document.querySelectorAll('.ichart[data-spec]');
    for (var i = 0; i < list.length; i++) {
      if (list[i].classList.contains('ichart-ready')) continue;
      var keep = list[i].innerHTML;
      try {
        list[i].__chart = new Chart(list[i]);
      } catch (e) {
        list[i].innerHTML = keep;
        list[i].classList.remove('ichart-ready');
        list[i].removeAttribute('tabindex'); // fall back to the static chart
        if (window.console) console.error('chart failed, keeping the static version', e);
      }
    }
  }
  // The page was brought up to date (pulse.js): a chart takes what the server says now. One with a range strip asks for the runs of its period
  // itself (rangenav.js) and takes only what stands around them: the alerts and the maintenance, the changes, the limits.
  function refresh() {
    document.querySelectorAll('.ichart[data-spec]').forEach(function (e) {
      var c = e.__chart,
        says = e.getAttribute('data-spec');
      if (!c || c.says === says) return;
      c.says = says;
      var now = JSON.parse(says);
      ['bands', 'events', 'limits'].forEach(function (k) {
        c.spec[k] = now[k];
      });
      if (document.querySelector('.rangenav[data-chart="' + e.parentNode.id + '"]')) c.draw();
      else c.setData(now, null, true);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  document.addEventListener('pulse:updated', refresh);
  window.VantageProbeCharts = { init: init };
})();
