/* Collapsible sections. Every section heading (an h2 with something under it) gets a small arrow; select it, or the heading, to fold the
   section away or open it again. What a person folded is remembered for that kind of page, so the next run, check or device opens the
   way they left it. "Collapse all" and "Expand all" appear on pages with several sections. Nothing is hidden for a visitor with no script. */
(function () {
  var main = document.getElementById('main');
  if (!main) return;
  var STORE = 'vantageprobe-fold';

  // /checks/3f2a… and /runs/job-17 are the same kind of page: the folds are remembered for the kind
  var page = location.pathname.replace(
    /\/([0-9a-f]{8}-[0-9a-f-]{27}|job-\d+|\d+)(?=\/|$)/gi,
    '/:id',
  );
  var saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORE) || '{}') || {};
  } catch (e) {}
  function keep() {
    try {
      localStorage.setItem(STORE, JSON.stringify(saved));
    } catch (e) {}
  }

  var HEADINGS = /^H[12]$/;
  var bar = null; // "Collapse all" and "Expand all"

  function foldable(h) {
    if (
      h.classList.contains('nofold') ||
      h.closest('.card, form, details, table, dialog, .modal, [data-nofold]')
    )
      return false;
    var next = h.nextElementSibling;
    return !!next && !HEADINGS.test(next.tagName) && !next.classList.contains('foldbar');
  }

  // what a heading covers: the elements after it, up to the next heading of the same kind
  function body(h) {
    var out = [];
    for (var n = h.nextElementSibling; n && !HEADINGS.test(n.tagName); n = n.nextElementSibling)
      out.push(n);
    return out;
  }

  function set(sec, open, remember) {
    sec.open = open;
    sec.body.forEach(function (n) {
      n.classList.toggle('fold-hide', !open);
    });
    sec.h.classList.toggle('folded', !open);
    sec.btn.setAttribute('aria-expanded', String(open));
    sec.btn.setAttribute('aria-label', (open ? 'Collapse ' : 'Expand ') + sec.name);
    if (remember) {
      // a section that starts folded (data-fold="closed") remembers being opened, the others being folded
      if (open === !sec.shut) delete saved[sec.key];
      else saved[sec.key] = open ? 0 : 1;
      keep();
    }
    // charts and diagrams measure themselves when they become visible
    if (open)
      setTimeout(function () {
        window.dispatchEvent(new Event('resize'));
      }, 0);
  }

  function add(h) {
    // what it is called, without the numbers some headings carry
    var own = [].filter
      .call(h.childNodes, function (n) {
        return n.nodeType === 3;
      })
      .map(function (n) {
        return n.nodeValue;
      })
      .join(' ');
    var name = (own.trim() || h.textContent).replace(/\s+/g, ' ').trim().slice(0, 60);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fold-btn';
    btn.innerHTML = '<i aria-hidden="true"></i>';
    h.insertBefore(btn, h.firstChild);
    h.classList.add('foldable');
    var sec = {
      h: h,
      btn: btn,
      name: name,
      key: page + '|' + name,
      body: body(h),
      open: true,
      shut: h.getAttribute('data-fold') === 'closed',
    };
    h.__fold = sec;
    set(sec, !(saved[sec.key] === 1 || (sec.shut && saved[sec.key] !== 0)), false);
  }

  // Finds the headings, also those that came with a newer page (pulse.js), and what each of them covers now.
  function scan() {
    main.querySelectorAll('h2').forEach(function (h) {
      var sec = h.__fold;
      if (!sec || sec.btn.parentNode !== h) {
        if (foldable(h)) add(h);
        return;
      }
      var was = sec.body;
      sec.body = body(h);
      was.concat(sec.body).forEach(function (n) {
        n.classList.toggle('fold-hide', !sec.open && sec.body.indexOf(n) >= 0);
      });
    });
    var first = sections()[0];
    if (!bar && sections().length >= 4) {
      bar = document.createElement('div');
      bar.className = 'foldbar';
      bar.innerHTML =
        '<button type="button" data-all="0">Collapse all</button><button type="button" data-all="1">Expand all</button>';
      first.h.parentNode.insertBefore(bar, first.h);
    }
  }
  function sections() {
    return [].map
      .call(main.querySelectorAll('h2.foldable'), function (h) {
        return h.__fold;
      })
      .filter(Boolean);
  }

  main.addEventListener('click', function (e) {
    var all = e.target.closest('.foldbar button');
    if (all)
      return sections().forEach(function (s) {
        set(s, all.getAttribute('data-all') === '1', true);
      });
    // the arrow, and the heading itself, except where it holds a link, a button or a field of its own
    var h = e.target.closest('h2.foldable');
    if (!h || !h.__fold) return;
    if (
      e.target.closest('.fold-btn') ||
      !e.target.closest('a, button, input, select, textarea, label, summary')
    )
      set(h.__fold, !h.__fold.open, true);
  });
  document.addEventListener('pulse:updated', scan);
  scan();
})();
