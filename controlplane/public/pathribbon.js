/* The path ribbon: one picture of a connection, from the starting point to the thing being reached.
 *
 * Used for the hops of a traceroute or network path, for the proxy path, and for an endpoint device (computer, Wi-Fi, gateway, VPN,
 * internet, app). A spec says what to draw; the same code draws every one of them, so they look and behave alike:
 *
 *   spec = {
 *     nodes: [{ icon, title, sub, state: 'ok'|'warn'|'bad'|'off', metrics: [{ k, v, tone }], detail: [[k, v], ...],
 *              branches: [{ title, sub, share, state, text }] }],   // optional: the routers that answered at a hop when several paths were probed
 *     links: [{ state, label }]            // between node i and i+1 (nodes.length - 1 of them); label e.g. "+12 ms"
 *     bands: [{ from, to, label, sub }]    // who owns a stretch of nodes (an ISP, "your network"), drawn underneath
 *     profile: [{ label, ms, delta, state }]  // optional: latency added at each hop, drawn as a staircase
 *     note: 'text'                          // optional: the one thing worth reading first
 *   }
 *
 * Healthy links carry a moving dot pattern; a link where loss starts is drawn broken. Click or press Enter on a node to open its detail.
 * Nothing here loads from anywhere else; the icons are inline. Motion stops for people who ask their system for less of it.
 */
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var ICONS = {
    agent:
      '<circle cx="12" cy="12" r="2.2"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2"/>',
    laptop:
      '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 19h18M9 15v4M15 15v4"/>',
    wifi: '<path d="M2.5 9a14 14 0 0 1 19 0M5.5 12.5a9.5 9.5 0 0 1 13 0M8.6 16a5 5 0 0 1 6.8 0"/><circle cx="12" cy="19" r="1" fill="currentColor"/>',
    cable:
      '<rect x="8" y="3" width="8" height="7" rx="1"/><path d="M10 10v3h4v-3M12 13v8M10 6.5h.01M14 6.5h.01"/>',
    gateway:
      '<rect x="3" y="12" width="18" height="7" rx="1.5"/><path d="M7 15.5h.01M11 15.5h.01M7 12V8M17 12V8M5 6.5a3 3 0 0 1 4 0M15 6.5a3 3 0 0 1 4 0"/>',
    vpn: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9.5 12l2 2 3.5-4"/>',
    proxy: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
    router:
      '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v9M7.5 12h9M12 7.5l-1.8 1.8M12 7.5l1.8 1.8M12 16.5l-1.8-1.8M12 16.5l1.8-1.8M7.5 12l1.8-1.8M7.5 12l1.8 1.8M16.5 12l-1.8-1.8M16.5 12l-1.8 1.8"/>',
    isp: '<path d="M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 9.5 4.25 4.25 0 0 1 17 18z"/>',
    server:
      '<rect x="4" y="4" width="16" height="6" rx="1.2"/><rect x="4" y="14" width="16" height="6" rx="1.2"/><path d="M8 7h.01M8 17h.01"/>',
    globe:
      '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.6 3.7 5.4 3.7 8.5S14.5 17.9 12 20.5M12 3.5C9.5 6.1 8.3 8.9 8.3 12s1.2 5.9 3.7 8.5"/>',
    app: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 9.5h16M7 7.3h.01M9.5 7.3h.01"/>',
    unknown:
      '<circle cx="12" cy="12" r="8.5" stroke-dasharray="2.5 3"/><path d="M9.8 9.6a2.3 2.3 0 1 1 3.3 2.1c-.7.4-1.1.9-1.1 1.7M12 16.6h.01"/>',
  };
  function icon(name) {
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', '26');
    s.setAttribute('height', '26');
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '1.6');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[name] || ICONS.router;
    return s;
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function render(root, spec) {
    var nodes = spec.nodes || [],
      links = spec.links || [];
    root.textContent = '';
    root.classList.add('pr');
    root.style.setProperty('--pr-n', String(nodes.length));
    if (spec.score && spec.score.value !== null && spec.score.value !== undefined) {
      var sc = el('details', 'pr-score s-' + spec.score.rating);
      var sm = el('summary');
      sm.appendChild(el('b', 'n', String(spec.score.value)));
      sm.appendChild(el('span', 'u', '/100'));
      sm.appendChild(el('span', 'bar'));
      sm.lastChild.appendChild(el('i'));
      sm.lastChild.firstChild.style.width = spec.score.value + '%';
      sm.appendChild(el('span', 'l', 'Experience score'));
      sc.appendChild(sm);
      var tb = el('table');
      (spec.score.parts || []).forEach(function (p) {
        var tr = el('tr');
        tr.appendChild(el('td', null, p.label));
        tr.appendChild(el('td', 'n', p.earned + ' / ' + p.possible));
        tr.appendChild(el('td', 'mut', p.note));
        tb.appendChild(tr);
      });
      sc.appendChild(tb);
      if (root.__prScoreOpen) sc.open = true;
      sc.addEventListener('toggle', function () {
        root.__prScoreOpen = sc.open;
      });
      root.appendChild(sc);
    }
    if (spec.note) {
      var note = el('div', 'pr-note');
      note.textContent = spec.note;
      root.appendChild(note);
    }
    if (spec.caption) root.appendChild(el('div', 'pr-caption', spec.caption));
    if (spec.graph) {
      // traffic takes more than one route: a graph of the routers and the links between them
      drawGraph(root, spec.graph);
      return root;
    }
    var scroller = el('div', 'pr-scroll');
    var track = el('div', 'pr-track');
    var detail = el('div', 'pr-detail');
    detail.hidden = true;
    detail.setAttribute('role', 'region');
    detail.setAttribute('aria-live', 'polite');
    var open =
      typeof root.__prOpen === 'number' && root.__prOpen < nodes.length ? root.__prOpen : -1;
    function show(i) {
      open = i;
      root.__prOpen = i;
      track.querySelectorAll('.pr-node.on').forEach(function (b) {
        b.classList.remove('on');
      });
      if (i < 0) {
        detail.hidden = true;
        return;
      }
      var n = nodes[i];
      track.querySelectorAll('.pr-node')[i].classList.add('on');
      detail.textContent = '';
      detail.appendChild(el('b', null, n.title || ''));
      if (n.sub) detail.appendChild(el('span', 'mut', '  ' + n.sub));
      var dl = el('dl');
      (n.detail || [])
        .concat(
          (n.metrics || []).map(function (m) {
            return [m.k, m.v];
          }),
        )
        .forEach(function (kv) {
          dl.appendChild(el('dt', null, kv[0]));
          dl.appendChild(el('dd', null, kv[1]));
        });
      detail.appendChild(dl);
      detail.hidden = false;
    }

    nodes.forEach(function (n, i) {
      var cell = el('div', 'pr-cell');
      var btn = el('button', 'pr-node s-' + (n.state || 'off'));
      btn.type = 'button';
      btn.setAttribute(
        'aria-label',
        (n.title || '') +
          (n.sub ? ', ' + n.sub : '') +
          (n.state === 'bad' ? ', problem' : n.state === 'warn' ? ', degraded' : ''),
      );
      btn.appendChild(icon(n.icon));
      if (n.badge) btn.appendChild(el('i', 'pr-badge', n.badge));
      var title = el('div', 'pr-title', n.title);
      title.title = n.title || '';
      var sub = el('div', 'pr-sub', n.sub || '');
      sub.title = n.sub || '';
      var mx = el('div', 'pr-metrics');
      (n.metrics || []).forEach(function (m) {
        var row = el('div', 'pr-m');
        row.appendChild(el('span', 'k', m.k));
        row.appendChild(el('b', 'v ' + (m.tone || ''), m.v));
        mx.appendChild(row);
      });
      cell.appendChild(btn);
      cell.appendChild(title);
      cell.appendChild(sub);
      cell.appendChild(mx);
      if (n.branches && n.branches.length) {
        // several routers answered at this hop: one chip each, with the share of the probed paths that went through it
        var br = el('div', 'pr-br');
        br.setAttribute('role', 'list');
        br.setAttribute('aria-label', 'Routers that answered at this hop');
        br.appendChild(el('div', 'pr-brh', 'same hop, ' + n.branches.length + ' nodes'));
        n.branches.forEach(function (b) {
          var chip = el('div', 'pr-chip s-' + (b.state || 'ok'));
          chip.setAttribute('role', 'listitem');
          chip.title = b.sub + ' · ' + b.share + (b.text ? ' · ' + b.text : '');
          chip.appendChild(el('i', 'pr-dot'));
          chip.appendChild(el('b', null, b.title));
          chip.appendChild(el('span', 'sh', b.share));
          br.appendChild(chip);
        });
        cell.appendChild(br);
      }
      if (i < nodes.length - 1) {
        var l = links[i] || {};
        var link = el('div', 'pr-link s-' + (l.state || nodes[i + 1].state || 'ok'));
        link.appendChild(el('span', 'pr-bar'));
        if (l.label) link.appendChild(el('span', 'pr-lab', l.label));
        if ((l.state || '') === 'bad') link.appendChild(el('span', 'pr-x', '×'));
        cell.appendChild(link);
      }
      btn.addEventListener('click', function () {
        show(open === i ? -1 : i);
      });
      track.appendChild(cell);
    });
    scroller.appendChild(track);
    if (open >= 0) show(open);

    if ((spec.bands || []).length) {
      var bands = el('div', 'pr-bands');
      (spec.bands || []).forEach(function (b, k) {
        var d = el('div', 'pr-band b' + (k % 6));
        d.style.gridColumn = b.from + 1 + ' / ' + (b.to + 2);
        d.appendChild(el('b', null, b.label));
        if (b.sub) d.appendChild(el('span', null, b.sub));
        d.title = b.label + (b.sub ? ' · ' + b.sub : '');
        bands.appendChild(d);
      });
      scroller.appendChild(bands);
    }
    if ((spec.profile || []).length > 2) scroller.appendChild(profile(spec.profile)); // inside the scroller, so it lines up with the nodes above it
    root.appendChild(scroller);
    root.appendChild(detail);
    fit(root, nodes.length);
    return root;
  }

  /* A path that forks. The same picture as a single path (the same nodes, owners and numbers), but a position that several routers answered
   * at is a column of them side by side, and the links between neighbouring columns are the hops routes really took: they split where the
   * traffic splits and join where it comes back together. A link is as thick as the share of the traffic that used it, a branch that
   * stops short is red, and pointing at a router lights the routes through it and dims the rest. Click or press Enter for its detail. */
  function svgEl(tag, attrs, parent) {
    var e = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) {
      e.setAttribute(k, attrs[k]);
    });
    if (parent) parent.appendChild(e);
    return e;
  }
  function drawGraph(root, g) {
    var n = g.cols.length;
    root.style.setProperty('--pr-n', String(n));
    var scroller = el('div', 'pr-scroll');
    var wrap = el('div', 'pf');
    var heads = el('div', 'pf-heads');
    var body = el('div', 'pf-body');
    var svg = svgEl('svg', { class: 'pf-links', 'aria-hidden': 'true' });
    body.appendChild(svg);
    var detail = el('div', 'pr-detail');
    detail.hidden = true;
    detail.setAttribute('role', 'region');
    detail.setAttribute('aria-live', 'polite');
    var open = null,
      btns = {},
      cells = [];
    function light(routes) {
      wrap.classList.toggle('dim', !!routes);
      cells.concat(edgeEls).forEach(function (x) {
        var on =
          !!routes &&
          x.routes.some(function (r) {
            return routes.indexOf(r) >= 0;
          });
        x.el.classList.toggle('hl', on);
      });
    }
    function show(nd) {
      var same = open === nd.id;
      open = root.__pfOpen = same ? null : nd.id;
      Object.keys(btns).forEach(function (id) {
        btns[id].classList.toggle('on', id === open);
      });
      if (same) {
        detail.hidden = true;
        return;
      }
      detail.textContent = '';
      detail.appendChild(el('b', null, nd.title));
      if (nd.sub) detail.appendChild(el('span', 'mut', '  ' + nd.sub));
      var dl = el('dl');
      nd.detail
        .concat(
          nd.metrics.map(function (m) {
            return [m.k, m.v];
          }),
        )
        .forEach(function (kv) {
          dl.appendChild(el('dt', null, kv[0]));
          dl.appendChild(el('dd', null, kv[1]));
        });
      detail.appendChild(dl);
      detail.hidden = false;
    }
    var colNodes = g.cols.map(function (_, ci) {
      return g.nodes
        .filter(function (nd) {
          return nd.col === ci;
        })
        .sort(function (a, b) {
          return a.row - b.row;
        });
    });
    g.cols.forEach(function (label, ci) {
      heads.appendChild(el('div', 'pf-h', label));
      var nodes = colNodes[ci];
      var multi = nodes.length > 1;
      var col = el('div', 'pf-col' + (multi ? ' multi' : ''));
      nodes.forEach(function (nd) {
        var cell = el('div', 'pr-cell pf-cell');
        var btn = el('button', 'pr-node s-' + (nd.state || 'off'));
        btn.type = 'button';
        btn.setAttribute(
          'aria-label',
          nd.title +
            ', ' +
            nd.sub +
            (nd.state === 'bad' ? ', traffic stops here' : '') +
            ', ' +
            nd.count +
            ' of ' +
            g.total +
            ' ' +
            g.unit,
        );
        btn.appendChild(icon(nd.icon));
        if (nd.state === 'bad') btn.appendChild(el('i', 'pr-badge', '!'));
        var title = el('div', 'pr-title', nd.title);
        title.title =
          nd.title + ' · ' + nd.sub + ' · ' + nd.count + ' of ' + g.total + ' ' + g.unit;
        cell.appendChild(btn);
        cell.appendChild(title);
        // a column of several routers keeps just the name: the links already say how much goes where, and the rest is in the detail
        if (!multi) {
          var sub = el('div', 'pr-sub', nd.sub);
          sub.title = nd.sub;
          cell.appendChild(sub);
          var mx = el('div', 'pr-metrics');
          nd.metrics.forEach(function (m) {
            var row = el('div', 'pr-m');
            row.appendChild(el('span', 'k', m.k));
            row.appendChild(el('b', 'v ' + (m.tone || ''), m.v));
            mx.appendChild(row);
          });
          cell.appendChild(mx);
        }
        btns[nd.id] = btn;
        cells.push({ el: cell, routes: nd.routes });
        btn.addEventListener('click', function () {
          show(nd);
        });
        cell.addEventListener('mouseenter', function () {
          light(nd.routes);
        });
        cell.addEventListener('mouseleave', function () {
          light(null);
        });
        btn.addEventListener('focus', function () {
          light(nd.routes);
        });
        btn.addEventListener('blur', function () {
          light(null);
        });
        col.appendChild(cell);
      });
      body.appendChild(col);
    });
    wrap.appendChild(heads);
    wrap.appendChild(body);
    scroller.appendChild(wrap);

    // who owns each stretch: a column whose routers share one owner takes it, one that nothing answered in belongs to the stretch it is in
    var owners = [],
      subs = [];
    colNodes.forEach(function (nodes) {
      var set = {};
      nodes.forEach(function (nd) {
        if (nd.owner) set[nd.owner] = nd.ownerSub || '';
      });
      var keys = Object.keys(set);
      owners.push(keys.length === 1 ? keys[0] : keys.length ? '' : null);
      subs.push(keys.length === 1 ? set[keys[0]] : '');
    });
    var prev = null;
    var resolved = owners.map(function (o) {
      if (o === null) return prev;
      prev = o || null;
      return o || null;
    });
    var bands = el('div', 'pr-bands');
    var any = false,
      from = 0;
    for (var i = 1; i <= resolved.length; i++) {
      if (i === resolved.length || resolved[i] !== resolved[from]) {
        if (resolved[from]) {
          var d = el('div', 'pr-band b' + (any ? 1 : 0));
          d.style.gridColumn = from + 1 + ' / ' + (i + 1);
          d.appendChild(el('b', null, resolved[from]));
          if (subs[from]) d.appendChild(el('span', null, subs[from]));
          d.title = resolved[from];
          bands.appendChild(d);
          any = true;
        }
        from = i;
      }
    }
    if (any) scroller.appendChild(bands);
    root.appendChild(scroller);
    root.appendChild(detail);
    // drawn again for a newer run: the router whose detail was open stays open
    g.nodes
      .filter(function (nd) {
        return nd.id === root.__pfOpen;
      })
      .forEach(show);

    // the links are drawn once the nodes have a place on the page, and again whenever they move
    var outs = {},
      ins = {},
      edgeEls = [];
    g.edges.forEach(function (e) {
      outs[e.from] = (outs[e.from] || 0) + 1;
      ins[e.to] = (ins[e.to] || 0) + 1;
    });
    function links() {
      var o = body.getBoundingClientRect();
      if (!o.width) return;
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      edgeEls = [];
      svg.setAttribute('width', o.width);
      svg.setAttribute('height', o.height);
      var centre = function (id) {
        var r = btns[id].getBoundingClientRect();
        return { x: r.left + r.width / 2 - o.left, y: r.top + r.height / 2 - o.top };
      };
      g.edges
        .slice()
        .sort(function (a, b) {
          return b.count - a.count;
        })
        .forEach(function (e) {
          var a = centre(e.from),
            b = centre(e.to),
            mx = (a.x + b.x) / 2;
          var path = svgEl(
            'path',
            {
              d:
                'M' +
                a.x +
                ',' +
                a.y +
                ' C' +
                mx +
                ',' +
                a.y +
                ' ' +
                mx +
                ',' +
                b.y +
                ' ' +
                b.x +
                ',' +
                b.y,
              class: 'pf-e s-' + e.state,
              'stroke-width': (2 + 7 * (e.count / g.total)).toFixed(1),
            },
            svg,
          );
          var tip = svgEl('title', {}, path);
          tip.textContent = e.count + ' of ' + g.total + ' ' + g.unit + ' take this link';
          edgeEls.push({ el: path, routes: e.routes });
          if (outs[e.from] > 1 || ins[e.to] > 1) {
            var t = svgEl(
              'text',
              { x: mx, y: (a.y + b.y) / 2 - 6, class: 'pf-cnt', 'text-anchor': 'middle' },
              svg,
            );
            t.textContent = String(e.count);
          }
        });
    }
    requestAnimationFrame(links);
    if (window.ResizeObserver) {
      new ResizeObserver(links).observe(body);
    } else window.addEventListener('resize', links);
    fit(root, n);

    root.appendChild(
      el(
        'div',
        'pg-key',
        'The path forks: a link is as thick as the share of the ' +
          g.unit +
          ' that took it. Point at a router to light the routes through it; red is traffic that stops short while other routes arrive; amber is the last router to answer when none does.',
      ),
    );
    var d2 = el('details', 'adv');
    d2.appendChild(
      el('summary', null, g.routes.length + ' routes, with how many ' + g.unit + ' took each'),
    );
    var ul = el('ul', 'pg-routes');
    g.routes.forEach(function (rt) {
      var li = el('li', rt.reached ? '' : 'bad');
      li.appendChild(el('b', null, rt.count + ' of ' + g.total));
      li.appendChild(el('span', 'mono', rt.via || 'no router answered'));
      if (!rt.reached) li.appendChild(el('span', 'badge bad', 'does not arrive'));
      ul.appendChild(li);
    });
    d2.appendChild(ul);
    root.appendChild(d2);
  }

  /* Latency at each hop as a staircase: the height is how long the packet had taken by then, the bright part is what that hop added. */
  function profile(rows) {
    var wrap = el('div', 'pr-prof');
    var H = 74,
      W = 100,
      n = rows.length,
      bw = W / n;
    var max = Math.max.apply(
      null,
      rows
        .map(function (r) {
          return r.ms || 0;
        })
        .concat([1]),
    );
    var maxDelta = Math.max.apply(
      null,
      rows
        .map(function (r) {
          return r.delta || 0;
        })
        .concat([0]),
    );
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('class', 'pr-prof-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Latency added at each hop');
    rows.forEach(function (r, i) {
      if (r.ms === null || r.ms === undefined) return;
      var h = Math.max(1, (r.ms / max) * (H - 6)),
        d = Math.max(0, Math.min(r.delta || 0, r.ms)),
        dh = (d / max) * (H - 6);
      var x = i * bw + bw * 0.14,
        w = bw * 0.72;
      var base = document.createElementNS(NS, 'rect');
      base.setAttribute('x', x);
      base.setAttribute('width', w);
      base.setAttribute('y', H - h);
      base.setAttribute('height', h);
      base.setAttribute('class', 'pb');
      var add = document.createElementNS(NS, 'rect');
      add.setAttribute('x', x);
      add.setAttribute('width', w);
      add.setAttribute('y', H - h);
      add.setAttribute('height', Math.max(dh, d > 0 ? 1 : 0));
      add.setAttribute(
        'class',
        'pa' +
          (maxDelta > 0 && d === maxDelta && d >= 5 ? ' top' : '') +
          (r.state === 'bad' ? ' bad' : r.state === 'warn' ? ' warn' : ''),
      );
      var t = document.createElementNS(NS, 'title');
      t.textContent =
        (r.label || '') +
        ': ' +
        Math.round(r.ms) +
        ' ms' +
        (d ? ' (+' + Math.round(d) + ' ms)' : '');
      base.appendChild(t);
      svg.appendChild(base);
      svg.appendChild(add);
    });
    wrap.appendChild(el('div', 'pr-prof-h', 'Latency by hop'));
    wrap.appendChild(svg);
    var ax = el('div', 'pr-prof-ax');
    ax.appendChild(el('span', null, 'first hop'));
    ax.appendChild(el('span', null, 'destination'));
    wrap.appendChild(ax);
    var legend = el('div', 'pr-prof-lg');
    legend.innerHTML =
      '<i class="pb"></i>time so far <i class="pa"></i>added by this hop <i class="pa top"></i>the biggest step';
    wrap.appendChild(legend);
    return wrap;
  }

  /* Each node gets an equal share of the width, between 104px and 150px; narrower than that and the ribbon scrolls sideways. */
  function fit(root, n) {
    var apply = function () {
      var w = Math.max(104, Math.min(150, Math.floor((root.clientWidth - 6) / Math.max(1, n))));
      root.style.setProperty('--pr-w', w + 'px');
    };
    apply();
    if (window.ResizeObserver && !root.__prRO) {
      root.__prRO = new ResizeObserver(function () {
        apply();
      });
      root.__prRO.observe(root);
    }
  }

  function mount(root, spec) {
    return render(root, spec);
  }
  function init() {
    document.querySelectorAll('.pr[data-spec]').forEach(function (r) {
      var spec = r.getAttribute('data-spec');
      if (r.__pr === spec) return; // drawn already, and it still says the same
      r.__pr = spec;
      try {
        render(r, JSON.parse(spec));
      } catch (e) {
        /* the table below carries the same facts */
      }
    });
  }
  window.PathRibbon = { mount: mount, icons: Object.keys(ICONS), init: init };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  document.addEventListener('pulse:updated', init);
})();
