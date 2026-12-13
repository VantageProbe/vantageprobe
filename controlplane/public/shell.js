/* Shell behaviour: theme, collapsible sidebar, mobile drawer, popovers, toasts, progress bar, live status,
 * the command palette (Cmd/Ctrl+K or /) and go-to shortcuts (g then a letter). Everything degrades to plain links. */
(function () {
  'use strict';
  var d = document,
    root = d.documentElement;
  var $ = function (id) {
    return d.getElementById(id);
  };
  var store = {
    get: function (k) {
      try {
        return localStorage.getItem(k);
      } catch (e) {
        return null;
      }
    },
    set: function (k, v) {
      try {
        localStorage.setItem(k, v);
      } catch (e) {
        /* private mode */
      }
    },
  };
  var ICON = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    spark:
      '<path d="M11 3l1.9 5.1L18 10l-5.1 1.9L11 17l-1.9-5.1L4 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>',
    keyboard:
      '<rect x="2.5" y="6" width="19" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
    team: '<path d="M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16M16 9h2a2 2 0 0 1 2 2v10M8 7h4M8 11h4M8 15h4M3 21h18"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
    checkc: '<circle cx="12" cy="12" r="9"/><path d="m8 12.5 3 3 5-6"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
    checks: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
    agents:
      '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  };
  var svg = function (n, s) {
    return (
      '<svg class="ic" width="' +
      (s || 16) +
      '" height="' +
      (s || 16) +
      '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      (ICON[n] || '') +
      '</svg>'
    );
  };
  var esc = function (s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var typing = function (e) {
    var t = e.target;
    return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  };

  /* ---- forms: pair every label with its control (click a label to focus the field, and screen readers get names) ---- */
  var fid = 0,
    CTRL = /^(INPUT|SELECT|TEXTAREA)$/;
  d.querySelectorAll('label:not([for])').forEach(function (l) {
    if (l.querySelector('input,select,textarea')) return;
    var t = l.nextElementSibling,
      hops = 0;
    while (t && hops < 3 && !(CTRL.test(t.tagName) && t.type !== 'hidden')) {
      if (t.tagName === 'LABEL') {
        t = null;
        break;
      }
      t = t.nextElementSibling;
      hops++;
    }
    if (!t || !CTRL.test(t.tagName)) return;
    if (!t.id) t.id = 'fld-' + ++fid;
    l.setAttribute('for', t.id);
  });
  d.querySelectorAll(
    'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]),select,textarea',
  ).forEach(function (c) {
    if (
      (c.id && d.querySelector('label[for="' + c.id + '"]')) ||
      c.closest('label') ||
      c.getAttribute('aria-label') ||
      c.getAttribute('aria-labelledby')
    )
      return;
    var name =
      c.getAttribute('placeholder') ||
      c.getAttribute('title') ||
      (c.name ? c.name.replace(/^cfg_/, '').replace(/[_-]+/g, ' ') : '');
    if (name) c.setAttribute('aria-label', name.charAt(0).toUpperCase() + name.slice(1));
  });

  /* ---- local times ---- (also run on what a page swaps in later, such as the run picked in place) */
  function localTimes(scope) {
    (scope || d).querySelectorAll('time[datetime]').forEach(function (t) {
      try {
        var x = new Date(t.getAttribute('datetime'));
        // the style the charts use: month name, 24-hour clock, and the year only when it is not this one
        var opts = {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        };
        if (x.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
        t.textContent = x.toLocaleString(undefined, opts);
        t.title = t.getAttribute('datetime');
      } catch (e) {
        /* keep server text */
      }
    });
  }
  localTimes(d);
  window.VantageProbeTimes = { local: localTimes };

  /* ---- theme: auto, light or dark ---- */
  function applyTheme(pref) {
    store.set('theme', pref);
    root.setAttribute('data-theme-pref', pref);
    root.setAttribute(
      'data-theme',
      pref === 'system'
        ? matchMedia('(prefers-color-scheme:dark)').matches
          ? 'dark'
          : 'light'
        : pref,
    );
    d.querySelectorAll('[data-theme-set]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-theme-set') === pref ? 'true' : 'false');
    });
  }
  applyTheme(store.get('theme') || 'system');
  d.querySelectorAll('[data-theme-set]').forEach(function (b) {
    b.addEventListener('click', function () {
      applyTheme(b.getAttribute('data-theme-set'));
    });
  });
  try {
    matchMedia('(prefers-color-scheme:dark)').addEventListener('change', function () {
      if ((store.get('theme') || 'system') === 'system') applyTheme('system');
    });
  } catch (e) {
    /* old browser */
  }

  /* ---- sidebar: collapse (desktop) and drawer (mobile) ---- */
  function toggleRail() {
    var c = root.getAttribute('data-rail') === 'collapsed';
    if (c) root.removeAttribute('data-rail');
    else root.setAttribute('data-rail', 'collapsed');
    store.set('rail', c ? 'open' : 'collapsed');
  }
  if ($('collapse')) $('collapse').addEventListener('click', toggleRail);
  function drawer(on) {
    root.classList.toggle('drawer', on);
    if ($('menubtn')) $('menubtn').setAttribute('aria-expanded', on ? 'true' : 'false');
  }
  if ($('menubtn'))
    $('menubtn').addEventListener('click', function () {
      drawer(!root.classList.contains('drawer'));
    });
  if ($('scrim'))
    $('scrim').addEventListener('click', function () {
      drawer(false);
    });
  d.querySelectorAll('.rail nav a').forEach(function (a) {
    a.addEventListener('click', function () {
      drawer(false);
    });
  });

  /* ---- popovers (<details class="pop">): one at a time, close on outside click and Escape ---- */
  var pops = d.querySelectorAll('details.pop');
  pops.forEach(function (p) {
    p.addEventListener('toggle', function () {
      if (p.open)
        pops.forEach(function (o) {
          if (o !== p) o.open = false;
        });
    });
  });
  d.addEventListener('pointerdown', function (e) {
    pops.forEach(function (p) {
      if (p.open && !p.contains(e.target)) p.open = false;
    });
  });
  d.querySelectorAll('details.pop .menu a, details.pop .menu button[type=button]').forEach(
    function (el) {
      el.addEventListener('click', function () {
        pops.forEach(function (p) {
          p.open = false;
        });
      });
    },
  );

  /* ---- top bar gets a hairline once the page scrolls ---- */
  var bar = $('topbar');
  if (bar) {
    var onScroll = function () {
      bar.classList.toggle('scrolled', window.scrollY > 4);
    };
    onScroll();
    addEventListener('scroll', onScroll, { passive: true });
  }

  /* ---- toasts ---- */
  var tbox = $('toasts');
  function toast(text, kind, ms) {
    if (!tbox || !text) return;
    kind = kind || 'ok';
    var t = d.createElement('div');
    t.className = 'toast ' + kind;
    t.setAttribute('role', kind === 'err' ? 'alert' : 'status');
    t.innerHTML =
      '<span class="ti">' +
      svg(kind === 'err' ? 'alert' : 'checkc', 17) +
      '</span><div class="tx"></div><button type="button" aria-label="Dismiss">' +
      svg('x', 14) +
      '</button>';
    t.querySelector('.tx').textContent = text;
    var gone = function () {
      t.classList.add('out');
      setTimeout(function () {
        t.remove();
      }, 200);
    };
    t.querySelector('button').addEventListener('click', gone);
    tbox.appendChild(t);
    var life = ms || (kind === 'err' ? 9000 : 4200);
    var timer = setTimeout(gone, life);
    t.addEventListener('pointerenter', function () {
      clearTimeout(timer);
    });
    t.addEventListener('pointerleave', function () {
      timer = setTimeout(gone, 2000);
    });
  }
  window.vantageprobeToast = toast;
  // The server answers with banners at the top of the page; show them as toasts instead, and tidy the address bar.
  var said = {};
  d.querySelectorAll('main > .note, main > .err').forEach(function (n) {
    var tx = n.textContent.trim();
    said[tx] = 1;
    toast(tx, n.classList.contains('err') ? 'err' : 'ok');
    n.remove();
  });
  // Any page can answer a redirect with ?ok=... or ?err=...; say it once, then tidy the address bar.
  try {
    var u = new URL(location.href);
    [
      ['ok', 'ok'],
      ['err', 'err'],
    ].forEach(function (p) {
      var m = u.searchParams.get(p[0]);
      if (m && !said[m.trim()]) toast(m.trim(), p[1]);
    });
    if (u.searchParams.has('ok') || u.searchParams.has('err')) {
      u.searchParams.delete('ok');
      u.searchParams.delete('err');
      history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
    }
  } catch (e) {
    /* ignore */
  }

  /* ---- progress bar: appears only if a navigation takes more than a moment ---- */
  var np = $('nprog'),
    npT = null;
  function npStart() {
    clearTimeout(npT);
    npT = setTimeout(function () {
      np.classList.add('on');
      np.style.width = '35%';
      setTimeout(function () {
        np.style.width = '72%';
      }, 400);
      setTimeout(function () {
        np.style.width = '88%';
      }, 1600);
    }, 140);
  }
  function npDone() {
    clearTimeout(npT);
    np.style.width = '100%';
    setTimeout(function () {
      np.classList.remove('on');
      np.style.width = '0';
    }, 220);
  }
  d.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[href]');
    if (
      !a ||
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      a.target ||
      a.hasAttribute('download')
    )
      return;
    var u = new URL(a.href, location.href);
    if (
      u.origin !== location.origin ||
      (u.pathname === location.pathname && u.search === location.search && u.hash)
    )
      return;
    npStart();
  });
  d.addEventListener('submit', function (e) {
    if (!e.defaultPrevented) npStart();
  });
  addEventListener('pageshow', npDone);

  /* ---- live status: the alert count on the sidebar, a status pill in the top bar, data for the palette ---- */
  var data = null,
    loading = null;
  function load(force) {
    var key = 'pano:' + (d.body.getAttribute('data-org') || '');
    if (!force && data) return Promise.resolve(data);
    if (!force) {
      try {
        var c = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (c && Date.now() - c.at < 20000) {
          data = c.d;
          paint();
          return Promise.resolve(data);
        }
      } catch (e) {
        /* ignore */
      }
    }
    if (loading) return loading;
    loading = fetch('/ui/search', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (j) {
        loading = null;
        if (!j) return data;
        data = j;
        try {
          sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), d: j }));
        } catch (e) {
          /* full */
        }
        paint();
        return data;
      })
      .catch(function () {
        loading = null;
        return data;
      });
    return loading;
  }
  function paint() {
    if (!data) return;
    var n = data.firing || 0;
    d.querySelectorAll('[data-badge=alerts]').forEach(function (b) {
      b.textContent = n > 99 ? '99+' : String(n);
      b.hidden = !n;
    });
    d.querySelectorAll('[data-dotn=alerts]').forEach(function (b) {
      b.hidden = !n;
    });
    var g = $('gstat');
    if (!g) return;
    var off = (data.agentsTotal || 0) - (data.agentsOnline || 0),
      color,
      text,
      href;
    if (n) {
      color = 'bad';
      text = n + ' alert' + (n > 1 ? 's' : '') + ' firing';
      href = '/alerts';
    } else if (data.failing) {
      color = 'bad';
      text = data.failing + ' check' + (data.failing > 1 ? 's' : '') + ' failing';
      href = '/checks';
    } else if (off > 0) {
      color = 'warn';
      text = off + ' agent' + (off > 1 ? 's' : '') + ' offline';
      href = '/agents';
    } else if (data.checksTotal === 0) {
      g.hidden = true;
      return;
    } else {
      color = 'ok';
      text = 'All systems normal';
      href = '/';
    }
    g.href = href;
    g.innerHTML = '<span class="dot ' + color + '"></span>' + esc(text);
    g.hidden = false;
  }
  load();

  /* ---- command palette ---- */
  var pal = null,
    qIn,
    list,
    sel = 0,
    shown = [],
    returnTo = null,
    mode = 'search';
  function build() {
    pal = d.createElement('div');
    pal.className = 'cmdk-wrap';
    pal.id = 'cmdk';
    pal.innerHTML =
      '<div class="cmdk" role="dialog" aria-modal="true" aria-label="Search and commands"><div class="cmdk-in">' +
      svg('search', 18) +
      '<input id="cmdk-q" role="combobox" aria-expanded="true" aria-controls="cmdk-list" aria-autocomplete="list" placeholder="Search checks, pages and actions" autocomplete="off" spellcheck="false"><kbd>esc</kbd></div>' +
      '<div class="cmdk-list" id="cmdk-list" role="listbox"></div><div class="cmdk-foot"><span><kbd>↑</kbd><kbd>↓</kbd> navigate</span><span><kbd>↵</kbd> open</span><span><kbd>esc</kbd> close</span><span style="margin-left:auto">Tip: press <kbd>g</kbd> then <kbd>c</kbd> to jump to Checks</span></div></div>';
    d.body.appendChild(pal);
    qIn = pal.querySelector('#cmdk-q');
    list = pal.querySelector('#cmdk-list');
    qIn.addEventListener('input', function () {
      sel = 0;
      render();
    });
    pal.addEventListener('pointerdown', function (e) {
      if (e.target === pal) close();
    });
    qIn.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        move(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        move(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (shown[sel]) run(shown[sel]);
      } else if (e.key === 'Tab') e.preventDefault();
    });
  }
  function pages() {
    var out = [];
    d.querySelectorAll('.rail nav a').forEach(function (a) {
      var lab = a.getAttribute('title') || a.textContent.trim();
      out.push({
        g: 'Go to',
        label: lab,
        href: a.getAttribute('href'),
        icon: a.querySelector('svg') ? a.querySelector('svg').outerHTML : '',
      });
    });
    return out;
  }
  function actions() {
    var out = [
      {
        g: 'Actions',
        label: 'New check',
        href: '/checks/new',
        icon: svg('plus'),
        kw: 'create add monitor',
      },
      {
        g: 'Actions',
        label: 'Ask Argus',
        run: function () {
          if (window.VantageProbeAssistant) window.VantageProbeAssistant.open();
        },
        icon: svg('spark'),
        kw: 'assistant question help explain',
      },
      { g: 'Actions', label: 'Toggle sidebar', run: toggleRail, icon: svg('panel'), keys: ['['] },
      {
        g: 'Actions',
        label: 'Theme: light',
        run: function () {
          applyTheme('light');
        },
        icon: svg('sun'),
        kw: 'appearance',
      },
      {
        g: 'Actions',
        label: 'Theme: dark',
        run: function () {
          applyTheme('dark');
        },
        icon: svg('moon'),
        kw: 'appearance',
      },
      {
        g: 'Actions',
        label: 'Theme: match system',
        run: function () {
          applyTheme('system');
        },
        icon: svg('monitor'),
        kw: 'appearance auto',
      },
      {
        g: 'Actions',
        label: 'Keyboard shortcuts',
        run: function () {
          open('keys');
        },
        icon: svg('keyboard'),
        keys: ['?'],
      },
    ];
    d.querySelectorAll('#ws .menu form').forEach(function (f) {
      var b = f.querySelector('button');
      var nm = b && b.querySelector('span') ? b.querySelector('span').textContent : '';
      if (nm && !b.querySelector('.chk'))
        out.push({
          g: 'Switch team',
          label: nm,
          run: function () {
            f.submit();
          },
          icon: svg('team'),
          kw: 'workspace',
        });
    });
    var lo = d.querySelector('form[action="/logout"]');
    if (lo)
      out.push({
        g: 'Actions',
        label: 'Sign out',
        run: function () {
          lo.submit();
        },
        icon: svg('logout'),
      });
    return out;
  }
  function recents() {
    try {
      return JSON.parse(store.get('recent') || '[]');
    } catch (e) {
      return [];
    }
  }
  function remember(it) {
    if (!it.href) return;
    var r = recents().filter(function (x) {
      return x.href !== it.href;
    });
    r.unshift({
      label: it.label,
      href: it.href,
      hint: it.hint || '',
      g: 'Recent',
      ic: it.ic || '',
    });
    store.set('recent', JSON.stringify(r.slice(0, 5)));
  }
  function dotIcon(status) {
    return (
      '<span class="dot ' +
      (status === 'failed' ? 'bad' : status === 'passed' ? 'ok' : 'off') +
      '" style="margin:0 4px"></span>'
    );
  }
  function dynamic() {
    var out = [];
    if (!data) return out;
    (data.checks || []).forEach(function (c) {
      out.push({
        g: 'Checks',
        label: c.name,
        hint: c.type + ' · ' + c.target,
        href: '/checks/' + c.id,
        icon: dotIcon(c.status),
        kw: c.target + ' ' + c.type + ' ' + (c.group || ''),
      });
    });
    (data.agents || []).forEach(function (a) {
      out.push({
        g: 'Agents',
        label: a.name,
        hint: a.site || '',
        href: '/agents',
        icon: '<span class="dot ' + (a.online ? 'ok' : 'off') + '" style="margin:0 4px"></span>',
      });
    });
    return out;
  }
  function match(q, t) {
    q = q.toLowerCase();
    var tl = t.toLowerCase(),
      i = tl.indexOf(q);
    if (i >= 0) {
      var idx = [];
      for (var k = 0; k < q.length; k++) idx.push(i + k);
      return {
        s:
          1000 -
          i * 2 -
          (tl.length - q.length) * 0.2 +
          (i === 0 ? 200 : 0) +
          (i > 0 && /[\s\-_/.:]/.test(tl[i - 1]) ? 100 : 0),
        idx: idx,
      };
    }
    var j = 0,
      ix = [],
      last = -2,
      s = 0;
    for (var c = 0; c < tl.length && j < q.length; c++)
      if (tl[c] === q[j]) {
        ix.push(c);
        s += (c === last + 1 ? 15 : 5) + (c === 0 || /[\s\-_/.:]/.test(tl[c - 1]) ? 10 : 0);
        last = c;
        j++;
      }
    return j === q.length ? { s: s, idx: ix } : null;
  }
  function hl(text, idx) {
    if (!idx || !idx.length) return esc(text);
    var out = '',
      set = {};
    idx.forEach(function (i) {
      set[i] = 1;
    });
    for (var i = 0; i < text.length; i++)
      out += set[i] ? '<mark>' + esc(text[i]) + '</mark>' : esc(text[i]);
    return out;
  }
  function kbd(keys) {
    return keys
      ? '<span class="kk">' +
          keys
            .map(function (k) {
              return '<kbd>' + esc(k) + '</kbd>';
            })
            .join('') +
          '</span>'
      : '';
  }
  function render() {
    if (mode === 'keys') return renderKeys();
    var q = qIn.value.trim(),
      all = pages().concat(actions(), dynamic()),
      res = [];
    if (!q) {
      var rec = recents().map(function (r) {
        return { g: 'Recent', label: r.label, hint: r.hint, href: r.href, icon: svg('clock') };
      });
      res = rec.concat(
        pages().slice(0, 12),
        actions()
          .filter(function (a) {
            return a.g === 'Actions';
          })
          .slice(0, 4),
      );
    } else {
      var order = { Checks: 0, 'Go to': 1, Actions: 2, 'Switch team': 3, Agents: 4 };
      all.forEach(function (it) {
        var m = match(q, it.label);
        var m2 = m ? null : it.kw ? match(q, it.kw) : null;
        var m3 = !m && !m2 && it.hint ? match(q, it.hint) : null;
        var hit = m || m2 || m3;
        if (hit)
          res.push(Object.assign({}, it, { score: hit.s - (m ? 0 : 400), idx: m ? m.idx : null }));
      });
      res.sort(function (a, b) {
        return (order[a.g] - order[b.g]) * 0 + (b.score - a.score);
      });
      res = res.slice(0, 40);
    }
    shown = res;
    sel = Math.min(sel, Math.max(0, res.length - 1));
    var html = '',
      lastG = null;
    res.forEach(function (it, i) {
      if (!q && it.g !== lastG) html += '<div class="cmdk-g">' + esc(it.g) + '</div>';
      lastG = it.g;
      html +=
        '<div class="cmdk-i" role="option" id="ci' +
        i +
        '" data-i="' +
        i +
        '" aria-selected="' +
        (i === sel) +
        '">' +
        (it.icon || '') +
        '<span class="lb">' +
        hl(it.label, it.idx) +
        '</span>' +
        (it.hint ? '<span class="hint">' + esc(it.hint) + '</span>' : '') +
        (q ? '<span class="hint" style="font-family:var(--font)">' + esc(it.g) + '</span>' : '') +
        kbd(it.keys) +
        '</div>';
    });
    if (!res.length)
      html =
        '<div class="cmdk-empty">' +
        (data || !q ? 'Nothing matches <b>' + esc(q) + '</b>' : 'Loading…') +
        '</div>';
    list.innerHTML = html;
    qIn.setAttribute('aria-activedescendant', res.length ? 'ci' + sel : '');
    list.querySelectorAll('.cmdk-i').forEach(function (el) {
      el.addEventListener('pointermove', function () {
        var i = +el.getAttribute('data-i');
        if (i !== sel) {
          sel = i;
          paintSel(false);
        }
      });
      el.addEventListener('click', function () {
        run(shown[+el.getAttribute('data-i')]);
      });
    });
  }
  function paintSel(scroll) {
    list.querySelectorAll('.cmdk-i').forEach(function (el, i) {
      el.setAttribute('aria-selected', i === sel ? 'true' : 'false');
      if (i === sel && scroll) el.scrollIntoView({ block: 'nearest' });
    });
    qIn.setAttribute('aria-activedescendant', 'ci' + sel);
  }
  function move(n) {
    if (!shown.length) return;
    sel = (sel + n + shown.length) % shown.length;
    paintSel(true);
  }
  function run(it) {
    if (!it) return;
    remember(it);
    close();
    if (it.run) setTimeout(it.run, 0);
    else if (it.href) {
      npStart();
      location.href = it.href;
    }
  }
  var KEYS = [
    [
      'Navigation',
      [
        ['Search and commands', ['⌘', 'K']],
        ['Search (alternative)', ['/']],
        ['Overview', ['g', 'o']],
        ['Checks', ['g', 'c']],
        ['Agents', ['g', 'a']],
        ['Runs', ['g', 'r']],
        ['Alerts', ['g', 'l']],
        ['Dashboards', ['g', 'd']],
        ['Tests', ['g', 't']],
        ['Settings', ['g', 's']],
      ],
    ],
    [
      'Interface',
      [
        ['Toggle sidebar', ['[']],
        ['Show this list', ['?']],
        ['Close any panel', ['esc']],
      ],
    ],
    [
      'On a chart (click it or Tab to it first)',
      [
        ['Previous or next point', ['←', '→']],
        ['Next or previous failed run', ['F']],
        ['Pin a run; pin two to compare', ['P']],
        ['Table of the values', ['T']],
        ['Keys of that chart', ['?']],
      ],
    ],
  ];
  function renderKeys() {
    var h = '<dl class="keys">';
    KEYS.forEach(function (g) {
      h += '<h4>' + g[0] + '</h4>';
      g[1].forEach(function (k) {
        h +=
          '<div><dt>' +
          esc(k[0]) +
          '</dt><dd>' +
          k[1]
            .map(function (x) {
              return '<kbd>' + esc(x) + '</kbd>';
            })
            .join('') +
          '</dd></div>';
      });
    });
    list.innerHTML = h + '</dl>';
    shown = [];
  }
  function open(m) {
    if (!pal) build();
    mode = m || 'search';
    returnTo = d.activeElement;
    pal.classList.add('open');
    qIn.value = '';
    sel = 0;
    qIn.placeholder = mode === 'keys' ? 'Keyboard shortcuts' : 'Search checks, pages and actions';
    qIn.disabled = false;
    render();
    qIn.focus();
    load(false).then(function () {
      if (pal.classList.contains('open') && mode === 'search') render();
    });
  }
  function close() {
    if (!pal || !pal.classList.contains('open')) return;
    pal.classList.remove('open');
    mode = 'search';
    if (returnTo && returnTo.focus) returnTo.focus({ preventScroll: true });
  }
  if ($('cmdk-open'))
    $('cmdk-open').addEventListener('click', function () {
      open();
    });
  if ($('kbd-help'))
    $('kbd-help').addEventListener('click', function () {
      open('keys');
    });

  /* ---- keyboard ---- */
  var seq = null,
    seqT = null;
  var GO = {
    o: '/',
    c: '/checks',
    a: '/agents',
    r: '/runs',
    l: '/alerts',
    d: '/dashboards',
    t: '/tests',
    s: '/settings',
    m: '/maintenance',
  };
  d.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (pal && pal.classList.contains('open')) close();
      else open();
      return;
    }
    if (e.key === 'Escape') {
      if (pal && pal.classList.contains('open')) {
        e.preventDefault();
        close();
        return;
      }
      pops.forEach(function (p) {
        p.open = false;
      });
      drawer(false);
      return;
    }
    if (typing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.defaultPrevented) return; // a focused chart or list already used the key (? on a chart lists that chart's keys)
    if (pal && pal.classList.contains('open')) return;
    if (seq === 'g') {
      clearTimeout(seqT);
      seq = null;
      var to = GO[e.key.toLowerCase()];
      if (to) {
        e.preventDefault();
        npStart();
        location.href = to;
      }
      return;
    }
    if (e.key === '/') {
      e.preventDefault();
      open();
    } else if (e.key === '?') {
      e.preventDefault();
      open('keys');
    } else if (e.key === '[') {
      toggleRail();
    } else if (e.key === 'g') {
      seq = 'g';
      seqT = setTimeout(function () {
        seq = null;
      }, 1200);
    }
  });
  /* ---- copy buttons ----
     <pre data-copy> gets a Copy button in its corner; any [data-copy-inline] (a token, a URL, an id)
     gets a small one after it. Plain http (a lab setup) has no clipboard API, so fall back to a
     hidden textarea. */
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext)
      return navigator.clipboard.writeText(text).catch(function () {
        return legacyCopy(text);
      });
    return legacyCopy(text);
  }
  window.VantageProbeCopy = copyText; // the same copy, with the fallback for a page served over plain http, for the pages that have their own buttons
  function legacyCopy(text) {
    return new Promise(function (ok, no) {
      var ta = d.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      d.body.appendChild(ta);
      ta.select();
      var done = false;
      try {
        done = d.execCommand('copy');
      } catch (e) {}
      ta.remove();
      done ? ok() : no();
    });
  }
  function copyButton(getText, label) {
    var b = d.createElement('button');
    b.type = 'button';
    b.className = 'copybtn';
    var idle = svg('copy', 13) + '<span>Copy</span>';
    b.innerHTML = idle;
    b.setAttribute('aria-label', 'Copy ' + (label || 'to clipboard'));
    var timer;
    b.addEventListener('click', function () {
      copyText(getText()).then(
        function () {
          b.classList.add('done');
          b.innerHTML = svg('checkc', 13) + '<span>Copied</span>';
          clearTimeout(timer);
          timer = setTimeout(function () {
            b.classList.remove('done');
            b.innerHTML = idle;
          }, 1400);
        },
        function () {
          toast('Could not copy. Select the text and copy it by hand.', 'err');
        },
      );
    });
    return b;
  }
  Array.prototype.forEach.call(d.querySelectorAll('pre[data-copy]'), function (pre) {
    var w = d.createElement('div');
    w.className = 'copywrap' + (pre.classList.contains('code') ? ' above' : '');
    pre.parentNode.insertBefore(w, pre);
    w.appendChild(pre);
    w.appendChild(
      copyButton(
        function () {
          return pre.textContent.replace(/\s+$/, '');
        },
        pre.getAttribute('data-copy') || 'to clipboard',
      ),
    );
  });
  Array.prototype.forEach.call(d.querySelectorAll('[data-copy-inline]'), function (el) {
    var b = copyButton(
      function () {
        return el.textContent.trim();
      },
      el.getAttribute('data-copy-inline') || 'to clipboard',
    );
    b.classList.add('inl');
    el.parentNode.insertBefore(b, el.nextSibling);
  });
})();

/* API run timeline: clicking a stretch opens its step's card and scrolls to it, without changing the address. */
(function () {
  function go(seg) {
    var card = document.getElementById('apistep-' + seg.getAttribute('data-apigo'));
    if (!card) return;
    if (card.tagName === 'DETAILS') card.open = true;
    card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    card.classList.add('flash');
    setTimeout(function () {
      card.classList.remove('flash');
    }, 1600);
  }
  document.addEventListener('click', function (e) {
    var seg = e.target.closest && e.target.closest('[data-apigo]');
    if (seg) go(seg);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var seg = e.target.closest && e.target.closest('[data-apigo]');
    if (seg) {
      e.preventDefault();
      go(seg);
    }
  });
})();
