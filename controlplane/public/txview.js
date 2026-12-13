/* The transaction view: one run of a browser check on a single time axis.
 *   - lanes for the steps (with each step's usual time), the pages, the page pictures taken after each step, and an overview of every request;
 *   - the request table below, on the same axis, with step marker lines;
 *   - drag in the overview to zoom everything at once; click a step to zoom to it and show only its requests;
 *   - older, newer and latest buttons walk through the agent's runs, and a click on the chart above (data-chart) opens that run,
 *     all without leaving the page.
 *
 * <div class="txview" data-check="<uuid>" data-uid="job-12" data-agent="local" data-chart="<id of the chart wrapper>"></div>
 */
(function () {
  'use strict';
  var PW = window.VantageProbeWaterfall;
  if (!PW) return;
  // a step's name without the number its author put first to keep the steps in order, as on the server
  var stepName = function (n) {
    return String(n).replace(/^\d{2,6}[\s._-]+(?=\S)/, '');
  };
  var fmtMs = PW.fmtMs,
    fmtBytes = PW.fmtBytes,
    niceStep = PW.niceStep,
    fmtTick = PW.fmtTick;
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var TYPE_COLOR = {
    document: 'var(--s1)',
    script: 'var(--s4)',
    stylesheet: 'var(--s3)',
    css: 'var(--s3)',
    image: 'var(--s2)',
    font: 'var(--s5)',
    xhr: 'var(--s6)',
    fetch: 'var(--s6)',
  };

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
  function when(ms) {
    var d = new Date(ms);
    return (
      MONTHS[d.getMonth()] +
      ' ' +
      d.getDate() +
      ', ' +
      pad(d.getHours()) +
      ':' +
      pad(d.getMinutes()) +
      ':' +
      pad(d.getSeconds())
    );
  }
  function ago(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 90
      ? s + ' s ago'
      : s < 5400
        ? Math.round(s / 60) + ' min ago'
        : s < 172800
          ? (s / 3600).toFixed(1).replace(/\.0$/, '') + ' h ago'
          : Math.round(s / 86400) + ' d ago';
  }
  function hostPath(u) {
    try {
      var x = new URL(u);
      return x.hostname + (x.pathname === '/' ? '' : x.pathname);
    } catch (_) {
      return u;
    }
  }
  var pct = function (v, d) {
    return ((v - d[0]) / (d[1] - d[0])) * 100;
  };

  function init(root) {
    var check = root.getAttribute('data-check'),
      agent = root.getAttribute('data-agent') || '';
    var chartWrap = root.getAttribute('data-chart')
      ? document.getElementById(root.getAttribute('data-chart'))
      : null;
    var data = null,
      seq = 0,
      wf = null,
      lanes = {},
      lanesEl = null,
      tip = null;

    root.classList.add('txview-ready');
    var head = h('div', { class: 'txhead' }),
      who = h('div', { class: 'txwho', role: 'status', 'aria-live': 'polite' }),
      nav = h('div', { class: 'txnav' });
    var older = h(
      'button',
      { type: 'button', class: 'btn sm', title: 'The run before this one from the same agent' },
      '◀ Older',
    );
    var newer = h(
      'button',
      { type: 'button', class: 'btn sm', title: 'The run after this one from the same agent' },
      'Newer ▶',
    );
    var latest = h('button', { type: 'button', class: 'btn sm' }, 'Latest');
    var open = h('a', { class: 'btn sm', href: '#' }, 'Open the run page');
    [older, newer, latest, open].forEach(function (b) {
      nav.appendChild(b);
    });
    head.appendChild(who);
    head.appendChild(nav);
    var err = h('div', { class: 'txerr', hidden: '' });
    var stats = h('div', { class: 'txstats' });
    var host = h('div', { class: 'iwf tx', 'data-spec': JSON.stringify({ rows: [], span: 1 }) });
    var empty = h('div', { class: 'txempty', hidden: '' });
    var extras = h('div', { class: 'txextras' });
    root.appendChild(head);
    root.appendChild(err);
    root.appendChild(stats);
    root.appendChild(host);
    root.appendChild(empty);
    if (root.getAttribute('data-extras') !== 'off') root.appendChild(extras);
    wf = new PW.Waterfall(host);
    tip = h('div', { class: 'iwf-tip txtip' });
    tip.hidden = true;
    root.style.position = 'relative';
    root.appendChild(tip);

    // ---- lanes, mounted inside the waterfall so they share its columns and its horizontal scroll ----
    lanesEl = h('div', { class: 'txlanes' });
    [
      ['axis', ''],
      ['steps', 'Steps'],
      ['pages', 'Pages'],
      ['shots', 'Filmstrip'],
      ['map', 'All requests'],
    ].forEach(function (l) {
      var row = h('div', { class: 'txlane txlane-' + l[0] }),
        label = h('div', { class: 'txl' }, l[1]),
        area = h('div', { class: 'txa' });
      row.appendChild(label);
      row.appendChild(area);
      lanesEl.appendChild(row);
      lanes[l[0]] = area;
    });
    wf.inner.insertBefore(lanesEl, wf.head);
    var sizeLanes = function () {
      wf.inner.style.setProperty('--lanes-h', lanesEl.offsetHeight + 'px');
    };
    if (window.ResizeObserver)
      new ResizeObserver(function () {
        sizeLanes();
        drawLanes();
      }).observe(lanesEl.parentNode);

    function showTip(html, e) {
      tip.textContent = '';
      html.forEach(function (n) {
        tip.appendChild(n);
      });
      tip.hidden = false;
      var box = root.getBoundingClientRect(),
        x = e.clientX - box.left + 14,
        y = e.clientY - box.top + 16;
      if (x + tip.offsetWidth > box.width - 4) x = e.clientX - box.left - tip.offsetWidth - 14;
      tip.style.left = Math.max(4, x) + 'px';
      tip.style.top = y + 'px';
    }
    var hideTip = function () {
      tip.hidden = true;
    };

    // ---- drawing ----
    function gridLines(area, d) {
      var step = niceStep(
        d[1] - d[0],
        Math.max(2, Math.min(8, Math.floor((lanes.axis.clientWidth || 600) / 95))),
      );
      for (var t = Math.ceil(d[0] / step) * step; t <= d[1] + 1e-6; t += step) {
        var i = h('i', { class: 'txvl' });
        i.style.left = pct(t, d) + '%';
        area.appendChild(i);
      }
      return step;
    }
    function stepStats(name) {
      var rows = data.requests.filter(function (r) {
        return r.st === name;
      });
      var slow = rows.slice().sort(function (a, b) {
        return b.t - a.t;
      })[0];
      return {
        n: rows.length,
        bytes: rows.reduce(function (a, r) {
          return a + (r.b || 0);
        }, 0),
        slow: slow,
      };
    }
    function drawLanes() {
      if (!data || !data.run) return;
      var d = wf.domain(),
        i;
      Object.keys(lanes).forEach(function (k) {
        lanes[k].textContent = '';
      });
      // axis
      var step = niceStep(d[1] - d[0], 6);
      for (var t = Math.ceil(d[0] / step) * step; t <= d[1] + 1e-6; t += step) {
        var tk = h('span', { class: 'iwf-tick' }, fmtTick(t, step));
        tk.style.left = pct(t, d) + '%';
        lanes.axis.appendChild(tk);
      }
      ['steps', 'pages', 'shots', 'map'].forEach(function (k) {
        gridLines(lanes[k], d);
      });

      // steps: each bar is the step, a tick shows how long it usually takes, amber when it is clearly slower, red for the one that broke
      data.steps.forEach(function (s, n) {
        var a = Math.max(s.start, d[0]),
          z = Math.min(s.start + s.ms, d[1]);
        if (z <= a) return;
        var slow = s.base && s.ms > s.base * 1.5 && s.ms - s.base > 150;
        var bar = h('button', {
          type: 'button',
          class:
            'txstep' +
            (s.fail ? ' bad' : slow ? ' slow' : '') +
            (wf.f.step === s.step ? ' on' : ''),
          'aria-pressed': wf.f.step === s.step ? 'true' : 'false',
          'aria-label':
            'Step ' +
            stepName(s.step) +
            ', ' +
            fmtMs(s.ms) +
            (s.base ? ', usually ' + fmtMs(s.base) : ''),
        });
        bar.style.left = pct(a, d) + '%';
        bar.style.width = 'max(3px,' + ((z - a) / (d[1] - d[0])) * 100 + '%)';
        bar.style.setProperty('--c', 'var(--s' + ((n % 6) + 1) + ')');
        bar.appendChild(h('span', null, stepName(s.step)));
        if (s.base && s.start + s.base >= d[0] && s.start + s.base <= d[1]) {
          var u = h('i', { class: 'txusual' });
          u.style.left = pct(s.start + s.base, d) + '%';
          lanes.steps.appendChild(u);
        }
        bar.addEventListener('click', function () {
          if (wf.f.step === s.step) {
            wf.setStep('');
            wf.setZoom(null);
          } else {
            var pad2 = Math.max(20, s.ms * 0.04);
            wf.setStep(s.step);
            wf.setZoom([s.start - pad2, s.start + s.ms + pad2]);
          }
        });
        bar.addEventListener('pointermove', function (e) {
          var st = stepStats(s.step),
            rows = [h('div', { class: 'tt-head' }, stepName(s.step) + ' · ' + fmtMs(s.ms))];
          if (s.base) {
            var dl = Math.round((s.ms / s.base - 1) * 100);
            rows.push(
              h(
                'div',
                { class: 'tt-sub' },
                'Usually ' +
                  fmtMs(s.base) +
                  (Math.abs(dl) >= 5 ? ' (' + (dl > 0 ? '+' : '') + dl + '%)' : ''),
              ),
            );
          }
          if (s.fail)
            rows.push(h('div', { class: 'tt-sub bad' }, 'The run failed during this step'));
          if (st.n)
            rows.push(
              h(
                'div',
                { class: 'tt-sub' },
                st.n +
                  ' requests · ' +
                  fmtBytes(st.bytes) +
                  (st.slow
                    ? ' · slowest ' + hostPath(st.slow.u).slice(0, 48) + ' ' + fmtMs(st.slow.t)
                    : ''),
              ),
            );
          rows.push(h('div', { class: 'tt-sub' }, 'Click to zoom to this step'));
          showTip(rows, e);
        });
        bar.addEventListener('pointerleave', hideTip);
        lanes.steps.appendChild(bar);
      });
      if (!data.steps.length)
        lanes.steps.appendChild(h('span', { class: 'txnone' }, 'This run reported no steps'));

      // pages
      data.pages.forEach(function (p, n) {
        var a = Math.max(p.start, d[0]),
          z = Math.min(p.end, d[1]);
        if (z <= a) return;
        var bar = h('div', { class: 'txpage', title: p.label + ' · ' + fmtMs(p.end - p.start) });
        bar.style.left = pct(a, d) + '%';
        bar.style.width = 'max(3px,' + ((z - a) / (d[1] - d[0])) * 100 + '%)';
        bar.appendChild(h('span', null, p.label));
        lanes.pages.appendChild(bar);
      });
      if (!data.pages.length)
        lanes.pages.appendChild(h('span', { class: 'txnone' }, 'No page loads were recorded'));

      // screenshots: as many thumbnails as fit without covering each other; zoom in and more appear
      var frames = data.frames.slice();
      data.shots.forEach(function (u) {
        if (/99-failure\.png$/.test(u) || /99-failure-state\.png$/.test(u))
          frames.push({ at: data.span, url: u, fail: true });
      });
      var vis = frames.filter(function (f) {
        return f.at >= d[0] && f.at <= d[1];
      });
      var w = lanes.shots.clientWidth || 600,
        last = -1e9,
        shown = 0;
      vis.forEach(function (f) {
        var x = ((f.at - d[0]) / (d[1] - d[0])) * w;
        if (x - last < 98 && !f.fail) return;
        last = x;
        shown++;
        var b = h('button', {
          type: 'button',
          class: 'txshot' + (f.fail ? ' fail' : ''),
          'aria-label': 'Page picture at ' + fmtMs(f.at),
        });
        var img = h('img', { src: f.url, alt: '', loading: 'lazy' });
        b.appendChild(img);
        b.style.left =
          'clamp(0px,' + ((f.at - d[0]) / (d[1] - d[0])) * 100 + '%,calc(100% - 90px))';
        b.addEventListener('click', function () {
          lightbox(frames, frames.indexOf(f));
        });
        b.addEventListener('pointermove', function (e) {
          var big = h('img', { src: f.url, alt: '', class: 'txbig' });
          showTip(
            [
              big,
              h(
                'div',
                { class: 'tt-sub' },
                'At ' + fmtMs(f.at) + (stepAt(f.at) ? ' · after ' + stepAt(f.at) : ''),
              ),
            ],
            e,
          );
        });
        b.addEventListener('pointerleave', hideTip);
        lanes.shots.appendChild(b);
      });
      // a run without pictures has no Screenshots lane: an empty row with a sentence in it pushes the requests down for nothing
      // (the Evidence section below says why there are none)
      var noShots = !frames.length;
      if (lanes.shots.parentNode.hidden !== noShots) {
        lanes.shots.parentNode.hidden = noShots;
        wf.inner.style.setProperty('--lanes-h', lanesEl.offsetHeight + 'px');
      }
      if (!noShots && !shown)
        lanes.shots.appendChild(
          h('span', { class: 'txnone' }, 'No picture in this part of the run'),
        );

      // overview of every request, the whole run, with the part shown below outlined; drag to choose a part
      drawMap();
    }
    function stepAt(ms) {
      var out = '';
      data.steps.forEach(function (s) {
        if (s.start + s.ms <= ms + 1) out = stepName(s.step);
      });
      return out;
    }
    function drawMap() {
      var area = lanes.map,
        full = [0, wf.full],
        rows = data.requests,
        tracks = [],
        placed = [];
      rows
        .slice()
        .sort(function (a, b) {
          return a.o - b.o;
        })
        .forEach(function (r) {
          var end = r.o + Math.max(r.t, 1),
            k = 0;
          while (k < tracks.length && tracks[k] > r.o) k++;
          tracks[k] = end;
          placed.push([r, k]);
        });
      // A page that fires hundreds of requests at once needs a track for each. The overview has room for a few dozen rows, so many tracks
      // share a row (the bars overlap where the page was busiest) instead of growing out of the area over the table below.
      var ROWS = 30,
        n = Math.max(1, tracks.length),
        shown = Math.min(n, ROWS),
        per = Math.min(5, Math.max(1.5, 62 / shown));
      area.style.height = Math.max(34, Math.min(76, shown * per + 6)) + 'px';
      placed.forEach(function (p) {
        var r = p[0],
          bar = h('i', { class: 'txreq' + (r.s === null || r.s >= 400 ? ' bad' : '') });
        bar.style.left = pct(r.o, full) + '%';
        bar.style.width = 'max(1px,' + (Math.max(r.t, 1) / (full[1] - full[0])) * 100 + '%)';
        bar.style.top = 3 + (n <= ROWS ? p[1] : Math.floor((p[1] * ROWS) / n)) * per + 'px';
        bar.style.height = Math.max(1, per - 1) + 'px';
        if (!(r.s === null || r.s >= 400)) bar.style.background = TYPE_COLOR[r.y] || 'var(--mut)';
        area.appendChild(bar);
      });
      var z = wf.zoom;
      if (z) {
        var win = h('div', {
          class: 'txwin',
          tabindex: '0',
          role: 'group',
          'aria-label':
            'The part of the run shown below. Drag to move it, drag its edges to resize it.',
        });
        win.style.left = pct(z[0], full) + '%';
        win.style.width = ((z[1] - z[0]) / (full[1] - full[0])) * 100 + '%';
        win.appendChild(h('b', { 'data-grab': 'left', class: 'txh txh-l' }));
        win.appendChild(h('b', { 'data-grab': 'right', class: 'txh txh-r' }));
        win.setAttribute('data-grab', 'move');
        area.appendChild(win);
      }
    }
    // dragging in the overview
    (function () {
      var area = lanes.map,
        drag = null;
      var tOf = function (e) {
        var b = area.getBoundingClientRect();
        return Math.min(wf.full, Math.max(0, ((e.clientX - b.left) / b.width) * wf.full));
      };
      area.addEventListener('pointerdown', function (e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        var g = e.target.getAttribute && e.target.getAttribute('data-grab'),
          t = tOf(e),
          z = wf.zoom;
        drag = g && z ? { g: g, t: t, z: z.slice() } : { g: 'new', t: t, z: null };
        try {
          area.setPointerCapture(e.pointerId);
        } catch (_) {
          /* not all browsers */
        }
        e.preventDefault();
      });
      area.addEventListener('pointermove', function (e) {
        if (!drag) return;
        var t = tOf(e),
          dt = t - drag.t,
          min = Math.max(wf.full / 400, 1),
          a,
          b;
        if (drag.g === 'new') {
          a = Math.min(drag.t, t);
          b = Math.max(drag.t, t);
          if (b - a < min) return;
        } else if (drag.g === 'move') {
          var len = drag.z[1] - drag.z[0];
          a = Math.min(Math.max(0, drag.z[0] + dt), wf.full - len);
          b = a + len;
        } else if (drag.g === 'left') {
          a = Math.min(Math.max(0, drag.z[0] + dt), drag.z[1] - min);
          b = drag.z[1];
        } else {
          a = drag.z[0];
          b = Math.max(Math.min(wf.full, drag.z[1] + dt), drag.z[0] + min);
        }
        wf.setZoom([a, b]);
      });
      var end = function (e) {
        if (drag) {
          drag = null;
          try {
            area.releasePointerCapture(e.pointerId);
          } catch (_) {
            /* ignore */
          }
        }
      };
      area.addEventListener('pointerup', end);
      area.addEventListener('pointercancel', end);
      area.addEventListener('dblclick', function () {
        wf.setZoom(null);
        wf.setStep('');
      });
    })();

    wf.onZoom = function () {
      drawLanes();
    };
    wf.onFilter = function () {
      drawLanes();
    };

    // ---- the picture viewer ----
    var box = null;
    function lightbox(frames, at) {
      if (!box) {
        box = h('div', {
          class: 'txbox',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': 'Page picture',
        });
        box.hidden = true;
        var img = h('img', { alt: '' }),
          cap = h('div', { class: 'txcap' }),
          prev = h(
            'button',
            { type: 'button', class: 'btn', 'aria-label': 'Earlier picture' },
            '◀',
          ),
          next = h('button', { type: 'button', class: 'btn', 'aria-label': 'Later picture' }, '▶'),
          close = h('button', { type: 'button', class: 'btn', 'aria-label': 'Close' }, 'Close');
        var bar = h('div', { class: 'txboxbar' });
        [prev, cap, next, close].forEach(function (x) {
          bar.appendChild(x);
        });
        box.appendChild(bar);
        box.appendChild(img);
        document.body.appendChild(box);
        box.state = { img: img, cap: cap, i: 0, frames: [] };
        var go = function (n) {
          var s = box.state;
          s.i = Math.max(0, Math.min(s.frames.length - 1, n));
          var f = s.frames[s.i];
          s.img.src = f.url;
          s.cap.textContent =
            (f.fail ? 'At the failure' : 'At ' + fmtMs(f.at)) +
            (stepAt(f.at) ? ' · after ' + stepAt(f.at) : '') +
            ' · ' +
            (s.i + 1) +
            ' of ' +
            s.frames.length;
        };
        box.go = go;
        prev.addEventListener('click', function () {
          go(box.state.i - 1);
        });
        next.addEventListener('click', function () {
          go(box.state.i + 1);
        });
        close.addEventListener('click', function () {
          box.hidden = true;
        });
        box.addEventListener('click', function (e) {
          if (e.target === box) box.hidden = true;
        });
        document.addEventListener('keydown', function (e) {
          if (box.hidden) return;
          if (e.key === 'Escape') box.hidden = true;
          else if (e.key === 'ArrowLeft') go(box.state.i - 1);
          else if (e.key === 'ArrowRight') go(box.state.i + 1);
        });
      }
      box.state.frames = frames;
      box.hidden = false;
      box.go(Math.max(0, at));
    }

    // ---- loading a run ----
    function setBusy(on) {
      root.setAttribute('aria-busy', on ? 'true' : 'false');
      root.classList.toggle('txbusy', on);
    }
    function render(d) {
      data = d;
      hideTip();
      if (!d.run) {
        who.textContent = 'No runs yet';
        empty.hidden = false;
        empty.textContent = 'This check has not reported a run yet.';
        host.hidden = true;
        stats.textContent = '';
        err.hidden = true;
        [older, newer, latest].forEach(function (b) {
          b.disabled = true;
        });
        return;
      }
      empty.hidden = true;
      host.hidden = false;
      agent = d.run.agent;
      var t = Date.parse(d.run.ts);
      who.textContent = '';
      who.appendChild(h('span', { class: 'dot ' + (d.run.status === 'passed' ? 'ok' : 'bad') }));
      who.appendChild(h('b', null, d.run.status === 'passed' ? 'Passed' : 'Failed'));
      who.appendChild(
        h(
          'span',
          null,
          ' · ' + when(t) + ' (' + ago(t) + ') · ' + d.run.agent + ' · ' + fmtMs(d.run.duration_ms),
        ),
      );
      if (d.run.manual)
        who.appendChild(
          h(
            'span',
            {
              class: 'chip',
              title: 'Started with Run now: not counted toward alerts or availability',
            },
            'on-demand test',
          ),
        );
      older.disabled = !d.prev;
      newer.disabled = !d.next;
      latest.disabled = d.latest;
      open.setAttribute('href', '/runs/' + d.run.uid);
      err.hidden = !d.run.error;
      err.textContent = d.run.error || '';
      // the same rule the waterfall uses for its "Errors only" filter, so the number on the chip and the rows that filter shows agree
      var counts = d.counts || {},
        errRows = d.requests.filter(function (r) {
          return !(r.s >= 200 && r.s < 400);
        }).length,
        bytes = d.requests.reduce(function (a, r) {
          return a + (r.b || 0);
        }, 0);
      var slow = d.requests.slice().sort(function (a, b) {
        return b.t - a.t;
      })[0];
      stats.textContent = '';
      var chip = function (text, cls, onclick, title) {
        var c = h(
          onclick ? 'button' : 'span',
          {
            class: 'txchip' + (cls ? ' ' + cls : ''),
            type: onclick ? 'button' : undefined,
            title: title || undefined,
          },
          text,
        );
        if (onclick) c.addEventListener('click', onclick);
        stats.appendChild(c);
      };
      chip(d.requests.length + ' requests');
      chip(fmtBytes(bytes));
      // Download rate: what came down over the time any download was running (overlapping downloads count once).
      var spans = d.requests
        .map(function (r) {
          var rec = r.ph && r.ph.length ? r.ph[r.ph.length - 1] : 0;
          return rec > 0 ? [(r.o || 0) + (r.t || 0) - rec, (r.o || 0) + (r.t || 0)] : null;
        })
        .filter(Boolean)
        .sort(function (a, b) {
          return a[0] - b[0];
        });
      var busy = 0,
        edge = -Infinity;
      spans.forEach(function (sp) {
        var from = Math.max(sp[0], edge);
        if (sp[1] > from) busy += sp[1] - from;
        edge = Math.max(edge, sp[1]);
      });
      if (bytes > 0 && busy >= 1)
        chip(
          (bytes / 1e6 / (busy / 1000)).toFixed(bytes / 1e6 / (busy / 1000) < 10 ? 2 : 1) + ' MB/s',
          '',
          null,
          'Everything the page downloaded, divided by the time any download was running. Downloads that overlap are counted once.',
        );
      if (errRows)
        chip(
          errRows + (errRows === 1 ? ' error answer' : ' error answers'),
          'bad',
          function () {
            wf.f.errs = true;
            wf.errChk.input.checked = true;
            wf.render();
            host.scrollIntoView({ behavior: 'smooth', block: 'start' });
          },
          'Requests that were answered with an error (4xx or 5xx). Select to show only these in the waterfall.',
        );
      if (counts.failed)
        chip(
          counts.failed + ' failed to load',
          'bad',
          function () {
            var at = extras.querySelector('#tx-failed');
            if (at) {
              at.open = true; // it is a section that may have been closed
              at.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          },
          'The browser gave up on these before any answer came (blocked, cancelled, a DNS or connection error). With no answer there is nothing to time, so they are not rows of the waterfall: select to see them listed below.',
        );
      if (slow) chip('slowest: ' + hostPath(slow.u).slice(0, 44) + ' ' + fmtMs(slow.t));
      drawExtras(d);
      var markers = d.steps.map(function (s) {
        return { t: s.start, label: stepName(s.step) };
      });
      wf.setData({
        rows: d.requests,
        total: d.total,
        span: d.span,
        markers: markers,
        headersUrl:
          '/checks/' + check + '/request-headers?uid=' + encodeURIComponent(d.run.uid) + '&seq=',
      });
      sizeLanes();
      drawLanes();
      sizeLanes();
      var c = chartWrap && chartWrap.querySelector('.ichart');
      if (c && c.__chart) c.__chart.select(t);
    }
    /* A table that can be narrowed, ordered and paged: a box that filters on any column, headings that order, and the rows a screenful at a time.
     * cols: [{ k, label, num, mono, text(row) -> shown, value(row) -> compared, tone(row) -> 'ok'|'warn'|'bad' }] */
    function dataTable(cols, rows, o) {
      o = o || {};
      var PAGE = o.page || 25,
        st = { q: '', col: o.sort || null, dir: o.dir || 1, limit: PAGE };
      var wrap = h('div', { class: 'txdt' }),
        bar = h('div', { class: 'txdt-bar' }),
        tb = h('table'),
        thead = h('thead'),
        body = h('tbody'),
        foot = h('div', { class: 'txdt-foot' });
      var box = h('input', {
        type: 'search',
        placeholder: o.placeholder || 'Filter',
        'aria-label': o.placeholder || 'Filter',
      });
      var count = h('span', { class: 'mut' });
      bar.appendChild(box);
      bar.appendChild(count);
      var val = function (c, r) {
        return c.value ? c.value(r) : r[c.k];
      };
      var show = function (c, r) {
        var v = c.text ? c.text(r) : r[c.k];
        return v === null || v === undefined || v === '' ? '–' : String(v);
      };
      var tr0 = h('tr');
      cols.forEach(function (c) {
        var th = h('th', c.num ? { class: 'n', scope: 'col' } : { scope: 'col' });
        var b2 = h(
          'button',
          { type: 'button', class: 'txdt-sort', 'aria-label': 'Order by ' + c.label },
          c.label,
        );
        b2.addEventListener('click', function () {
          st.dir = st.col === c.k ? -st.dir : 1;
          st.col = c.k;
          draw();
        });
        th.appendChild(b2);
        c.th = th;
        tr0.appendChild(th);
      });
      thead.appendChild(tr0);
      tb.appendChild(thead);
      tb.appendChild(body);
      function draw() {
        var q = st.q.toLowerCase();
        var rs = rows.filter(function (r) {
          return (
            !q ||
            cols.some(function (c) {
              return show(c, r).toLowerCase().indexOf(q) >= 0;
            })
          );
        });
        var sc = cols.filter(function (c) {
          return c.k === st.col;
        })[0];
        if (sc)
          rs = rs.slice().sort(function (a, b) {
            var x = val(sc, a),
              y = val(sc, b);
            if (x === null || x === undefined) return 1; // nothing sorts last either way
            if (y === null || y === undefined) return -1;
            var c2 =
              typeof x === 'number' && typeof y === 'number'
                ? x - y
                : String(x).localeCompare(String(y));
            return c2 * st.dir;
          });
        cols.forEach(function (c) {
          c.th.setAttribute(
            'aria-sort',
            c.k === st.col ? (st.dir > 0 ? 'ascending' : 'descending') : 'none',
          );
        });
        body.textContent = '';
        rs.slice(0, st.limit).forEach(function (r) {
          var tr = h('tr');
          cols.forEach(function (c) {
            var td = h(
              'td',
              {
                class:
                  (c.num ? 'n ' : '') +
                  (c.mono ? 'mono ' : '') +
                  (c.tone && c.tone(r) ? 'tone-' + c.tone(r) : ''),
              },
              show(c, r),
            );
            if (c.mono) td.title = show(c, r);
            tr.appendChild(td);
          });
          body.appendChild(tr);
        });
        if (!rs.length) {
          var e0 = h('tr');
          e0.appendChild(
            h(
              'td',
              { colspan: String(cols.length), class: 'mut' },
              'Nothing matches “' + st.q + '”.',
            ),
          );
          body.appendChild(e0);
        }
        count.textContent =
          rs.length === rows.length
            ? rows.length + (rows.length === 1 ? ' row' : ' rows')
            : rs.length + ' of ' + rows.length + ' rows';
        foot.textContent = '';
        if (rs.length > st.limit) {
          var more = h(
            'button',
            { type: 'button', class: 'sm' },
            'Show ' + Math.min(PAGE, rs.length - st.limit) + ' more',
          );
          more.addEventListener('click', function () {
            st.limit += PAGE;
            draw();
          });
          foot.appendChild(more);
        }
      }
      box.addEventListener('input', function () {
        st.q = box.value.trim();
        st.limit = PAGE;
        draw();
      });
      if (rows.length > 6) wrap.appendChild(bar);
      wrap.appendChild(tb);
      wrap.appendChild(foot);
      draw();
      return wrap;
    }

    /* A section that opens and closes. Whether it is open is remembered, per kind of section, so a run opens the way the last one was left. */
    var SEC = 'vantageprobe-txsec';
    function secState(id, dflt) {
      try {
        var m = JSON.parse(localStorage.getItem(SEC) || '{}');
        return m[id] === undefined ? dflt : !!m[id];
      } catch (e) {
        return dflt;
      }
    }
    function section(id, title, count, content, dflt) {
      var d = h('details', { class: 'txsec', id: 'tx-' + id });
      d.open = secState(id, dflt !== false);
      var sm = h('summary');
      sm.appendChild(h('span', { class: 'txsec-title' }, title));
      if (count !== null && count !== undefined)
        sm.appendChild(h('span', { class: 'txsec-n' }, Number(count).toLocaleString('en-US')));
      d.appendChild(sm);
      d.appendChild(content);
      d.addEventListener('toggle', function () {
        try {
          var m = JSON.parse(localStorage.getItem(SEC) || '{}');
          m[id] = d.open;
          localStorage.setItem(SEC, JSON.stringify(m));
        } catch (e) {}
      });
      return d;
    }
    var vitalTone = function (v, good, bad) {
      return v === null || v === undefined ? '' : v <= good ? 'ok' : v <= bad ? 'warn' : 'bad';
    };
    var hostOf = function (u) {
      try {
        return new URL(u).host;
      } catch (e) {
        return '';
      }
    };

    // page performance and the errors the browser saw, for the run that is open
    function drawExtras(d) {
      extras.textContent = '';
      var e = d.errors || {},
        counts = d.counts || {},
        failedList = (e.network || []).filter(function (x) {
          return x.kind === 'failed';
        }),
        httpList = (e.network || []).filter(function (x) {
          return x.kind === 'http';
        });
      var reqCols = function (whatLabel, whatTone) {
        return [
          { k: 'url', label: 'Request', mono: true },
          {
            k: 'host',
            label: 'Host',
            value: function (x) {
              return hostOf(x.url);
            },
            text: function (x) {
              return hostOf(x.url);
            },
          },
          { k: 'what', label: whatLabel, tone: whatTone },
        ];
      };
      if (failedList.length || counts.failed) {
        var cf = h('div', { class: 'card' });
        cf.appendChild(
          h(
            'p',
            { class: 'mut', style: 'margin:0 0 8px' },
            'The browser gave up on these before any answer came: blocked (by an extension or a content policy), cancelled (the page moved on), or a DNS or connection error. With no answer there is nothing to time, so they are listed here and not in the waterfall.',
          ),
        );
        if (failedList.length)
          cf.appendChild(
            dataTable(reqCols('Why'), failedList, {
              placeholder: 'Filter by address, host or reason',
            }),
          );
        if (counts.failed > failedList.length)
          cf.appendChild(
            h(
              'p',
              { class: 'mut', style: 'margin:8px 0 0' },
              failedList.length
                ? 'The first ' +
                    failedList.length +
                    ' are listed; ' +
                    counts.failed.toLocaleString('en-US') +
                    ' failed in all.'
                : counts.failed.toLocaleString('en-US') +
                    ' failed; the browser kept no detail about them for this run.',
            ),
          );
        extras.appendChild(
          section(
            'failed',
            'Requests that failed to load',
            counts.failed || failedList.length,
            cf,
            false,
          ),
        );
        extras.lastChild.id = 'tx-failed';
      }
      if (httpList.length) {
        var ch = h('div', { class: 'card' });
        ch.appendChild(
          dataTable(
            reqCols('Status', function (x) {
              return Number(x.what) >= 500 ? 'bad' : 'warn';
            }),
            httpList,
            { placeholder: 'Filter by address, host or status' },
          ),
        );
        if (counts.http > httpList.length)
          ch.appendChild(
            h(
              'p',
              { class: 'mut', style: 'margin:8px 0 0' },
              'The first ' +
                httpList.length +
                ' are listed; ' +
                counts.http +
                ' in all. They are also rows of the waterfall: use Errors only.',
            ),
          );
        extras.appendChild(
          section(
            'http',
            'Requests answered with an error',
            counts.http || httpList.length,
            ch,
            false,
          ),
        );
      }
      if (e.console && e.console.length) {
        var c2 = h('div', { class: 'card' });
        c2.appendChild(
          dataTable(
            [{ k: 'line', label: 'Message', mono: true }],
            e.console.map(function (l) {
              return { line: l };
            }),
            { placeholder: 'Filter messages' },
          ),
        );
        extras.appendChild(
          section('console', 'Errors in the browser console', e.console.length, c2, false),
        );
      }
    }
    /* The video, trace and screenshots of the run below the view belong to the run being looked at: when another is opened they are swapped, and
       the address says which, so the link can be shared and the page reloaded. The sections that were folded stay folded. */
    function wireSections(box) {
      box.querySelectorAll('details.txsec[data-sec]').forEach(function (d) {
        var id = d.getAttribute('data-sec');
        var saved = secState(id, null);
        if (saved !== null) d.open = saved;
        d.addEventListener('toggle', function () {
          try {
            var m = JSON.parse(localStorage.getItem(SEC) || '{}');
            m[id] = d.open;
            localStorage.setItem(SEC, JSON.stringify(m));
          } catch (e) {}
        });
      });
    }
    // The path (the route, and the path to a proxy) belongs to the run like its steps do: when another run is opened, here or from the Network
    // chart, the path below is swapped for that run's, as it is on every other kind of check.
    var netFor = '';
    function followNetwork(uid) {
      var cur = document.querySelector('[data-runpart="network"]');
      if (!cur || netFor === uid) return;
      if (!netFor && cur.getAttribute('data-run') === uid) {
        netFor = uid;
        return;
      }
      netFor = uid;
      var url =
        '/checks/' +
        check +
        '?run=' +
        encodeURIComponent(uid) +
        (agent ? '&agent=' + encodeURIComponent(agent) : '');
      fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'text/html' },
      })
        .then(function (r) {
          return r.ok ? r.text() : Promise.reject();
        })
        .then(function (t) {
          if (netFor !== uid) return; // another run was opened meanwhile
          var doc = new DOMParser().parseFromString(t, 'text/html');
          var bar = doc.querySelector('[data-runpart="runbar"]');
          var next = doc.querySelector('[data-runpart="network"]');
          if (!next || !bar || bar.getAttribute('data-run') !== uid) return;
          ['network', 'runbar'].forEach(function (n) {
            var a = document.querySelector('[data-runpart="' + n + '"]');
            var b = doc.querySelector('[data-runpart="' + n + '"]');
            if (a && b) a.replaceWith(b);
          });
          if (window.VantageProbeTimes) window.VantageProbeTimes.local(document);
          if (window.PathRibbon) window.PathRibbon.init();
          if (window.VantageProbeFold) window.VantageProbeFold.scan();
        })
        .catch(function () {});
    }
    function followRun(uid) {
      if (!uid) return;
      try {
        var u = new URL(location.href);
        if (u.searchParams.get('run') !== uid) {
          u.searchParams.set('run', uid);
          u.searchParams.delete('ok');
          u.searchParams.delete('err');
          history.replaceState(null, '', u.pathname + u.search + u.hash);
        }
      } catch (e) {}
      followNetwork(uid);
      var box = document.getElementById('run-details');
      if (!box || box.getAttribute('data-uid') === uid) return;
      box.setAttribute('data-uid', uid);
      fetch('/checks/' + check + '/run-details?uid=' + encodeURIComponent(uid), {
        credentials: 'same-origin',
      })
        .then(function (r) {
          return r.ok ? r.text() : Promise.reject();
        })
        .then(function (htm) {
          if (box.getAttribute('data-uid') !== uid) return; // another run was opened meanwhile
          box.innerHTML = htm; // from the server, which escapes everything it writes
          wireSections(box);
        })
        .catch(function () {});
    }
    var detailsBox = document.getElementById('run-details');
    if (detailsBox) {
      if (!detailsBox.getAttribute('data-uid'))
        detailsBox.setAttribute('data-uid', root.getAttribute('data-uid') || '');
      wireSections(detailsBox);
    }
    function load(params) {
      var mine = ++seq,
        q = [];
      Object.keys(params).forEach(function (k) {
        if (params[k] !== undefined && params[k] !== null && params[k] !== '')
          q.push(k + '=' + encodeURIComponent(params[k]));
      });
      setBusy(true);
      return fetch('/checks/' + check + '/run-view?' + q.join('&'), {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (d) {
          if (mine === seq) {
            render(d);
            setBusy(false);
            followRun(d && d.run && d.run.uid);
          }
        })
        .catch(function (e) {
          if (mine === seq) {
            setBusy(false);
            who.textContent = 'Could not load this run. ' + (e && e.message ? e.message : '');
          }
        });
    }
    older.addEventListener('click', function () {
      if (data && data.prev) load({ uid: data.prev });
    });
    newer.addEventListener('click', function () {
      if (data && data.next) load({ uid: data.next });
    });
    latest.addEventListener('click', function () {
      load({ latest: 1, agent: agent });
    });
    if (chartWrap)
      chartWrap.addEventListener('chart-select', function (e) {
        var dt = e.detail || {};
        if (dt.uid) load({ uid: dt.uid });
        else if (dt.t) load({ near: Math.round(dt.t), agent: agent });
      });
    var netChart = document.getElementById('netchart');
    if (netChart)
      netChart.addEventListener('chart-select', function (e) {
        var dt = e.detail || {};
        if (dt.uid) load({ uid: dt.uid });
        else if (dt.t) load({ near: Math.round(dt.t), agent: agent });
      });
    root.__tx = { load: load };
    var first = root.getAttribute('data-uid');
    load(first ? { uid: first } : { latest: 1, agent: agent });
  }

  function all() {
    var l = document.querySelectorAll('.txview[data-check]');
    for (var i = 0; i < l.length; i++) if (!l[i].classList.contains('txview-ready')) init(l[i]);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all);
  else all();
})();
