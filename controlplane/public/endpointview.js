/* The endpoint device view: the path from the person's computer to the app they use, at whatever moment the cursor is on.
 *
 * The page holds one data block (data-spec on .epv): the samples, binned in time, and the app test results. The lanes (lanes.js) draw
 * the measurements on one time axis; every time the cursor moves, the ribbon (pathribbon.js) is redrawn from the sample at that moment:
 * computer, connection, gateway, VPN when there is one, internet, app. So you can scrub back to the minute it went wrong and see
 * which stretch of the path was at fault, instead of comparing separate charts by eye.
 */
(function () {
  'use strict';
  function n(v) {
    return v === null || v === undefined ? null : Number(v);
  }
  function ms(v) {
    return v === null || v === undefined
      ? '–'
      : (v < 10 ? v.toFixed(1) : String(Math.round(v))) + ' ms';
  }
  function tone(v, warn, bad, low) {
    if (v === null) return '';
    return low
      ? v <= bad
        ? 'bad'
        : v <= warn
          ? 'warn'
          : 'ok'
      : v >= bad
        ? 'bad'
        : v >= warn
          ? 'warn'
          : 'ok';
  }
  function worst() {
    var rank = { ok: 0, '': 0, warn: 1, bad: 2 },
      w = '';
    for (var i = 0; i < arguments.length; i++) if (rank[arguments[i]] > rank[w]) w = arguments[i];
    return w;
  }
  function st(t) {
    return t === 'bad' ? 'bad' : t === 'warn' ? 'warn' : 'ok';
  }
  var DOMAIN_NODE = { wifi: 'conn', local: 'gw', vpn: 'vpn', dns: 'net', device: 'dev' };

  /* A device's experience score at one moment: how well the path from the computer to the app is doing, from the same figures the ribbon shows.
   * Each part says what it saw and how much of its share it earned; a part with no data is left out and the score is the share of what could
   * have been earned. Connection 20, gateway 25, VPN 15, DNS 15, the device itself 10, the apps 30. */
  function low(v, good, bad) {
    return v <= good ? 1 : v >= bad ? 0 : 1 - (v - good) / (bad - good);
  } // lower is better
  function high(v, good, bad) {
    return v >= good ? 1 : v <= bad ? 0 : (v - bad) / (good - bad);
  } // higher is better
  function score(s, near) {
    var parts = [];
    function add(label, possible, frac, note) {
      parts.push({
        label: label,
        possible: possible,
        earned: Math.round(possible * frac * 10) / 10,
        note: note,
      });
    }
    if (s.net === 'none') add('Connection', 20, 0, 'No network connection.');
    else if (s.net === 'wifi' && n(s.q) !== null)
      add('Connection', 20, high(s.q, 70, 25), 'Wi-Fi signal ' + Math.round(s.q) + '%.');
    else if (s.net)
      add('Connection', 20, 1, (s.net === 'ethernet' ? 'Cable' : s.net) + ' connection.');
    if (n(s.gw) !== null || n(s.gwloss) !== null)
      add(
        'Gateway',
        25,
        Math.min(
          n(s.gw) === null ? 1 : low(s.gw, 5, 150),
          n(s.gwloss) === null ? 1 : low(s.gwloss, 0, 10),
        ),
        (n(s.gw) !== null ? ms(s.gw) : 'no latency') +
          (n(s.gwloss) ? ', ' + Math.round(s.gwloss) + '% loss' : '') +
          ' to the local router.',
      );
    if (s.vpn && (n(s.vgw) !== null || n(s.vloss) !== null))
      add(
        'VPN',
        15,
        Math.min(
          n(s.vgw) === null ? 1 : low(s.vgw, 40, 300),
          n(s.vloss) === null ? 1 : low(s.vloss, 0, 10),
        ),
        (n(s.vgw) !== null ? ms(s.vgw) : 'no latency') +
          (n(s.vloss) ? ', ' + Math.round(s.vloss) + '% loss' : '') +
          ' to the VPN gateway.',
      );
    if (n(s.dns) !== null)
      add('DNS', 15, low(s.dns, 40, 400), 'Names resolve in ' + ms(s.dns) + '.');
    if (n(s.cpu) !== null || n(s.mem) !== null)
      add(
        'Device',
        10,
        Math.min(
          n(s.cpu) === null ? 1 : low(s.cpu, 70, 98),
          n(s.mem) === null ? 1 : low(s.mem, 70, 98),
        ),
        (n(s.cpu) !== null ? 'CPU ' + Math.round(s.cpu) + '%' : '') +
          (n(s.cpu) !== null && n(s.mem) !== null ? ', ' : '') +
          (n(s.mem) !== null ? 'memory ' + Math.round(s.mem) + '%' : '') +
          '.',
      );
    if (near.length) {
      var okMs = near
        .filter(function (r) {
          return r.ok && r.ms !== null;
        })
        .map(function (r) {
          return r.ms;
        })
        .sort(function (a, b) {
          return a - b;
        });
      var share =
          near.filter(function (r) {
            return r.ok;
          }).length / near.length,
        med = okMs.length ? okMs[Math.floor(okMs.length / 2)] : null;
      add(
        'Apps',
        30,
        0.7 * share + 0.3 * (med === null ? 0 : low(med, 800, 5000)),
        Math.round(share * 100) +
          '% of ' +
          near.length +
          ' test' +
          (near.length === 1 ? '' : 's') +
          ' passing' +
          (med !== null ? ', typically ' + ms(med) : '') +
          '.',
      );
    }
    var earned = 0,
      possible = 0;
    parts.forEach(function (p) {
      earned += p.earned;
      possible += p.possible;
    });
    var v = possible ? Math.round((100 * earned) / possible) : null;
    return {
      value: v,
      rating: v === null ? 'off' : v >= 85 ? 'good' : v >= 60 ? 'ok' : 'poor',
      parts: parts,
    };
  }

  function nearOf(s, ctx) {
    return (ctx.results || []).filter(function (r) {
      return Math.abs(r.t - s.t) <= ctx.window;
    });
  }

  function build(s, ctx) {
    var nodes = [],
      links = [],
      dom = s.dom ? DOMAIN_NODE[s.dom] : null,
      flagged = false;
    function add(id, node, linkLabel) {
      if (dom === id) {
        node.state = 'bad';
        node.badge = '!';
        flagged = true;
      }
      node.id = id;
      nodes.push(node);
      if (nodes.length > 1) links.push({ label: linkLabel || '' });
    }

    // the computer
    var cpuT = tone(n(s.cpu), 85, 95),
      memT = tone(n(s.mem), 85, 95);
    var dev = {
      icon: 'laptop',
      title: ctx.hostname,
      sub: ctx.os || 'this device',
      state: st(worst(cpuT, memT)),
      metrics: [],
      detail: [],
    };
    if (n(s.cpu) !== null) dev.metrics.push({ k: 'CPU', v: Math.round(s.cpu) + '%', tone: cpuT });
    if (n(s.mem) !== null)
      dev.metrics.push({ k: 'Memory', v: Math.round(s.mem) + '%', tone: memT });
    if (n(s.bat) !== null) dev.detail.push(['Battery', Math.round(s.bat) + '%']);
    add('dev', dev);

    // the way out of the building: Wi-Fi or a cable
    if (s.net === 'none') {
      add('conn', {
        icon: 'unknown',
        title: 'No connection',
        sub: s.iface || '',
        state: 'bad',
        metrics: [],
        detail: [],
      });
    } else if (s.net === 'wifi') {
      var q = n(s.q),
        qt = q === null ? '' : tone(q, 55, 30, true);
      var c = {
        icon: 'wifi',
        title: s.ssid || 'Wi-Fi',
        sub: [s.band, s.ch ? 'channel ' + s.ch : ''].filter(Boolean).join(' · '),
        state: st(qt),
        metrics: [],
        detail: [],
      };
      if (q !== null) c.metrics.push({ k: 'Signal', v: Math.round(q) + '%', tone: qt });
      if (n(s.link)) c.metrics.push({ k: 'Link', v: Math.round(s.link) + ' Mbit/s', tone: '' });
      if (n(s.rssi) !== null) c.detail.push(['Signal strength', Math.round(s.rssi) + ' dBm']);
      if (s.iface) c.detail.push(['Interface', s.iface]);
      add('conn', c);
    } else {
      var e = {
        icon: s.net === 'cellular' ? 'wifi' : 'cable',
        title: s.net === 'ethernet' ? 'Cable' : s.net || 'Network',
        sub: s.iface || '',
        state: 'ok',
        metrics: [],
        detail: [],
      };
      if (n(s.link)) e.metrics.push({ k: 'Link', v: Math.round(s.link) + ' Mbit/s', tone: '' });
      add('conn', e);
    }

    // the gateway (the router on the local network)
    var gw = n(s.gw),
      gl = n(s.gwloss),
      gt = worst(tone(gw, 40, 120), tone(gl, 1, 5));
    var g = {
      icon: 'gateway',
      title: s.gwip || 'Gateway',
      sub: s.probe === 'tcp' ? 'timed over TCP' : 'local router',
      state: gw === null && gl === null ? 'off' : st(gt),
      metrics: [],
      detail: [],
    };
    if (gw !== null) g.metrics.push({ k: 'Latency', v: ms(gw), tone: tone(gw, 40, 120) });
    if (gl !== null) g.metrics.push({ k: 'Loss', v: Math.round(gl) + '%', tone: tone(gl, 1, 5) });
    add('gw', g, ms(gw));

    // a VPN, when there is one
    if (s.vpn) {
      var vg = n(s.vgw),
        vl = n(s.vloss),
        vt = worst(tone(vg, 80, 250), tone(vl, 1, 5));
      var v = {
        icon: 'vpn',
        title: 'VPN',
        sub: s.vgwip || s.vpniface || 'tunnel',
        state: vg === null && vl === null ? 'ok' : st(vt),
        metrics: [],
        detail: [],
      };
      if (vg !== null) v.metrics.push({ k: 'Latency', v: ms(vg), tone: tone(vg, 80, 250) });
      if (vl !== null) v.metrics.push({ k: 'Loss', v: Math.round(vl) + '%', tone: tone(vl, 1, 5) });
      if (s.vpniface) v.detail.push(['Interface', s.vpniface]);
      add('vpn', v, vg !== null ? ms(vg) : '');
    }

    // the internet: who carries the traffic, and how quickly names resolve
    var dns = n(s.dns),
      dt = tone(dns, 100, 300);
    var net = {
      icon: 'isp',
      title: s.isp || 'Internet',
      sub: s.asn ? 'AS' + s.asn : s.pub || '',
      state: dns === null && !s.isp ? 'off' : st(dt),
      metrics: [],
      detail: [],
    };
    if (dns !== null) net.metrics.push({ k: 'DNS lookup', v: ms(dns), tone: dt });
    if (s.pub) net.detail.push(['Public address', s.pub]);
    add('net', net);

    // the apps people use: what the tests saw around this time
    var near = nearOf(s, ctx);
    var app;
    if (!near.length)
      app = {
        icon: 'app',
        title: 'Apps',
        sub: 'no test around this time',
        state: 'off',
        metrics: [],
        detail: [],
      };
    else {
      var fails = near.filter(function (r) {
          return !r.ok;
        }),
        oks = near
          .filter(function (r) {
            return r.ok && r.ms !== null;
          })
          .map(function (r) {
            return r.ms;
          })
          .sort(function (a, b) {
            return a - b;
          });
      var names = {};
      near.forEach(function (r) {
        names[r.test] = 1;
      });
      var med = oks.length ? oks[Math.floor(oks.length / 2)] : null;
      app = {
        icon: 'app',
        title:
          Object.keys(names).length === 1
            ? Object.keys(names)[0]
            : Object.keys(names).length + ' apps',
        sub: near.length - fails.length + ' of ' + near.length + ' passing',
        state: fails.length === 0 ? 'ok' : fails.length === near.length ? 'bad' : 'warn',
        metrics: [],
        detail: [],
      };
      if (med !== null)
        app.metrics.push({ k: 'Response', v: ms(med), tone: tone(med, 1500, 4000) });
      fails.slice(0, 3).forEach(function (r) {
        app.detail.push([r.test, r.err || 'failed']);
      });
    }
    add('app', app, near.length ? '' : '');

    // links take the colour of what is downstream; a bad node breaks the link into it
    for (var i = 0; i < links.length; i++)
      links[i].state =
        nodes[i + 1].state === 'bad'
          ? 'bad'
          : nodes[i + 1].state === 'warn'
            ? 'warn'
            : nodes[i + 1].state === 'off'
              ? 'off'
              : 'ok';
    var spec = {
      nodes: nodes,
      links: links,
      score: score(s, near),
      caption: 'The path from this computer to the apps',
    };
    if (s.diag) spec.note = (s.dom && DOMAIN_NODE[s.dom] ? '' : '') + s.diag;
    else if (
      !flagged &&
      nodes.every(function (x) {
        return x.state === 'ok' || x.state === 'off';
      })
    )
      spec.note = 'Every stretch of the path looks healthy at this moment.';
    return spec;
  }

  /* Draws the path ribbon and the lanes for one set of data. Called again, on the same element, when another stretch of time is chosen. */
  function paint(root, data) {
    var ribbon = root.querySelector('.pr-host'),
      lanes = root.querySelector('.ln-host');
    if (!ribbon || !lanes || !window.PathRibbon || !window.Lanes) return;
    // a fresh element each time, so the listeners of the lanes drawn before do not pile up
    var fresh = lanes.cloneNode(false);
    lanes.replaceWith(fresh);
    lanes = fresh;
    var samples = data.samples || [];
    var bySample = {};
    samples.forEach(function (s) {
      bySample[s.t] = s;
    });
    var ctx = {
      hostname: data.hostname,
      os: data.os,
      results: data.results || [],
      window: Math.max(data.binMs || 120000, 15 * 60000),
    };
    root.__draw = function (t) {
      var s = bySample[t] || samples[samples.length - 1];
      if (s) window.PathRibbon.mount(ribbon, build(s, ctx));
    };
    var exp = {
      id: 'exp',
      label: 'Experience score',
      fmt: 'pct',
      color: 'var(--s1)',
      max: 100,
      low: true,
      warn: 85,
      bad: 60,
      pts: samples.map(function (s) {
        return [s.t, score(s, nearOf(s, ctx)).value];
      }),
    };
    var spec = Object.assign({}, data.lanes, { lanes: [exp].concat(data.lanes.lanes) });
    window.Lanes.mount(lanes, spec);
  }

  function init() {
    document.querySelectorAll('.epv[data-spec]').forEach(function (root) {
      if (root.__epv) return;
      root.__epv = true;
      var data;
      try {
        data = JSON.parse(root.getAttribute('data-spec'));
      } catch (e) {
        return;
      }
      var pending = null;
      root.addEventListener('lanes-scrub', function (e) {
        var t = e.detail.t;
        if (pending) cancelAnimationFrame(pending);
        pending = requestAnimationFrame(function () {
          if (root.__draw) root.__draw(t);
          var lbl = document.querySelector('.epv-when');
          if (lbl) lbl.textContent = e.detail.live ? 'right now' : new Date(t).toLocaleString();
        });
      });
      paint(root, data);
      initRange(root, paint);
    });
  }

  /* The range controls above the charts: presets, earlier/later, and dragging across a lane. Each asks the server for the data of the new
   * window and redraws in place; the address follows, so a reload or a shared link shows the same stretch of time. */
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function stamp(ms) {
    var d = new Date(ms);
    function p(x) {
      return x < 10 ? '0' + x : '' + x;
    }
    return (
      MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + p(d.getHours()) + ':' + p(d.getMinutes())
    );
  }
  function initRange(root, paintFn) {
    var bar = document.querySelector('.epv-range');
    if (!bar || !root.getAttribute('data-device')) return;
    var id = root.getAttribute('data-device');
    var win = bar.querySelector('.epv-window');
    var busy = false;
    function label(from, to) {
      if (win) win.textContent = stamp(from) + ' to ' + stamp(to);
    }
    label(Number(bar.getAttribute('data-from')), Number(bar.getAttribute('data-to')));

    function load(query, pushUrl) {
      if (busy) return;
      busy = true;
      root.classList.add('loading');
      fetch('/endpoints/' + id + '/view?' + query, { credentials: 'same-origin' })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (j) {
          var w = j.window,
            e = j.epv;
          var data = {
            hostname: e.hostname,
            os: e.os,
            binMs: e.binMs,
            samples: e.samples,
            results: e.results,
            lanes: e.lanes,
          };
          paintFn(root, data);
          bar.setAttribute('data-from', w.from);
          bar.setAttribute('data-to', w.to);
          label(w.from, w.to);
          bar.querySelectorAll('[data-range]').forEach(function (a) {
            a.classList.toggle('on', a.getAttribute('data-range') === w.preset);
          });
          var reset = bar.querySelector('[data-reset]');
          if (reset) reset.hidden = w.preset === '24h';
          var span = w.to - w.from,
            atNow = Date.now() - w.to < 3 * 60e3;
          var prev = bar.querySelector('[data-shift="-1"]'),
            next = bar.querySelector('[data-shift="1"]');
          if (prev)
            prev.setAttribute(
              'href',
              '/endpoints/' + id + '?from=' + (w.from - span) + '&to=' + (w.to - span),
            );
          if (next) {
            next.hidden = atNow;
            next.setAttribute(
              'href',
              '/endpoints/' + id + '?from=' + (w.from + span) + '&to=' + (w.to + span),
            );
          } else if (!atNow && prev) {
            var a = document.createElement('a');
            a.className = 'btn sm';
            a.setAttribute('data-shift', '1');
            a.textContent = 'Later \u2192';
            a.setAttribute(
              'href',
              '/endpoints/' + id + '?from=' + (w.from + span) + '&to=' + (w.to + span),
            );
            prev.parentNode.appendChild(document.createTextNode(' '));
            prev.parentNode.appendChild(a);
          }
          if (pushUrl) {
            try {
              history.replaceState(
                null,
                '',
                w.preset ? '?range=' + w.preset : '?from=' + w.from + '&to=' + w.to,
              );
            } catch (x) {}
          }
        })
        .catch(function () {
          if (win) win.textContent = 'Could not load that stretch of time.';
        })
        .then(function () {
          busy = false;
          root.classList.remove('loading');
        });
    }

    bar.addEventListener('click', function (ev) {
      var a = ev.target.closest && ev.target.closest('a[href]');
      if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey) return;
      ev.preventDefault();
      load(a.getAttribute('href').split('?')[1] || '', true);
    });
    root.addEventListener('lanes-zoom', function (ev) {
      load('from=' + ev.detail.from + '&to=' + ev.detail.to, true);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
