/* Zoom and pan for the world map: + and - buttons, drag to move, double-click to zoom in, Ctrl or Cmd with the wheel to zoom at the pointer (a plain wheel still scrolls the page).
 * A map with data-fit="x0,y0,x1,y1" (percent of the picture) opens zoomed to that area. Labels and markers keep their size while the land and lines scale. Without this script
 * the whole world is shown, which is complete, only less close. */
(function () {
  'use strict';
  function init(root) {
    var stage = root.querySelector('.wstage');
    if (!stage) return;
    var k = 1,
      tx = 0,
      ty = 0,
      drag = null,
      fitted = null; // the area the map was opened on, until the person moves it
    function size() {
      return { w: root.clientWidth, h: root.clientHeight };
    }
    function apply() {
      var s = size();
      k = Math.max(1, Math.min(14, k));
      tx = Math.min(0, Math.max(s.w - s.w * k, tx));
      ty = Math.min(0, Math.max(s.h - s.h * k, ty)); // the picture always covers the frame
      stage.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + k + ')';
      root.style.setProperty('--k', String(k));
      if (!pend) pend = requestAnimationFrame(declutter);
    }
    // place names must not lie on each other: each tries below, above, right and left of its marker, and stays hidden (its marker still
    // has a hover card) when none of those is free
    var pend = 0,
      SIDES = ['', 'lab-t', 'lab-r', 'lab-l'];
    function declutter() {
      pend = 0;
      var taken = [];
      root.querySelectorAll('.mk').forEach(function (m) {
        var r = m.getBoundingClientRect();
        taken.push(r);
      });
      root.querySelectorAll('.mk-lab').forEach(function (l) {
        var ok = false;
        l.style.visibility = '';
        for (var i = 0; i < SIDES.length && !ok; i++) {
          SIDES.forEach(function (c) {
            if (c) l.classList.remove(c);
          });
          if (SIDES[i]) l.classList.add(SIDES[i]);
          var r = l.getBoundingClientRect();
          ok = !taken.some(function (t) {
            return r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top;
          });
          if (ok) taken.push(r);
        }
        if (!ok) {
          SIDES.forEach(function (c) {
            if (c) l.classList.remove(c);
          });
          l.style.visibility = 'hidden';
        }
      });
    }
    function zoomAt(f, px, py) {
      fitted = null;
      var nk = Math.max(1, Math.min(14, k * f));
      f = nk / k;
      tx = px - (px - tx) * f;
      ty = py - (py - ty) * f;
      k = nk;
      apply();
    }
    function fit() {
      fitted = root.getAttribute('data-fit') || '';
      var f = fitted.split(',').map(Number);
      if (f.length !== 4 || f.some(isNaN)) {
        k = 1;
        tx = 0;
        ty = 0;
        return apply();
      }
      var s = size(),
        w = Math.max(8, f[2] - f[0]),
        h = Math.max(8, f[3] - f[1]);
      k = Math.max(1, Math.min(10, 100 / Math.max(w, h * 1)));
      tx = s.w / 2 - (k * ((f[0] + f[2]) / 2) * s.w) / 100;
      ty = s.h / 2 - (k * ((f[1] + f[3]) / 2) * s.h) / 100;
      apply();
    }
    var bar = document.createElement('div');
    bar.className = 'wz';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Map zoom');
    [
      [
        '+',
        'Zoom in',
        function () {
          var s = size();
          zoomAt(1.6, s.w / 2, s.h / 2);
        },
      ],
      [
        '−',
        'Zoom out',
        function () {
          var s = size();
          zoomAt(1 / 1.6, s.w / 2, s.h / 2);
        },
      ],
      ['↺', 'Show the agents', fit],
    ].forEach(function (b) {
      var e = document.createElement('button');
      e.type = 'button';
      e.textContent = b[0];
      e.title = b[1];
      e.setAttribute('aria-label', b[1]);
      e.addEventListener('click', b[2]);
      bar.appendChild(e);
    });
    root.appendChild(bar);
    root.addEventListener('pointerdown', function (e) {
      if (e.target.closest('.wz') || e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, tx: tx, ty: ty };
      fitted = null;
      root.setPointerCapture(e.pointerId);
      root.classList.add('drag');
    });
    root.addEventListener('pointermove', function (e) {
      if (!drag) return;
      tx = drag.tx + e.clientX - drag.x;
      ty = drag.ty + e.clientY - drag.y;
      apply();
    });
    function end() {
      drag = null;
      root.classList.remove('drag');
    }
    root.addEventListener('pointerup', end);
    root.addEventListener('pointercancel', end);
    root.addEventListener('dblclick', function (e) {
      if (e.target.closest('.wz')) return;
      var r = root.getBoundingClientRect();
      zoomAt(1.8, e.clientX - r.left, e.clientY - r.top);
    });
    root.addEventListener(
      'wheel',
      function (e) {
        if (!(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        var r = root.getBoundingClientRect();
        zoomAt(e.deltaY < 0 ? 1.25 : 0.8, e.clientX - r.left, e.clientY - r.top);
      },
      { passive: false },
    );
    if ('ResizeObserver' in window) new ResizeObserver(apply).observe(root);
    fit();
    // places came, went or changed their names: the names find their place again, and a map nobody has moved shows all of them
    document.addEventListener('pulse:updated', function () {
      if (fitted !== null && fitted !== (root.getAttribute('data-fit') || '')) fit();
      else apply();
    });
    // a place picked from the list beside the map: move to its marker, a little closer, and mark it
    root.__goto = function (id) {
      var m = stage.querySelector('[data-place="' + id + '"]');
      if (!m) return;
      fitted = null;
      var s = size(),
        x = parseFloat(m.style.left),
        y = parseFloat(m.style.top);
      k = Math.max(k, 3);
      tx = s.w / 2 - (k * x * s.w) / 100;
      ty = s.h / 2 - (k * y * s.h) / 100;
      apply();
      mark(id);
    };
  }
  function mark(id) {
    document.querySelectorAll('.mk.hl, .plist > li.hl').forEach(function (e) {
      e.classList.remove('hl');
    });
    if (!id) return;
    document.querySelectorAll('[data-place="' + id + '"], .plist > li#' + id).forEach(function (e) {
      e.classList.add('hl');
    });
  }
  document.addEventListener('click', function (e) {
    var g = e.target.closest && e.target.closest('[data-goto]');
    if (!g) return;
    var map = document.querySelector('.wmap[data-zoom]');
    if (!map || !map.__goto) return;
    e.preventDefault();
    map.__goto(g.getAttribute('data-goto'));
    if (history.replaceState) history.replaceState(null, '', '#' + g.getAttribute('data-goto'));
    map.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  document.addEventListener('mouseover', function (e) {
    var g = e.target.closest && e.target.closest('.plist > li');
    if (g) mark(g.id);
  });
  // a choice that shows something else submits itself; the button stays for when scripts are off
  document.querySelectorAll('form[data-autosubmit]').forEach(function (f) {
    var b = f.querySelector('button');
    if (b) b.hidden = true;
    f.addEventListener('change', function () {
      f.submit();
    });
  });
  function ready() {
    document.querySelectorAll('.wmap[data-zoom]').forEach(function (r) {
      if (!r.__z) {
        r.__z = true;
        init(r);
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready);
  else ready();
})();
