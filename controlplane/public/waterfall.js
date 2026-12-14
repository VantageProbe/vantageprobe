/* Request waterfall. The server renders a plain table inside <div class="iwf" data-spec="...">; this script
 * replaces it with a waterfall that stays inside its card (own scroll area, sticky header and time ruler) and has
 *   - search, type/provider filters, errors-only and slowest-only, and sorting,
 *   - a time guide that follows the pointer, and a tooltip with the phase timings of the row under it,
 *   - drag across the timeline to zoom into a period (Reset zoom to come back),
 *   - click a row (or press Enter) for a side panel with the full URL and every timing.
 *
 * spec: { span: ms, rows: [{ m: method, u: url, s: status|null, b: bytes, t: total ms, o: start ms,
 *                            ph: [dns, connect, tls, wait, download] (ms), bl: ms waited before the first of them, d: domain, p: provider, y: type }] }
 */
(function () {
  'use strict';
  var PH = [
    ['blk', 'Blocked (queued)', 'blk'],
    ['dns', 'DNS lookup', 'dns'],
    ['con', 'Connect', 'con'],
    ['ssl', 'TLS handshake', 'ssl'],
    ['wai', 'Wait for server', 'wai'],
    ['rec', 'Download', 'rec'],
  ];

  /* Copy to the clipboard and report it on the button; shell.js falls back to a hidden field where there is no clipboard API (plain http). */
  function copyWith(btn, text, idle) {
    var copy = window.VantageProbeCopy;
    var done = function (label) {
      btn.textContent = label;
      setTimeout(function () {
        btn.textContent = idle;
      }, 1500);
    };
    if (!copy) return done('Could not copy');
    copy(text).then(
      function () {
        done('Copied');
      },
      function () {
        done('Could not copy');
      },
    );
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
  function fmtMs(v) {
    if (v === null || v === undefined || isNaN(v)) return '–';
    if (v < 1) return '<1 ms';
    if (v < 1000) return Math.round(v) + ' ms';
    return (v / 1000).toFixed(v < 10000 ? 2 : 1) + ' s';
  }
  // A ruler label: 0 is "0", and every label on a ruler has the decimals its step needs and no more (0, 5 s, 10 s).
  function fmtTick(v, step) {
    if (Math.abs(v) < 1e-9) return '0';
    if (step >= 1000) {
      var dec = step % 1000 === 0 ? 0 : step % 100 === 0 ? 1 : 2;
      return (v / 1000).toFixed(dec) + ' s';
    }
    return (step < 1 ? v.toFixed(1) : Math.round(v)) + ' ms';
  }
  function fmtBytes(b) {
    if (b === null || b === undefined) return '–';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1048576).toFixed(2) + ' MB';
  }
  function niceStep(span, target) {
    var raw = span / target,
      p = Math.pow(10, Math.floor(Math.log10(raw))),
      f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }
  function parts(u) {
    try {
      var x = new URL(u);
      return { host: x.hostname, path: x.pathname + x.search || '/' };
    } catch (_) {
      return { host: '', path: u };
    }
  }
  function statusClass(s) {
    return s === null || s === undefined || s === 0
      ? 'bad'
      : s >= 400
        ? 'bad'
        : s >= 300
          ? 'mid'
          : 'ok';
  }
  var PAGE = 200; // rows listed at a time
  var isErr = function (r) {
    return !(r.s >= 200 && r.s < 400);
  };

  function Waterfall(root) {
    var self = this;
    this.root = root;
    root.__wf = this;
    this.spec = JSON.parse(root.getAttribute('data-spec'));
    this.rows = this.spec.rows || [];
    this.rows.forEach(function (r, i) {
      if (!r.pn) {
        r.pn = true; // the waited time leads the phases, so the colours and names line up with PH
        r.ph = [r.bl || 0].concat(r.ph || []);
      }
      r.i = i;
      r.e = (r.o || 0) + (r.t || 0);
    });
    this.f = { q: '', type: '', prov: '', step: '', errs: false, slow: false, sort: 'start' };
    this.zoom = null;
    var sorted = this.rows
      .map(function (r) {
        return r.t || 0;
      })
      .sort(function (a, b) {
        return a - b;
      });
    this.p90 = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 0;
    this.full = Math.max(
      1,
      this.spec.span || 1,
      Math.max.apply(
        null,
        this.rows.map(function (r) {
          return r.e;
        }),
      ),
    );
    root.textContent = '';
    root.classList.add('iwf-ready');
    this.build();
    this.render();
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (self.panel && !self.panel.hidden) self.closePanel();
        else if (self.zoom) self.setZoom(null);
      }
    });
    // a click outside the details closes them; a click on a row shows that request instead, and the click ending a drag does neither
    document.addEventListener('click', function outside(e) {
      if (!document.body.contains(root)) {
        document.removeEventListener('click', outside); // the page swapped this waterfall out
        return;
      }
      if (!self.panel || self.panel.hidden || self.dragged) return;
      var t = e.target;
      if (!t || !t.isConnected) return;
      if (
        self.panel.contains(t) ||
        (t.closest && (t.closest('.iwf-data') || t.closest('.iwf-tip')))
      )
        return;
      self.closePanel(true);
    });
  }

  Waterfall.prototype.build = function () {
    var self = this,
      f = this.f;
    var bar = h('div', { class: 'iwf-bar' });
    var q = h('input', {
      type: 'search',
      placeholder: 'Filter by URL, domain, status or type',
      'aria-label': 'Filter requests',
      class: 'iwf-q',
    });
    q.addEventListener('input', function () {
      f.q = q.value.trim().toLowerCase();
      self.render();
    });
    var uniq = function (k) {
      var s = {};
      self.rows.forEach(function (r) {
        if (r[k]) s[r[k]] = (s[r[k]] || 0) + 1;
      });
      return Object.keys(s).sort(function (a, b) {
        return s[b] - s[a];
      });
    };
    var select = function (label, key, values, all) {
      var s = h('select', { 'aria-label': label });
      s.appendChild(h('option', { value: '' }, all));
      values.forEach(function (v) {
        s.appendChild(h('option', { value: v }, v));
      });
      s.addEventListener('change', function () {
        f[key] = s.value;
        self.render();
      });
      return s;
    };
    this.typeSel = select('Resource type', 'type', uniq('y'), 'All types');
    this.provSel = select('Provider', 'prov', uniq('p'), 'All providers');
    var chk = function (label, key) {
      var l = h('label', { class: 'iwf-chk' }),
        c = h('input', { type: 'checkbox' });
      c.addEventListener('change', function () {
        f[key] = c.checked;
        self.render();
      });
      l.appendChild(c);
      l.appendChild(document.createTextNode(' ' + label));
      l.input = c;
      return l;
    };
    this.errChk = chk('Errors only', 'errs');
    this.slowChk = chk('Slowest 10%', 'slow');
    var sort = h('select', { 'aria-label': 'Sort' });
    [
      ['start', 'Sort: start time'],
      ['time', 'Sort: slowest first'],
      ['size', 'Sort: largest first'],
    ].forEach(function (o) {
      sort.appendChild(h('option', { value: o[0] }, o[1]));
    });
    sort.addEventListener('change', function () {
      f.sort = sort.value;
      self.render();
    });
    this.count = h('span', { class: 'iwf-count mut', role: 'status' });
    this.clear = h('button', { type: 'button', class: 'btn sm' }, 'Clear filters');
    this.clear.hidden = true;
    this.clear.addEventListener('click', function () {
      f.q = '';
      f.type = '';
      f.prov = '';
      f.step = '';
      if (self.onFilter) self.onFilter();
      f.errs = false;
      f.slow = false;
      q.value = '';
      self.typeSel.value = '';
      self.provSel.value = '';
      self.errChk.input.checked = false;
      self.slowChk.input.checked = false;
      self.render();
    });
    this.reset = h('button', { type: 'button', class: 'btn sm pri' }, 'Reset zoom');
    this.reset.hidden = true;
    this.reset.addEventListener('click', function () {
      self.setZoom(null);
    });
    [
      q,
      this.typeSel,
      this.provSel,
      this.errChk,
      this.slowChk,
      sort,
      this.clear,
      this.reset,
      this.count,
    ].forEach(function (e) {
      bar.appendChild(e);
    });
    this.root.appendChild(bar);
    var lg = h('div', { class: 'iwf-legend mut' });
    lg.appendChild(document.createTextNode('Phases'));
    PH.forEach(function (p) {
      var s = h('span');
      s.appendChild(h('i', { class: p[2] }));
      s.appendChild(document.createTextNode(p[1]));
      lg.appendChild(s);
    });
    lg.appendChild(
      h(
        'span',
        { class: 'iwf-hint' },
        'Drag across the timeline to zoom · click a row for details',
      ),
    );
    this.root.appendChild(lg);

    this.scroll = h('div', { class: 'iwf-scroll', tabindex: '-1' });
    var inner = h('div', { class: 'iwf-inner' });
    this.head = h('div', { class: 'iwf-row iwf-head' });
    ['Request', 'Status', 'Size', 'Time'].forEach(function (t, i) {
      self.head.appendChild(h('div', { class: 'iwf-c' + (i ? ' n' : '') }, t));
    });
    this.ruler = h('div', { class: 'iwf-c iwf-ruler' });
    this.head.appendChild(this.ruler);
    this.inner = inner;
    inner.appendChild(this.head);
    this.body = h('div', { class: 'iwf-body' });
    this.layer = h('div', { class: 'iwf-layer', 'aria-hidden': 'true' });
    this.guide = h('div', { class: 'iwf-guide' });
    this.guide.hidden = true;
    this.guideLbl = h('div', { class: 'iwf-guide-lbl' });
    this.guideLbl.hidden = true;
    this.selBox = h('div', { class: 'iwf-sel' });
    this.selBox.hidden = true;
    this.layer.appendChild(this.guide);
    this.layer.appendChild(this.selBox);
    this.rowsEl = h('div', { class: 'iwf-rows' });
    this.body.appendChild(this.layer);
    this.body.appendChild(this.rowsEl);
    inner.appendChild(this.body);
    this.scroll.appendChild(inner);
    this.root.appendChild(this.scroll);
    this.ruler.appendChild(this.guideLbl);

    this.tip = h('div', { class: 'iwf-tip' });
    this.tip.hidden = true;
    this.root.appendChild(this.tip);
    this.panel = h('aside', { class: 'iwf-panel', 'aria-label': 'Request details' });
    this.panel.hidden = true;
    document.body.appendChild(this.panel);
    this.wire();
  };

  // The shared time window (the lanes above and the overview strip drive it too) and swapping in another run.
  Waterfall.prototype.setZoom = function (z) {
    this.zoom = z && z[1] > z[0] ? [Math.max(0, z[0]), Math.min(this.full, z[1])] : null;
    this.render();
    if (this.onZoom) this.onZoom(this.zoom);
  };
  Waterfall.prototype.setStep = function (name) {
    this.f.step = name || '';
    this.render();
    if (this.onFilter) this.onFilter();
  };
  Waterfall.prototype.setData = function (spec) {
    var self = this;
    this.spec = spec;
    this.rows = spec.rows || [];
    this.total = spec.total || this.rows.length;
    this.rows.forEach(function (r, i) {
      if (!r.pn) {
        r.pn = true; // the waited time leads the phases, so the colours and names line up with PH
        r.ph = [r.bl || 0].concat(r.ph || []);
      }
      r.i = i;
      r.e = (r.o || 0) + (r.t || 0);
    });
    var sorted = this.rows
      .map(function (r) {
        return r.t || 0;
      })
      .sort(function (a, b) {
        return a - b;
      });
    this.p90 = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 0;
    this.full = Math.max(
      1,
      spec.span || 1,
      this.rows.length
        ? Math.max.apply(
            null,
            this.rows.map(function (r) {
              return r.e;
            }),
          )
        : 1,
    );
    this.zoom = null;
    this.f.step = '';
    this.f.type = '';
    this.f.prov = '';
    var fill = function (sel, key, all) {
      var counts = {};
      self.rows.forEach(function (r) {
        if (r[key]) counts[r[key]] = (counts[r[key]] || 0) + 1;
      });
      sel.textContent = '';
      sel.appendChild(h('option', { value: '' }, all));
      Object.keys(counts)
        .sort(function (a, b) {
          return counts[b] - counts[a];
        })
        .forEach(function (v) {
          sel.appendChild(h('option', { value: v }, v));
        });
      sel.value = '';
    };
    fill(this.typeSel, 'y', 'All types');
    fill(this.provSel, 'p', 'All providers');
    if (this.panel) this.closePanel();
    this.render();
    if (this.onZoom) this.onZoom(null);
    if (this.onFilter) this.onFilter();
  };

  Waterfall.prototype.domain = function () {
    return this.zoom || [0, this.full];
  };

  Waterfall.prototype.visible = function () {
    var f = this.f,
      self = this,
      d = this.domain();
    var out = this.rows.filter(function (r) {
      if (f.step && r.st !== f.step) return false;
      if (f.type && r.y !== f.type) return false;
      if (f.prov && r.p !== f.prov) return false;
      if (f.errs && !isErr(r)) return false;
      if (f.slow && (r.t || 0) < self.p90) return false;
      if (self.zoom && (r.e < d[0] || (r.o || 0) > d[1])) return false;
      if (f.q) {
        var hay = (
          r.m +
          ' ' +
          r.u +
          ' ' +
          (r.s === null ? 'failed' : r.s) +
          ' ' +
          (r.d || '') +
          ' ' +
          (r.p || '') +
          ' ' +
          (r.y || '')
        ).toLowerCase();
        if (hay.indexOf(f.q) < 0) return false;
      }
      return true;
    });
    if (f.sort === 'time')
      out.sort(function (a, b) {
        return (b.t || 0) - (a.t || 0);
      });
    else if (f.sort === 'size')
      out.sort(function (a, b) {
        return (b.b || 0) - (a.b || 0);
      });
    else
      out.sort(function (a, b) {
        return (a.o || 0) - (b.o || 0);
      });
    return out;
  };

  Waterfall.prototype.render = function () {
    var self = this,
      d = this.domain(),
      span = d[1] - d[0],
      f = this.f;
    var vis = this.visible();
    // ruler and vertical grid
    var step = niceStep(
      span,
      Math.max(2, Math.min(8, Math.floor((this.ruler.clientWidth || 600) / 95))),
    ); // fewer labels when the timeline is narrow
    this.ruler.querySelectorAll('.iwf-tick').forEach(function (e) {
      e.remove();
    });
    this.layer.querySelectorAll('.iwf-vl').forEach(function (e) {
      e.remove();
    });
    for (var t = Math.ceil(d[0] / step) * step; t <= d[1] + 1e-6; t += step) {
      var pc = (((t - d[0]) / span) * 100).toFixed(3) + '%';
      var tk = h('span', { class: 'iwf-tick' }, fmtTick(t, step));
      tk.style.left = pc;
      this.ruler.appendChild(tk);
      var vl = h('i', { class: 'iwf-vl' });
      vl.style.left = pc;
      this.layer.appendChild(vl);
    }
    this.layer.querySelectorAll('.iwf-mk').forEach(function (e) {
      e.remove();
    });
    (this.spec.markers || []).forEach(function (m) {
      if (m.t < d[0] || m.t > d[1]) return;
      var mk = h('i', { class: 'iwf-mk', title: m.label });
      mk.style.left = (((m.t - d[0]) / span) * 100).toFixed(3) + '%';
      self.layer.appendChild(mk);
    });
    this.rowsEl.textContent = '';
    // a page that made thousands of requests lists them in pages: what is drawn is the first rows, and more are one click away. The limit
    // starts again whenever the filters, the zoom or the run change.
    var sig = JSON.stringify([f, this.zoom, this.rows.length, this.total]);
    if (sig !== this.sig) {
      this.sig = sig;
      this.limit = PAGE;
    }
    var shown = vis.slice(0, this.limit);
    var frag = document.createDocumentFragment();
    shown.forEach(function (r) {
      frag.appendChild(self.row(r, d, span));
    });
    this.rowsEl.appendChild(frag);
    if (vis.length > shown.length) {
      var left = vis.length - shown.length,
        more = h('div', { class: 'iwf-more' });
      var next = h(
        'button',
        { type: 'button', class: 'sm' },
        'Show ' + Math.min(PAGE, left).toLocaleString('en-US') + ' more',
      );
      next.addEventListener('click', function () {
        self.limit += PAGE;
        self.render();
      });
      more.appendChild(next);
      if (left > PAGE) {
        var all = h(
          'button',
          { type: 'button', class: 'sm' },
          'Show all ' + vis.length.toLocaleString('en-US'),
        );
        all.addEventListener('click', function () {
          self.limit = vis.length;
          self.render();
        });
        more.appendChild(all);
      }
      more.appendChild(
        h('span', { class: 'mut' }, left.toLocaleString('en-US') + ' more not shown yet'),
      );
      this.rowsEl.appendChild(more);
    }
    if (!vis.length)
      this.rowsEl.appendChild(
        h('div', { class: 'iwf-empty mut' }, 'No requests match these filters.'),
      );
    var bytes = vis.reduce(function (a, r) {
      return a + (r.b || 0);
    }, 0);
    this.count.textContent =
      'Showing ' +
      vis.length +
      ' of ' +
      this.rows.length +
      ' requests' +
      (shown.length < vis.length
        ? ', listing the first ' + shown.length.toLocaleString('en-US')
        : '') +
      (this.total > this.rows.length
        ? ' (the first ' + this.rows.length + ' of ' + this.total + ' the page made)'
        : '') +
      ' · ' +
      fmtBytes(bytes) +
      (this.zoom ? ' · zoomed to ' + fmtMs(d[0]) + ' – ' + fmtMs(d[1]) : '');
    var filtered = f.q || f.type || f.prov || f.step || f.errs || f.slow;
    this.clear.hidden = !filtered;
    this.reset.hidden = !this.zoom;
  };

  Waterfall.prototype.row = function (r, d, span) {
    var p = parts(r.u),
      self = this;
    var row = h('div', {
      class: 'iwf-row iwf-data' + (isErr(r) ? ' iwf-err' : ''),
      tabindex: '0',
      role: 'button',
      'data-i': r.i,
      'aria-label':
        r.m + ' ' + r.u + ', ' + (r.s === null ? 'failed' : 'status ' + r.s) + ', ' + fmtMs(r.t),
    });
    var c1 = h('div', { class: 'iwf-c iwf-url', title: r.u });
    c1.appendChild(h('span', { class: 'iwf-m' }, r.m || ''));
    c1.appendChild(h('b', null, p.host));
    c1.appendChild(
      h('span', { class: 'mut' }, p.path.length > 70 ? p.path.slice(0, 69) + '…' : p.path),
    );
    row.appendChild(c1);
    var st = h('div', { class: 'iwf-c n' });
    st.appendChild(
      h(
        'span',
        { class: 'sc ' + statusClass(r.s) },
        r.s === null || r.s === undefined ? 'failed' : String(r.s),
      ),
    );
    row.appendChild(st);
    row.appendChild(h('div', { class: 'iwf-c n' }, fmtBytes(r.b)));
    row.appendChild(h('div', { class: 'iwf-c n' }, fmtMs(r.t)));
    var tl = h('div', { class: 'iwf-c iwf-tl' });
    var x = r.o || 0,
      any = false;
    (r.ph || []).forEach(function (w, k) {
      if (!(w > 0)) return;
      any = true;
      var s = h('i', { class: PH[k][2] });
      s.style.left = (((x - d[0]) / span) * 100).toFixed(3) + '%';
      s.style.width = 'max(2px,' + ((w / span) * 100).toFixed(3) + '%)';
      tl.appendChild(s);
      x += w;
    });
    if (!any) {
      var s2 = h('i', { class: 'rec' });
      s2.style.left = ((((r.o || 0) - d[0]) / span) * 100).toFixed(3) + '%';
      s2.style.width = 'max(2px,' + (((r.t || 0) / span) * 100).toFixed(3) + '%)';
      tl.appendChild(s2);
    }
    row.appendChild(tl);
    row.addEventListener('click', function () {
      if (!self.dragged) self.openPanel(r, row);
    });
    row.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        self.openPanel(r, row);
      }
    });
    return row;
  };

  Waterfall.prototype.wire = function () {
    var self = this,
      drag = null;
    var tlBox = function () {
      var c = self.head.querySelector('.iwf-ruler');
      return c.getBoundingClientRect();
    };
    var tOf = function (e) {
      var b = tlBox(),
        d = self.domain();
      return d[0] + Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)) * (d[1] - d[0]);
    };
    var inTl = function (e) {
      var b = tlBox();
      return e.clientX >= b.left && e.clientX <= b.right;
    };
    this.body.addEventListener('pointermove', function (e) {
      var b = tlBox(),
        lb = self.layer.getBoundingClientRect();
      if (drag) {
        if (Math.abs(e.clientX - drag.x) > 5) drag.moved = true;
        if (drag.moved) {
          var a = Math.min(drag.x, e.clientX) - b.left,
            z = Math.max(drag.x, e.clientX) - b.left;
          a = Math.max(0, a);
          z = Math.min(b.width, z);
          self.selBox.hidden = false;
          self.selBox.style.left = a + (b.left - lb.left) + 'px';
          self.selBox.style.width = z - a + 'px';
          self.tip.hidden = true;
          return;
        }
      }
      if (inTl(e)) {
        var x = e.clientX - lb.left;
        self.guide.hidden = false;
        self.guide.style.left = x + 'px';
        self.guideLbl.hidden = false;
        self.guideLbl.style.left = e.clientX - b.left + 'px';
        self.guideLbl.textContent = fmtMs(tOf(e));
      } else {
        self.guide.hidden = true;
        self.guideLbl.hidden = true;
      }
      var row = e.target.closest ? e.target.closest('.iwf-data') : null;
      if (row) self.showTip(self.rows[+row.getAttribute('data-i')], e);
      else self.tip.hidden = true;
    });
    this.body.addEventListener('pointerleave', function () {
      if (!drag) {
        self.guide.hidden = true;
        self.guideLbl.hidden = true;
        self.tip.hidden = true;
      }
    });
    this.body.addEventListener('pointerdown', function (e) {
      if ((e.pointerType === 'mouse' && e.button !== 0) || !inTl(e)) return;
      drag = { x: e.clientX, moved: false };
      self.dragged = false;
    });
    var up = function (e) {
      var d = drag;
      drag = null;
      if (!d || !d.moved) return;
      self.dragged = true;
      setTimeout(function () {
        self.dragged = false;
      }, 0); // swallow the click that ends a drag
      self.selBox.hidden = true;
      var b = tlBox(),
        dom = self.domain(),
        w = dom[1] - dom[0];
      var a = dom[0] + Math.max(0, (Math.min(d.x, e.clientX) - b.left) / b.width) * w;
      var z = dom[0] + Math.min(1, (Math.max(d.x, e.clientX) - b.left) / b.width) * w;
      if (z - a > Math.max(1, w / 500)) self.setZoom([a, z]);
    };
    document.addEventListener('pointerup', up);
    this.body.addEventListener('dblclick', function () {
      if (self.zoom) self.setZoom(null);
    });
    // the domain and provider tables below the waterfall act as filters
    document.querySelectorAll('[data-iwf-domain],[data-iwf-provider]').forEach(function (el) {
      el.addEventListener('click', function () {
        var dom = el.getAttribute('data-iwf-domain'),
          pr = el.getAttribute('data-iwf-provider');
        self.f.q = (dom || '').toLowerCase();
        self.f.prov = pr || '';
        self.root.querySelector('.iwf-q').value = dom || '';
        self.provSel.value = pr || '';
        self.render();
        self.root.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  };

  Waterfall.prototype.showTip = function (r, e) {
    var tip = this.tip;
    tip.textContent = '';
    tip.appendChild(
      h(
        'div',
        { class: 'tt-head' },
        (r.m || '') + ' ' + (r.s === null ? 'failed' : r.s) + ' · ' + fmtMs(r.t),
      ),
    );
    (r.ph || []).forEach(function (w, k) {
      if (!(w > 0)) return;
      var row = h('div', { class: 'tt-row' });
      row.appendChild(h('i', { class: PH[k][2] }));
      row.appendChild(h('span', { class: 'tt-l' }, PH[k][1]));
      row.appendChild(h('b', null, fmtMs(w)));
      tip.appendChild(row);
    });
    tip.appendChild(
      h(
        'div',
        { class: 'tt-sub' },
        'Started at +' + fmtMs(r.o || 0) + ' · ' + fmtBytes(r.b) + (r.p ? ' · ' + r.p : ''),
      ),
    );
    tip.hidden = false;
    var box = this.root.getBoundingClientRect(),
      x = e.clientX - box.left + 16,
      y = e.clientY - box.top + 14;
    if (x + tip.offsetWidth > box.width - 4) x = e.clientX - box.left - tip.offsetWidth - 16;
    tip.style.left = Math.max(4, x) + 'px';
    tip.style.top = y + 'px';
  };

  Waterfall.prototype.openPanel = function (r, from) {
    var self = this,
      p = this.panel,
      total = r.t || 0;
    this.opener = from;
    this.tip.hidden = true;
    p.textContent = '';
    var top = h('div', { class: 'iwf-ptop' });
    top.appendChild(h('b', null, (r.m || '') + ' ' + parts(r.u).host));
    var close = h(
      'button',
      { type: 'button', class: 'btn sm', 'aria-label': 'Close details' },
      'Close',
    );
    close.addEventListener('click', function () {
      self.closePanel();
    });
    top.appendChild(close);
    p.appendChild(top);
    p.appendChild(h('div', { class: 'iwf-purl mono' }, r.u));
    var acts = h('div', { class: 'iwf-pacts' });
    var copy = h('button', { type: 'button', class: 'btn sm' }, 'Copy URL');
    copy.addEventListener('click', function () {
      copyWith(copy, r.u, 'Copy URL');
    });
    var dom = h(
      'button',
      { type: 'button', class: 'btn sm' },
      'Show only ' + (r.d || parts(r.u).host),
    );
    dom.addEventListener('click', function () {
      self.f.q = (r.d || parts(r.u).host).toLowerCase();
      self.root.querySelector('.iwf-q').value = r.d || parts(r.u).host;
      self.closePanel();
      self.render();
    });
    acts.appendChild(copy);
    acts.appendChild(dom);
    p.appendChild(acts);
    var facts = h('dl', { class: 'iwf-facts' });
    [
      ['Status', r.s === null || r.s === undefined ? 'failed' : String(r.s)],
      ['Type', r.y || '–'],
      ['Provider', r.p || '–'],
      ['Size', fmtBytes(r.b)],
      ['Started', '+' + fmtMs(r.o || 0)],
      ['Total', fmtMs(total)],
    ].forEach(function (kv) {
      facts.appendChild(h('dt', null, kv[0]));
      facts.appendChild(h('dd', null, kv[1]));
    });
    p.appendChild(facts);
    p.appendChild(h('h3', null, 'Timing'));
    var stack = h('div', { class: 'iwf-stack' });
    var sum =
      (r.ph || []).reduce(function (a, b) {
        return a + (b || 0);
      }, 0) ||
      total ||
      1;
    (r.ph || []).forEach(function (w, k) {
      if (w > 0) {
        var s = h('i', { class: PH[k][2], title: PH[k][1] + ' ' + fmtMs(w) });
        s.style.width = (w / sum) * 100 + '%';
        stack.appendChild(s);
      }
    });
    p.appendChild(stack);
    var tb = h('table', { class: 'iwf-ptable' });
    (r.ph || []).forEach(function (w, k) {
      var tr = h('tr');
      var td = h('td');
      td.appendChild(h('i', { class: 'sw ' + PH[k][2] }));
      td.appendChild(document.createTextNode(PH[k][1]));
      tr.appendChild(td);
      tr.appendChild(h('td', { class: 'n' }, w > 0 ? fmtMs(w) : '–'));
      tr.appendChild(h('td', { class: 'n mut' }, w > 0 ? Math.round((w / sum) * 100) + '%' : ''));
      tb.appendChild(tr);
    });
    p.appendChild(tb);
    // request and response headers, fetched now (only runs that captured them have any)
    if (this.spec.headersUrl && r.q !== undefined) {
      var hs = h('div', { class: 'iwf-hdrs' });
      hs.appendChild(h('h3', null, 'Headers'));
      var hb = h('div', { class: 'mut' }, 'Loading…');
      hs.appendChild(hb);
      p.appendChild(hs);
      var key = r.q;
      fetch(this.spec.headersUrl + key, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
        .then(function (x) {
          return x.json();
        })
        .then(function (d) {
          hb.textContent = '';
          if (self.panel.hidden || self.openKey !== key) return;
          var table = function (title, obj) {
            var keys = obj ? Object.keys(obj).sort() : [];
            var det = h('details', { open: '' });
            det.appendChild(h('summary', null, title + ' (' + keys.length + ')'));
            if (!keys.length) {
              det.appendChild(h('div', { class: 'mut' }, obj ? 'None.' : 'Not captured.'));
              return det;
            }
            var t = h('table', { class: 'iwf-htable' });
            keys.forEach(function (k) {
              var tr = h('tr');
              tr.appendChild(h('th', null, k));
              var td = h('td', { class: 'mono' }, obj[k]);
              if (/^\[redacted/.test(obj[k])) td.className += ' mut';
              tr.appendChild(td);
              t.appendChild(tr);
            });
            det.appendChild(t);
            var copy = h('button', { type: 'button', class: 'btn sm' }, 'Copy');
            copy.addEventListener('click', function () {
              copyWith(
                copy,
                keys
                  .map(function (k) {
                    return k + ': ' + obj[k];
                  })
                  .join('\n'),
                'Copy',
              );
            });
            det.appendChild(copy);
            return det;
          };
          if (!d.request && !d.response) {
            hb.appendChild(
              document.createTextNode(
                'No headers were captured for this request. They are captured for runs started with Run now and for checks with “Capture request and response headers” turned on.',
              ),
            );
            return;
          }
          hb.className = '';
          hb.appendChild(table('Request headers', d.request));
          hb.appendChild(table('Response headers', d.response));
          hb.appendChild(
            h(
              'p',
              { class: 'mut', style: 'font-size:12px;margin:8px 0 0' },
              'Credentials are never stored: cookies, authorization and token-like headers show only their names.',
            ),
          );
        })
        .catch(function () {
          hb.textContent = 'Could not load the headers.';
        });
    }
    this.openKey = r.q;
    p.hidden = false;
    this.rowsEl.querySelectorAll('.sel').forEach(function (e) {
      e.classList.remove('sel');
    });
    if (from) from.classList.add('sel');
    close.focus({ preventScroll: true });
  };
  Waterfall.prototype.closePanel = function (keepFocus) {
    this.panel.hidden = true;
    this.rowsEl.querySelectorAll('.sel').forEach(function (e) {
      e.classList.remove('sel');
    });
    // closing from the keyboard returns focus to the row; a click elsewhere keeps the pointer's choice
    if (keepFocus !== true && this.opener && this.opener.focus)
      this.opener.focus({ preventScroll: true });
  };

  function init() {
    var list = document.querySelectorAll('.iwf[data-spec]');
    for (var i = 0; i < list.length; i++) {
      if (list[i].classList.contains('iwf-ready')) continue;
      var keep = list[i].innerHTML;
      try {
        new Waterfall(list[i]);
      } catch (e) {
        list[i].innerHTML = keep;
        list[i].classList.remove('iwf-ready');
        if (window.console) console.error('waterfall failed, keeping the table', e);
      }
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.VantageProbeWaterfall = {
    Waterfall: Waterfall,
    init: init,
    fmtMs: fmtMs,
    fmtTick: fmtTick,
    fmtBytes: fmtBytes,
    niceStep: niceStep,
  };
})();
