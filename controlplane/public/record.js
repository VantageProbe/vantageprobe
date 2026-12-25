/* Record a browser test inside VantageProbe. The agent's browser is shown here as a picture that refreshes about five times a second; clicks, keys and
   scrolling in the picture are sent to that browser, and the steps it records are listed beside it. See src/recording.ts. */
(function () {
  'use strict';
  var root = document.getElementById('rec');
  if (!root) return;
  var id = root.getAttribute('data-id');
  var base = '/tests/record/' + id;
  var canvas = document.getElementById('rcanvas'),
    ctx = canvas.getContext('2d'),
    note = document.getElementById('rnote'),
    hint = document.getElementById('rhint'),
    hintText = document.getElementById('rhinttext'),
    hintSeen = '',
    addr = document.getElementById('raddr'),
    list = document.getElementById('rsteps'),
    empty = document.getElementById('rempty'),
    count = document.getElementById('rcount'),
    done = document.getElementById('rdone'),
    cancel = document.getElementById('rcancel'),
    embed = root.hasAttribute('data-embed');
  var kind = document.getElementById('rkind'),
    mode = 'act',
    seq = -1,
    over = false,
    shown = '',
    vw = 1280,
    vh = 720,
    drew = false;

  function form(params) {
    return Object.keys(params)
      .map(function (k) {
        return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
      })
      .join('&');
  }
  function post(path, params) {
    return fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      credentials: 'same-origin',
      body: form(params || {}),
    });
  }
  var hintX = document.getElementById('rhintx');
  if (hintX)
    hintX.addEventListener('click', function () {
      hint.hidden = true;
    });
  function say(text, bad) {
    note.hidden = !text;
    note.textContent = text || '';
    note.className = 'rec-note' + (bad ? ' bad' : '');
  }

  /* ---- what the person does: batched, in order, one request at a time ---- */
  var queue = [],
    inflight = false,
    lastMove = 0;
  function push(ev) {
    var q = queue[queue.length - 1];
    if (ev.t === 'mouse' && ev.type === 'move' && q && q.t === 'mouse' && q.type === 'move')
      queue[queue.length - 1] = ev;
    else queue.push(ev);
    flush();
  }
  function flush() {
    if (inflight || !queue.length || over) return;
    var batch = queue.splice(0, 50);
    inflight = true;
    post('/input', { events: JSON.stringify(batch) })
      .then(function (r) {
        inflight = false;
        if (r.status === 404 || r.status === 409) over = true;
        else flush();
      })
      .catch(function () {
        inflight = false;
        setTimeout(flush, 500);
      });
  }
  function at(e) {
    var r = canvas.getBoundingClientRect();
    return {
      x: Math.round(((e.clientX - r.left) * vw) / r.width),
      y: Math.round(((e.clientY - r.top) * vh) / r.height),
    };
  }
  var BUTTONS = ['left', 'middle', 'right'];
  canvas.addEventListener('contextmenu', function (e) {
    e.preventDefault();
  });
  canvas.addEventListener('pointerdown', function (e) {
    canvas.focus();
    var p = at(e);
    if (mode === 'hover') {
      push({ t: 'assert', what: 'hover', x: p.x, y: p.y });
      flash('Added a hover');
      // one hover at a time: the next click is an ordinary one, on what the pointer is resting on
      document.querySelector('[data-mode=act]').click();
      return;
    }
    if (mode === 'inspect') {
      // pointing is not acting: the page gets nothing, and the element is looked up in the browser
      inspTab = 'sel';
      showTab();
      inspPoint = p;
      inspData = inspData ? Object.assign({}, inspData, { at: null }) : null;
      drawInspector();
      askInspect(p);
      return;
    }
    if (mode !== 'act') {
      push({ t: 'assert', what: kind.value, x: p.x, y: p.y });
      flash('Added a check');
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    push({ t: 'mouse', type: 'move', x: p.x, y: p.y });
    push({
      t: 'mouse',
      type: 'down',
      x: p.x,
      y: p.y,
      button: BUTTONS[e.button] || 'left',
      clicks: Math.max(1, e.detail || 1),
    });
  });
  canvas.addEventListener('pointerup', function (e) {
    if (mode !== 'act') return;
    var p = at(e);
    push({
      t: 'mouse',
      type: 'up',
      x: p.x,
      y: p.y,
      button: BUTTONS[e.button] || 'left',
      clicks: Math.max(1, e.detail || 1),
    });
  });
  canvas.addEventListener('pointermove', function (e) {
    if (mode === 'inspect') return hoverOutline(at(e));
    if (mode !== 'act') return;
    var now = Date.now();
    if (now - lastMove < 70) return;
    lastMove = now;
    var p = at(e);
    push({ t: 'mouse', type: 'move', x: p.x, y: p.y });
  });
  canvas.addEventListener(
    'wheel',
    function (e) {
      e.preventDefault();
      var p = at(e);
      push({
        t: 'mouse',
        type: 'wheel',
        x: p.x,
        y: p.y,
        dx: Math.round(e.deltaX),
        dy: Math.round(e.deltaY),
      });
    },
    { passive: false },
  );
  var MODS = { Shift: 1, Control: 1, Alt: 1, Meta: 1 };
  canvas.addEventListener('keydown', function (e) {
    if (MODS[e.key] || e.isComposing) return;
    var chord = e.ctrlKey || e.metaKey || e.altKey;
    if (e.key.length === 1 && !chord) {
      e.preventDefault();
      push({ t: 'type', text: e.key });
      return;
    }
    e.preventDefault();
    var key = e.key === ' ' ? 'Space' : e.key;
    var parts = [];
    if (e.ctrlKey) parts.push('Control');
    if (e.metaKey) parts.push('Meta');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey && (key.length > 1 || chord)) parts.push('Shift');
    parts.push(key);
    push({ t: 'press', key: parts.join('+') });
  });
  document.addEventListener('paste', function (e) {
    if (document.activeElement !== canvas) return;
    var t = e.clipboardData && e.clipboardData.getData('text');
    if (t) {
      e.preventDefault();
      push({ t: 'insert', text: t });
    }
  });

  /* ---- toolbar ---- */
  document.getElementById('rback').addEventListener('click', function () {
    push({ t: 'back' });
  });
  document.getElementById('rreload').addEventListener('click', function () {
    push({ t: 'reload' });
  });
  addr.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    var v = addr.value.trim();
    if (!v) return;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(v)) v = 'https://' + v;
    push({ t: 'goto', url: v });
    canvas.focus();
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-mode]'), function (b) {
    b.addEventListener('click', function () {
      mode = b.getAttribute('data-mode');
      root.setAttribute('data-active', mode);
      Array.prototype.forEach.call(document.querySelectorAll('[data-mode]'), function (x) {
        x.classList.toggle('on', x === b);
      });
      canvas.classList.toggle('check', mode !== 'act');
      kind.hidden = mode !== 'check';
      setInspector(mode === 'inspect');
      canvas.focus();
    });
  });
  // the address of the page is checked without pointing at anything
  kind.addEventListener('change', function () {
    if (kind.value !== 'url') return;
    push({ t: 'assert', what: 'url', x: 0, y: 0 });
    flash('Added a check of the address');
    kind.value = 'text';
    document.querySelector('[data-mode=act]').click();
  });
  var flashT,
    flashEl = document.getElementById('rflash');
  function flash(t) {
    flashEl.textContent = t;
    flashEl.hidden = false;
    clearTimeout(flashT);
    flashT = setTimeout(function () {
      flashEl.hidden = true;
    }, 1200);
  }

  /* ---- a drop-down the page opened: the browser draws its own list, which a picture of the page does not hold ---- */
  var stage = document.getElementById('rstage'),
    menu = document.createElement('ul'),
    choiceKey = '',
    dismissed = '';
  menu.className = 'rec-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  stage.appendChild(menu);
  function closeMenu(tell) {
    menu.hidden = true;
    dismissed = choiceKey; // the same list is not shown again while the page still reports it
    choiceKey = '';
    if (tell) post('/choice');
  }
  function showChoice(c) {
    var key = c ? JSON.stringify(c) : '';
    if (!key) dismissed = '';
    if (key === choiceKey || key === dismissed) return;
    choiceKey = key;
    if (!c) {
      menu.hidden = true;
      return;
    }
    var sc = canvas.clientWidth / vw;
    menu.innerHTML = c.options
      .map(function (o, i) {
        return (
          '<li role="option" data-i="' +
          i +
          '"' +
          (i === c.index ? ' aria-selected="true"' : '') +
          (o.off ? ' aria-disabled="true"' : '') +
          '>' +
          esc(o.label) +
          '</li>'
        );
      })
      .join('');
    menu.style.left = Math.round(c.x * sc) + 'px';
    menu.style.top = Math.round((c.y + c.h) * sc + 2) + 'px';
    menu.style.minWidth = Math.round(c.w * sc) + 'px';
    menu.hidden = false;
    menu.onclick = function (e) {
      var li = e.target.closest && e.target.closest('li[data-i]');
      if (!li || li.getAttribute('aria-disabled')) return;
      push({
        t: 'pick',
        x: Math.round(c.x + c.w / 2),
        y: Math.round(c.y + c.h / 2),
        label: c.options[Number(li.getAttribute('data-i'))].label,
      });
      closeMenu(true);
      canvas.focus();
    };
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !menu.hidden) closeMenu(true);
  });
  document.addEventListener('pointerdown', function (e) {
    if (!menu.hidden && !menu.contains(e.target)) closeMenu(true);
  });

  /* ---- steps ---- */
  var LABEL = {
    goto: 'Go to',
    click: 'Click',
    dblclick: 'Double-click',
    fill: 'Type',
    press: 'Press',
    select: 'Choose',
    check: 'Tick',
    uncheck: 'Untick',
    assertText: 'Check text',
    assertVisible: 'Check visible',
    assertPopulated: 'Check has data',
    assertLoaded: 'Check has a value',
    screenshot: 'Screenshot',
  };
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var stepsKey = '',
    lastSteps = [];
  function drawSteps(steps) {
    if (!list) return;
    var key = JSON.stringify(steps);
    if (key === stepsKey) return;
    if (list.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // a step being edited is not redrawn under the person's hands
    var grew = steps.length > (stepsKey ? JSON.parse(stepsKey).length : 0);
    stepsKey = key;
    lastSteps = steps;
    list.innerHTML = steps
      .map(function (s, i) {
        var main = s.name || LABEL[s.action] || s.action;
        var detail =
          s.action === 'goto' || s.action === 'press'
            ? s.value
            : s.value && s.action !== 'fill'
              ? s.value
              : s.action === 'fill'
                ? s.value
                : '';
        return (
          '<li><span class="n">' +
          (i + 1) +
          '</span><div class="t">' +
          esc(main) +
          (detail ? '<small>' + esc(detail) + '</small>' : '') +
          '</div><button type="button" data-edit="' +
          i +
          '" aria-label="Edit step ' +
          (i + 1) +
          '" title="Change its name or text">✎</button><button type="button" data-i="' +
          i +
          '" aria-label="Remove step ' +
          (i + 1) +
          '" title="Remove this step">×</button></li>'
        );
      })
      .join('');
    empty.hidden = steps.length > 0;
    count.textContent = steps.length ? '(' + steps.length + ')' : '';
    done.disabled = steps.length === 0;
    if (grew) list.scrollTop = list.scrollHeight;
  }
  if (list)
    list.addEventListener('click', function (e) {
      var ed = e.target.closest && e.target.closest('button[data-edit]');
      if (ed) {
        var li = ed.closest('li'),
          open = li.querySelector('.redit');
        if (open) return open.remove();
        var i = Number(ed.getAttribute('data-edit')),
          s = lastSteps[i] || {},
          box = document.createElement('div');
        box.className = 'redit';
        box.style.gridColumn = '1 / -1';
        box.innerHTML =
          '<label>Name<input type="text" data-k="name" maxlength="80" placeholder="' +
          esc(LABEL[s.action] || s.action || '') +
          '" value="' +
          esc(s.name || '') +
          '"></label>' +
          (s.value !== undefined && s.value !== null
            ? '<label>Text<input type="text" data-k="value" maxlength="2000" value="' +
              esc(s.value) +
              '"></label>'
            : '');
        li.appendChild(box);
        var first = box.querySelector('input');
        if (first) first.focus();
        return;
      }
      var b = e.target.closest && e.target.closest('button[data-i]');
      if (!b) return;
      post('/remove', { index: b.getAttribute('data-i') });
      b.closest('li').remove();
    });
  if (list)
    list.addEventListener('change', function (e) {
      var k = e.target.getAttribute && e.target.getAttribute('data-k');
      if (!k) return;
      var li = e.target.closest('li'),
        i = Number(li.querySelector('button[data-edit]').getAttribute('data-edit')),
        body = { index: i };
      body[k] = e.target.value;
      post('/edit', body);
      if (lastSteps[i]) lastSteps[i][k] = e.target.value;
      var t = li.querySelector('.t'),
        s = lastSteps[i] || {};
      if (t) t.firstChild.nodeValue = s.name || LABEL[s.action] || s.action;
    });

  /* ---- the picture and the state ---- */
  var drawing = false;
  function draw() {
    if (drawing) return;
    drawing = true;
    fetch(base + '/frame.jpg?s=' + seq, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('none');
        return r.blob();
      })
      .then(function (b) {
        return createImageBitmap(b);
      })
      .then(function (bmp) {
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width;
          canvas.height = bmp.height;
        }
        vw = bmp.width;
        vh = bmp.height;
        ctx.drawImage(bmp, 0, 0);
        if (!drew) {
          drew = true;
          // a picture that arrives after the recording has failed or ended must not wipe the reason
          if (!over) say('');
          canvas.focus();
        }
      })
      .catch(function () {})
      .then(function () {
        drawing = false;
      });
  }
  /* ---- the inspector: what is on the page that a step can use, and what its console has said ---- */
  var insp = document.getElementById('rinsp'),
    inspBody = document.getElementById('rinspbody'),
    inspFilter = document.getElementById('rinspfilter'),
    hl = document.getElementById('rhl'),
    inspTab = 'els',
    inspData = null;
  var inspSeen = -1,
    inspAsk = 0;
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function boxAt(b) {
    if (!b || !b.w || !b.h) return (hl.hidden = true);
    hl.style.left = (b.x / vw) * 100 + '%';
    hl.style.top = (b.y / vh) * 100 + '%';
    hl.style.width = (b.w / vw) * 100 + '%';
    hl.style.height = (b.h / vh) * 100 + '%';
    hl.hidden = false;
  }
  function drawInspector() {
    if (!insp || insp.hidden) return;
    var q = inspFilter.value.trim().toLowerCase();
    inspBody.textContent = '';
    if (!inspData) {
      inspBody.appendChild(
        el('p', 'mut', inspTab === 'sel' ? 'Looking at the page…' : 'Looking at the page…'),
      );
      return;
    }
    var con = inspData.console || [];
    if (inspTab === 'sel') {
      selectedView();
      document.getElementById('rconn').textContent = con.length ? '(' + con.length + ')' : '';
      return;
    }
    document.getElementById('rconn').textContent = con.length ? '(' + con.length + ')' : '';
    if (inspTab === 'els') {
      var rows = (inspData.elements || []).filter(function (e) {
        return (
          !q || (e.name + ' ' + e.tag + ' ' + e.role + ' ' + e.target).toLowerCase().indexOf(q) >= 0
        );
      });
      if (!rows.length)
        inspBody.appendChild(
          el(
            'p',
            'mut',
            'Nothing on this page matches. Things inside frames are not listed; click them in the picture instead.',
          ),
        );
      rows.forEach(function (e) {
        var row = el('div', 'el');
        row.appendChild(el('b', '', (e.role || e.tag) + ' · ' + (e.name || '(no name)')));
        var acts = el('span');
        var check = el('button', 'btn', 'Check');
        check.type = 'button';
        check.title = 'Add a check that this is shown';
        check.addEventListener('click', function () {
          push({
            t: 'assert',
            what: 'visible',
            x: Math.round(e.box.x + e.box.w / 2),
            y: Math.round(e.box.y + e.box.h / 2),
          });
          flash('Added a check');
        });
        var copy = el('button', 'btn', 'Copy');
        copy.type = 'button';
        copy.title = 'Copy the target a step would use';
        copy.addEventListener('click', function () {
          if (navigator.clipboard)
            navigator.clipboard.writeText(e.target).then(function () {
              flash('Copied');
            });
        });
        acts.appendChild(check);
        acts.appendChild(document.createTextNode(' '));
        acts.appendChild(copy);
        row.appendChild(acts);
        row.appendChild(el('code', '', e.target));
        row.addEventListener('mouseenter', function () {
          boxAt(e.box);
        });
        row.addEventListener('mouseleave', function () {
          hl.hidden = true;
        });
        inspBody.appendChild(row);
      });
    } else {
      hl.hidden = true;
      var lines = con.filter(function (c) {
        return !q || (c.kind + ' ' + c.text).toLowerCase().indexOf(q) >= 0;
      });
      if (!lines.length)
        inspBody.appendChild(
          el(
            'p',
            'mut',
            con.length ? 'Nothing matches.' : 'The page has said nothing in its console.',
          ),
        );
      lines.forEach(function (c) {
        inspBody.appendChild(el('div', 'ln ' + c.kind, c.kind + ': ' + c.text));
      });
    }
  }
  var inspPoint = null;
  function askInspect(p) {
    inspAsk = Date.now();
    var body = { n: ++inspN };
    if (p && typeof p.x === 'number') {
      body.x = p.x;
      body.y = p.y;
    }
    post('/inspect', body);
  }
  function showTab() {
    [].forEach.call(insp.querySelectorAll('[data-tab]'), function (o) {
      o.classList.toggle('on', o.getAttribute('data-tab') === inspTab);
    });
  }
  // the panel is open only while Inspect is the mode: the picture stays whole beside it, and leaving the mode puts everything back
  function setInspector(on) {
    if (!insp) return;
    insp.hidden = !on;
    hl.hidden = true;
    if (on) {
      inspTab = 'sel';
      showTab();
      inspN = Math.max(inspN, inspSeen + 1);
      inspData = null;
      inspPoint = null;
      drawInspector();
      askInspect(null);
    }
  }
  // the outline under the pointer comes from the list already fetched, so it follows the pointer without a round trip
  function hoverOutline(p) {
    var best = null;
    ((inspData && inspData.elements) || []).forEach(function (e) {
      var b = e.box;
      if (!b || p.x < b.x || p.y < b.y || p.x > b.x + b.w || p.y > b.y + b.h) return;
      if (!best || b.w * b.h < best.box.w * best.box.h) best = e;
    });
    boxAt(best && best.box);
  }
  function row(label, value) {
    var d = document.createDocumentFragment();
    d.appendChild(el('dt', '', label));
    d.appendChild(el('dd', '', value));
    return d;
  }
  function selectedView() {
    var a = inspData && inspData.at;
    if (!a) {
      inspBody.appendChild(
        el(
          'p',
          'mut',
          inspPoint
            ? 'Looking at it…'
            : 'Point at something in the page and click it. Nothing is recorded and the page does not get the click.',
        ),
      );
      return;
    }
    var box = el('div', 'sel');
    box.appendChild(el('h3', '', (a.role || a.tag) + ' · ' + (a.name || '(no name)')));
    var dl = el('dl');
    dl.appendChild(row('Element', '<' + a.tag + '>'));
    if (a.text) dl.appendChild(row('Text', a.text));
    var st = [a.visible ? 'shown' : 'hidden', a.enabled ? 'enabled' : 'disabled'];
    if (a.checked !== null) st.push(a.checked ? 'ticked' : 'not ticked');
    dl.appendChild(row('State', st.join(', ')));
    Object.keys(a.attrs || {}).forEach(function (k) {
      dl.appendChild(row(k, a.attrs[k]));
    });
    box.appendChild(dl);
    if (a.frame)
      box.appendChild(
        el('p', 'mut', 'It is inside a frame. Its targets are as a step would use them there.'),
      );
    box.appendChild(el('b', '', 'How a step finds it'));
    if (!(a.targets || []).length)
      box.appendChild(el('p', 'mut', 'Nothing reliable: try a check on it.'));
    (a.targets || []).forEach(function (t, i) {
      var r = el('div', 'tgt');
      r.appendChild(el('code', '', t));
      var c = el('button', 'btn sm', 'Copy');
      c.type = 'button';
      c.addEventListener('click', function () {
        if (navigator.clipboard)
          navigator.clipboard.writeText(t).then(function () {
            flash('Copied');
          });
      });
      r.appendChild(c);
      if (i === 0) r.title = 'The first is the one a step would use';
      box.appendChild(r);
    });
    var acts = el('div', 'acts');
    [
      ['Check it is shown', 'visible'],
      ['Check its text', 'text'],
      ['Hover over it', 'hover'],
    ].forEach(function (x) {
      var b = el('button', 'btn sm', x[0]);
      b.type = 'button';
      b.addEventListener('click', function () {
        push({ t: 'assert', what: x[1], x: inspPoint.x, y: inspPoint.y });
        flash(x[1] === 'hover' ? 'Added a hover' : 'Added a check');
      });
      acts.appendChild(b);
    });
    box.appendChild(acts);
    inspBody.appendChild(box);
    if (a.box) boxAt(a.box);
  }
  var inspN = 0;
  function gotInspect(r) {
    inspSeen = r.n;
    // a fresh look at the page (it changed) does not forget what was pointed at, while it is still the same page
    if (!r.at && inspData && inspData.at && inspData.url === r.url) r.at = inspData.at;
    inspData = r;
    drawInspector();
  }
  if (insp) {
    document.getElementById('rinsprefresh').addEventListener('click', function () {
      askInspect(inspPoint);
    });
    inspFilter.addEventListener('input', drawInspector);
    [].forEach.call(insp.querySelectorAll('[data-tab]'), function (b) {
      b.addEventListener('click', function () {
        inspTab = b.getAttribute('data-tab');
        showTab();
        drawInspector();
      });
    });
  }

  function poll() {
    if (over && shown === 'ended') return;
    fetch(base + '/state?seen=' + inspSeen, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (s) {
        shown = s.status;
        if (s.w) vw = s.w;
        if (s.h) vh = s.h;
        drawSteps(s.steps || []);
        if (s.inspect) gotInspect(s.inspect);
        // a page that changed while the inspector is open is looked at again once it has had a moment to load
        if (
          insp &&
          !insp.hidden &&
          s.url &&
          inspData &&
          s.url !== inspData.url &&
          Date.now() - inspAsk > 2500
        ) {
          inspAsk = Date.now();
          setTimeout(askInspect, 800);
        }
        showChoice(s.choice);
        // what the browser wants the person to know: a sign-in page it went through, a password a proxy or site asked for (text, never markup)
        if (hint && s.notice && s.notice.text && s.notice.text !== hintSeen) {
          hintSeen = s.notice.text;
          hintText.textContent = s.notice.text;
          hint.className = 'rec-hint' + (s.notice.kind === 'sso' ? '' : ' warn');
          hint.hidden = false;
        }
        tell({
          type: 'vantageprobe-live',
          status: s.status,
          error: s.error,
          drawn: drew,
          steps: s.steps || [],
          results: s.results || [],
          url: s.url,
        });
        if (s.url && document.activeElement !== addr && addr.value !== s.url) addr.value = s.url;
        if (s.title) document.title = s.title + ' · Recording';
        if (s.seq !== seq) {
          seq = s.seq;
          if (seq > 0) draw();
        }
        if (s.status === 'failed') {
          over = true;
          say(s.error || 'The browser could not be started.', true);
          return;
        }
        if (s.status === 'ended') {
          over = true;
          say(
            'This recording has ended. ' +
              (s.steps && s.steps.length ? 'Use Finish and edit to keep the steps.' : ''),
          );
          return;
        }
        if (!drew && s.status === 'pending') say('Waiting for the agent to start a browser…');
        else if (!drew) say('Opening the page…');
        setTimeout(poll, 150);
      })
      .catch(function () {
        setTimeout(poll, 1000);
      });
  }

  function leave(to) {
    // Finish waits for the browser to record what it is holding (the server asks it to); a cancel has no use for the steps
    post('/stop', to ? { cancel: 'true' } : {}).then(function (r) {
      if (to) location.href = to;
      else
        r.json().then(function (j) {
          location.href = j.editor;
        });
    });
  }
  if (done)
    done.addEventListener('click', function () {
      done.disabled = true;
      leave();
    });
  if (cancel)
    cancel.addEventListener('click', function () {
      leave('/tests/builder');
    });

  /* ---- embedded in the editor: what happens here is told to it, and it asks for steps to be tried here ---- */
  function tell(msg) {
    if (embed && window.parent !== window) window.parent.postMessage(msg, location.origin);
  }
  if (embed)
    window.addEventListener('message', function (e) {
      if (e.origin !== location.origin || !e.data) return;
      var m = e.data;
      var fail = function (r) {
        if (!r.ok)
          r.json().then(function (x) {
            tell({ type: 'vantageprobe-error', message: x.error || 'That could not be done.' });
          });
      };
      if (m.type === 'vantageprobe-run')
        post('/run', {
          steps: JSON.stringify(m.steps),
          from: m.from,
          to: m.to === undefined ? '' : m.to,
          run: m.run,
          fresh: m.fresh ? 'true' : 'false',
        }).then(fail);
      if (m.type === 'vantageprobe-reset') post('/reset').then(fail);
      if (m.type === 'vantageprobe-probe')
        post('/probe', {
          targets: JSON.stringify(m.targets),
          n: m.n,
          hidden: m.hidden ? 'true' : 'false',
        }).then(fail);
      if (m.type === 'vantageprobe-flush')
        post('/flush')
          .then(function (r) {
            return r.ok ? r.json() : { steps: null };
          })
          .catch(function () {
            return { steps: null };
          })
          .then(function (j) {
            tell({ type: 'vantageprobe-flushed', steps: j.steps });
          });
      if (m.type === 'vantageprobe-stop') post('/stop');
    });
  poll();
})();
