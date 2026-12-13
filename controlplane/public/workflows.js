/* The workflow canvas: steps as boxes, connections as lines. Drag a box to move it; drag from the round handle under a box to another box to
   connect them (the panel does the same with a list, for the keyboard); select a box to change what it does. Nothing is saved until Save. */
(function () {
  var root = document.getElementById('wf');
  if (!root) return;
  var D = JSON.parse(root.getAttribute('data-wf'));
  var g = D.graph;
  var W = 210; // width of a box
  var KIND = {
    trigger: 'Alert',
    request: 'Request',
    lookup: 'Lookup',
    condition: 'Condition',
    wait: 'Wait',
    notify: 'Notify',
    ai: 'Ask a model',
  };
  var BRANCH_NAME = { ok: 'Succeeded', error: 'Failed', yes: 'Yes', no: 'No' };
  var BRANCH_IF = { ok: 'If it succeeds', error: 'If it fails', yes: 'If yes', no: 'If no' };
  var RESULT_NAME = { ok: 'Succeeded', error: 'Failed', skipped: 'Would run' };
  var selected = null,
    dirty = false,
    results = {},
    lastField = null,
    link = null;

  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'class') e.className = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] !== null && attrs[k] !== undefined)
        e.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    }
    [].concat(kids === undefined ? [] : kids).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  }
  function slug(name) {
    var s = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return /^[a-z]/.test(s) ? s.slice(0, 32) : ('n_' + s).slice(0, 32);
  }
  function byId(id) {
    for (var i = 0; i < g.nodes.length; i++) if (g.nodes[i].id === id) return g.nodes[i];
    return null;
  }
  function touch() {
    dirty = true;
    status('Unsaved changes');
    drawAll();
  }

  // ---- layout of the page ----
  var stage = h('div', { class: 'wf-stage' });
  var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'wf-lines');
  stage.appendChild(svg);
  var canvas = h('div', { class: 'wf-canvas', tabindex: '-1' }, [stage]);
  var panel = h('div', { class: 'wf-panel', 'aria-live': 'polite' });
  var statusEl = h('span', { class: 'mut wf-status', role: 'status' });
  var nameIn = h('input', {
    type: 'text',
    maxlength: '80',
    value: D.name,
    'aria-label': 'Workflow name',
    oninput: touch,
  });
  var onIn = h(
    'select',
    { 'aria-label': 'Alert event', onchange: touch },
    [
      ['firing', 'Opens'],
      ['ok', 'Recovers'],
      ['both', 'Opens or recovers'],
    ].map(function (o) {
      return h('option', { value: o[0], selected: D.on_state === o[0] }, o[1]);
    }),
  );
  function pick(label, list, value, nameOf) {
    return h(
      'select',
      { 'aria-label': label, onchange: touch },
      [h('option', { value: '' }, 'Any')].concat(
        list.map(function (x) {
          return h('option', { value: x.id, selected: value === x.id }, nameOf(x));
        }),
      ),
    );
  }
  var ruleIn = pick('Alert rule', D.rules, D.rule_id, function (x) {
    return x.name;
  });
  var checkIn = pick('Check', D.checks, D.check_id, function (x) {
    return x.name;
  });
  var tagIn = h('input', {
    type: 'text',
    placeholder: 'Any',
    value: D.tag,
    maxlength: '64',
    'aria-label': 'Tag',
    oninput: touch,
  });
  var CHECK_KINDS = [
    ['', 'Any'],
    ['http', 'HTTP'],
    ['browser', 'Browser'],
    ['api', 'API'],
    ['tcp', 'TCP'],
    ['dns', 'DNS'],
    ['ping', 'Ping'],
    ['traceroute', 'Traceroute'],
    ['heartbeat', 'Heartbeat'],
  ];
  var typeIn = h(
    'select',
    { 'aria-label': 'Kind of check', onchange: touch },
    CHECK_KINDS.map(function (t) {
      return h('option', { value: t[0], selected: D.check_type === t[0] }, t[1]);
    }),
  );
  var enabledIn = h('input', { type: 'checkbox', checked: D.enabled, onchange: touch });
  var saveBtn = h('button', { class: 'btn pri', type: 'button', onclick: save }, 'Save');
  var testBtn = h('button', { class: 'btn', type: 'button', onclick: test }, 'Test run');
  function labelled(text, control) {
    return h('label', { class: 'wf-scope' }, [h('span', {}, text), control]);
  }
  var bar = h('div', { class: 'card wf-bar' }, [
    h('div', { class: 'wf-row' }, [
      labelled('Name', nameIn),
      h('label', { class: 'wf-check' }, [enabledIn, ' On']),
      saveBtn,
      testBtn,
      statusEl,
    ]),
    h('div', { class: 'wf-row' }, [
      h('span', { class: 'wf-lead' }, 'Runs when an alert'),
      labelled('Event', onIn),
      labelled('Rule', ruleIn),
      labelled('Check', checkIn),
      labelled('Tag', tagIn),
      labelled('Kind of check', typeIn),
    ]),
    h(
      'div',
      { class: 'wf-row' },
      [h('span', { class: 'wf-lead' }, 'Add a step')].concat(
        ['request', 'lookup', 'condition', 'wait', 'notify', 'ai'].map(function (t) {
          return h(
            'button',
            {
              class: 'btn',
              type: 'button',
              onclick: function () {
                addNode(t);
              },
            },
            KIND[t],
          );
        }),
      ),
    ),
  ]);
  root.textContent = '';
  root.appendChild(bar);
  root.appendChild(h('div', { class: 'wf-main' }, [canvas, panel]));

  function status(t, bad) {
    statusEl.textContent = t;
    statusEl.className = 'wf-status ' + (bad ? 'wf-bad' : 'mut');
  }

  // ---- drawing ----
  var els = {};
  function summary(n) {
    var c = n.config || {};
    if (n.type === 'request' || n.type === 'lookup')
      return (
        (c.method || (n.type === 'lookup' ? 'GET' : 'POST')) + ' ' + (c.url || '(no address yet)')
      );
    if (n.type === 'condition') return (c.left || '?') + ' ' + opText(c.op) + ' ' + (c.right || '');
    if (n.type === 'wait')
      return (
        (c.seconds || '?') +
        ' seconds' +
        (c.stop_if_recovered ? ', stops if the alert recovers' : '')
      );
    if (n.type === 'ai') return c.prompt ? c.prompt : '(write what to ask)';
    if (n.type === 'notify') {
      var ch = D.channels.filter(function (x) {
        return x.id === c.channel_id;
      })[0];
      return ch ? 'to ' + ch.name : '(choose a channel)';
    }
    return (
      'When the alert ' +
      (onIn.value === 'ok' ? 'recovers' : onIn.value === 'both' ? 'opens or recovers' : 'opens')
    );
  }
  var OPS = {
    eq: 'is',
    ne: 'is not',
    contains: 'contains',
    matches: 'matches',
    empty: 'is empty',
    notempty: 'is not empty',
    gt: 'is greater than',
    lt: 'is less than',
  };
  function cap(t) {
    return t.charAt(0).toUpperCase() + t.slice(1);
  }
  function opText(o) {
    return OPS[o] || '?';
  }
  function drawNode(n) {
    var e = els[n.id];
    if (!e) {
      e = h('div', { class: 'wf-node', tabindex: '0', 'data-id': n.id, role: 'button' });
      e.addEventListener('pointerdown', function (ev) {
        if (ev.target.closest('.wf-port')) return;
        select(n.id);
        var sx = ev.clientX,
          sy = ev.clientY,
          ox = n.x,
          oy = n.y,
          moved = false;
        function mv(m) {
          if (Math.abs(m.clientX - sx) + Math.abs(m.clientY - sy) > 3) moved = true;
          n.x = Math.max(0, Math.round(ox + m.clientX - sx));
          n.y = Math.max(0, Math.round(oy + m.clientY - sy));
          place(n);
          lines();
        }
        function up() {
          removeEventListener('pointermove', mv);
          removeEventListener('pointerup', up);
          if (moved) {
            dirty = true;
            status('Unsaved changes');
            size();
          }
        }
        addEventListener('pointermove', mv);
        addEventListener('pointerup', up);
        ev.preventDefault();
      });
      e.addEventListener('keydown', function (ev) {
        var step = ev.shiftKey ? 40 : 10;
        var d = {
          ArrowLeft: [-step, 0],
          ArrowRight: [step, 0],
          ArrowUp: [0, -step],
          ArrowDown: [0, step],
        }[ev.key];
        if (d) {
          n.x = Math.max(0, n.x + d[0]);
          n.y = Math.max(0, n.y + d[1]);
          place(n);
          lines();
          dirty = true;
          status('Unsaved changes');
          ev.preventDefault();
        } else if ((ev.key === 'Delete' || ev.key === 'Backspace') && n.type !== 'trigger') {
          removeNode(n.id);
          ev.preventDefault();
        } else if (ev.key === 'Enter' || ev.key === ' ') {
          select(n.id);
          ev.preventDefault();
        }
      });
      els[n.id] = e;
      stage.appendChild(e);
    }
    e.className =
      'wf-node wf-' +
      n.type +
      (selected === n.id ? ' on' : '') +
      (results[n.id] ? ' r-' + results[n.id].status : '');
    e.setAttribute('aria-label', KIND[n.type] + ': ' + n.name);
    e.textContent = '';
    if (n.type !== 'trigger') e.appendChild(h('span', { class: 'wf-in', 'aria-hidden': 'true' }));
    e.appendChild(h('div', { class: 'wf-kind' }, KIND[n.type]));
    e.appendChild(h('div', { class: 'wf-name' }, n.name));
    e.appendChild(h('div', { class: 'wf-sum mut' }, summary(n)));
    if (results[n.id])
      e.appendChild(
        h(
          'div',
          { class: 'wf-res' },
          (RESULT_NAME[results[n.id].status] || results[n.id].status) +
            ' · ' +
            results[n.id].ms +
            ' ms',
        ),
      );
    var br = branches(n);
    var ports = h('div', { class: 'wf-ports' });
    br.forEach(function (b, bi) {
      var p = h(
        'button',
        {
          type: 'button',
          class: 'wf-port wf-p-' + b,
          'data-branch': b,
          title:
            'Drag to the step that comes next ' + (br.length > 1 ? 'when: ' + BRANCH_NAME[b] : ''),
          'aria-label': 'Connect "' + BRANCH_NAME[b] + '" to another step: choose it in the panel',
          onclick: function () {
            select(n.id);
          },
        },
        br.length > 1 ? BRANCH_NAME[b] : '',
      );
      p.style.left = ((bi + 1) / (br.length + 1)) * 100 + '%'; // where the lines leave from
      p.addEventListener('pointerdown', function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        startLink(n, b, ev);
      });
      ports.appendChild(p);
    });
    e.appendChild(ports);
    place(n);
  }
  function branches(n) {
    return D.branches[n.type] || ['ok'];
  }
  function place(n) {
    var e = els[n.id];
    e.style.left = n.x + 'px';
    e.style.top = n.y + 'px';
    e.style.width = W + 'px';
  }
  function portPos(n, b) {
    var e = els[n.id],
      br = branches(n),
      i = br.indexOf(b);
    return [n.x + (W * (i + 1)) / (br.length + 1), n.y + e.offsetHeight];
  }
  function lines() {
    svg.textContent = '';
    g.edges.forEach(function (ed) {
      var a = byId(ed.from),
        b = byId(ed.to);
      if (!a || !b || !els[a.id] || !els[b.id]) return;
      var br = ed.branch || (a.type === 'condition' ? 'yes' : 'ok');
      var p = portPos(a, br),
        x2 = b.x + W / 2,
        y2 = b.y;
      var dy = Math.max(40, Math.abs(y2 - p[1]) / 2);
      var d =
        'M' +
        p[0] +
        ' ' +
        p[1] +
        ' C' +
        p[0] +
        ' ' +
        (p[1] + dy) +
        ' ' +
        x2 +
        ' ' +
        (y2 - dy) +
        ' ' +
        x2 +
        ' ' +
        y2;
      var path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('d', d);
      path.setAttribute('class', 'wf-edge wf-e-' + br);
      path.setAttribute('marker-end', 'url(#wf-arrow)');
      svg.appendChild(path);
    });
    if (link) {
      var q = document.createElementNS(svg.namespaceURI, 'path');
      q.setAttribute(
        'd',
        'M' + link.from[0] + ' ' + link.from[1] + ' L' + link.to[0] + ' ' + link.to[1],
      );
      q.setAttribute('class', 'wf-edge wf-pending');
      svg.appendChild(q);
    }
    var defs = document.createElementNS(svg.namespaceURI, 'defs');
    defs.innerHTML =
      '<marker id="wf-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="wf-head"/></marker>';
    svg.appendChild(defs);
  }
  function size() {
    var w = 760,
      hgt = 480;
    g.nodes.forEach(function (n) {
      w = Math.max(w, n.x + W + 80);
      hgt = Math.max(hgt, n.y + (els[n.id] ? els[n.id].offsetHeight : 90) + 80);
    });
    stage.style.width = w + 'px';
    stage.style.height = hgt + 'px';
    svg.setAttribute('width', w);
    svg.setAttribute('height', hgt);
  }
  function drawAll() {
    Object.keys(els).forEach(function (id) {
      if (!byId(id)) {
        els[id].remove();
        delete els[id];
      }
    });
    g.nodes.forEach(drawNode);
    size();
    lines();
    drawPanel();
  }

  // ---- connecting ----
  function startLink(n, b, ev) {
    var rect = stage.getBoundingClientRect();
    function at(m) {
      return [m.clientX - rect.left, m.clientY - rect.top];
    }
    link = { from: portPos(n, b), to: at(ev) };
    function mv(m) {
      link.to = at(m);
      lines();
    }
    function up(m) {
      removeEventListener('pointermove', mv);
      removeEventListener('pointerup', up);
      var t = document.elementFromPoint(m.clientX, m.clientY);
      var box = t && t.closest ? t.closest('.wf-node') : null;
      link = null;
      if (box && box.getAttribute('data-id') !== n.id)
        connect(n.id, b, box.getAttribute('data-id'));
      else lines();
    }
    addEventListener('pointermove', mv);
    addEventListener('pointerup', up);
  }
  function connect(from, branch, to) {
    var f = byId(from);
    var def = f.type === 'condition' ? 'yes' : 'ok';
    var dup = g.edges.some(function (e) {
      return e.from === from && e.to === to && (e.branch || def) === branch;
    });
    if (dup) return drawAll();
    if (reaches(to, from)) {
      status('That would lead back to an earlier step, and a run must end.', true);
      return drawAll();
    }
    var ed = { from: from, to: to };
    if (branch !== def) ed.branch = branch;
    g.edges.push(ed);
    touch();
  }
  function reaches(a, b) {
    var seen = {},
      todo = [a];
    while (todo.length) {
      var x = todo.pop();
      if (x === b) return true;
      if (seen[x]) continue;
      seen[x] = 1;
      g.edges.forEach(function (e) {
        if (e.from === x) todo.push(e.to);
      });
    }
    return false;
  }

  // ---- adding, removing ----
  function addNode(type) {
    var i = 1,
      id;
    do id = type + i++;
    while (byId(id));
    var below = 40;
    g.nodes.forEach(function (n) {
      below = Math.max(below, n.y + (els[n.id] ? els[n.id].offsetHeight : 130) + 70);
    });
    var cfg = {};
    if (type === 'request') cfg = { method: 'POST', url: '', body: '' };
    if (type === 'lookup') cfg = { method: 'GET', url: '', extract: [] };
    if (type === 'condition') cfg = { left: '', op: 'eq', right: '' };
    if (type === 'wait') cfg = { seconds: 300, stop_if_recovered: true };
    if (type === 'ai') cfg = { prompt: '', system: '' };
    if (type === 'notify') cfg = { channel_id: D.channels[0] ? D.channels[0].id : '', message: '' };
    var base = KIND[type],
      name = base,
      k = 2;
    while (
      g.nodes.some(function (n) {
        return slug(n.name) === slug(name);
      })
    )
      name = base + ' ' + k++;
    g.nodes.push({ id: id, type: type, name: name, x: 40, y: below, config: cfg });
    selected = id;
    touch();
    canvas.scrollTop = canvas.scrollHeight;
  }
  function removeNode(id) {
    g.nodes = g.nodes.filter(function (n) {
      return n.id !== id;
    });
    g.edges = g.edges.filter(function (e) {
      return e.from !== id && e.to !== id;
    });
    if (selected === id) selected = null;
    touch();
  }
  function select(id) {
    selected = id;
    drawAll();
  }
  canvas.addEventListener('pointerdown', function (e) {
    if (e.target === canvas || e.target === stage || e.target === svg) {
      selected = null;
      drawAll();
    }
  });

  // ---- the panel ----
  function field(label, input, hint) {
    return h('label', { class: 'wf-f' }, [
      h('span', {}, label),
      input,
      hint ? h('small', { class: 'mut' }, hint) : null,
    ]);
  }
  function text(value, on, ph, area) {
    var e = h(area ? 'textarea' : 'input', {
      type: area ? false : 'text',
      rows: area ? '4' : false,
      placeholder: ph || '',
      spellcheck: 'false',
    });
    e.value = value || '';
    e.addEventListener('input', function () {
      on(e.value);
    });
    e.addEventListener('focus', function () {
      lastField = e;
    });
    return e;
  }
  function rows(list, cols, fresh, onChange) {
    var box = h('div', { class: 'wf-rows' });
    list.forEach(function (row, i) {
      var line = h('div', { class: 'wf-line2' });
      cols.forEach(function (c) {
        line.appendChild(
          text(
            row[c[0]],
            function (v) {
              row[c[0]] = v;
              onChange(false);
            },
            c[1],
          ),
        );
      });
      line.appendChild(
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            'aria-label': 'Remove',
            onclick: function () {
              list.splice(i, 1);
              onChange(true);
            },
          },
          '×',
        ),
      );
      box.appendChild(line);
    });
    box.appendChild(
      h(
        'button',
        {
          type: 'button',
          class: 'btn',
          onclick: function () {
            list.push(fresh());
            onChange(true);
          },
        },
        'Add',
      ),
    );
    return box;
  }
  function available(excludeId) {
    var out = D.fields.map(function (f) {
      return { name: f.name, desc: f.desc };
    });
    g.nodes.forEach(function (n) {
      if (n.id === excludeId) return;
      if (n.type === 'ai') {
        out.push({ name: slug(n.name) + '_text', desc: 'the answer of the step "' + n.name + '"' });
        return;
      }
      if (n.type !== 'request' && n.type !== 'lookup') return;
      var s = slug(n.name);
      ['status', 'ok', 'body']
        .concat(
          (n.config.extract || []).map(function (x) {
            return x.name;
          }),
        )
        .forEach(function (k) {
          if (k) out.push({ name: s + '_' + k, desc: 'from the step "' + n.name + '"' });
        });
    });
    return out;
  }
  function insert(name) {
    if (!lastField || !document.body.contains(lastField)) return;
    var f = lastField,
      s = f.selectionStart || f.value.length,
      e = f.selectionEnd || s;
    var tok = '{{' + name + '}}';
    f.value = f.value.slice(0, s) + tok + f.value.slice(e);
    f.focus();
    f.selectionStart = f.selectionEnd = s + tok.length;
    f.dispatchEvent(new Event('input'));
  }
  function drawPanel() {
    panel.textContent = '';
    var n = selected ? byId(selected) : null;
    if (!n) {
      panel.appendChild(
        h('div', {}, [
          h('h3', {}, 'How it works'),
          h(
            'p',
            { class: 'mut' },
            'The workflow starts at the Alert box when an alert in its scope opens or recovers, and follows the lines.',
          ),
          h(
            'p',
            { class: 'mut' },
            'A Request or Lookup calls another service and can keep parts of the answer. A Condition chooses between yes and no. A Wait pauses, and can stop if the alert has recovered. Notify tells one of your alert channels.',
          ),
          h(
            'p',
            { class: 'mut' },
            'Anything in {{double braces}} is filled in when it runs: the alert’s fields, what earlier steps kept, and your secrets as {{secret.NAME}}.',
          ),
          h(
            'p',
            { class: 'mut' },
            'Select a step to change it. Test run uses sample data and sends nothing.',
          ),
        ]),
      );
      return;
    }
    var c = n.config;
    panel.appendChild(h('h3', {}, KIND[n.type]));
    if (n.type !== 'trigger')
      panel.appendChild(
        field(
          'Name',
          text(n.name, function (v) {
            n.name = v;
            dirty = true;
            status('Unsaved changes');
            if (els[n.id]) els[n.id].querySelector('.wf-name').textContent = v;
          }),
          'What it returns is named after this: “Find ticket” keeping “id” gives {{find_ticket_id}}.',
        ),
      );
    if (n.type === 'request' || n.type === 'lookup') {
      var m = h(
        'select',
        {
          onchange: function () {
            c.method = m.value;
            touch();
          },
        },
        ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(function (x) {
          return h(
            'option',
            { value: x, selected: (c.method || (n.type === 'lookup' ? 'GET' : 'POST')) === x },
            x,
          );
        }),
      );
      panel.appendChild(field('Method', m));
      panel.appendChild(
        field(
          'Address',
          text(
            c.url,
            function (v) {
              c.url = v;
              dirty = true;
              refreshSummary(n);
            },
            'https://…',
          ),
        ),
      );
      panel.appendChild(h('div', { class: 'wf-sec' }, 'Headers'));
      c.headers = c.headers || [];
      panel.appendChild(
        rows(
          c.headers,
          [
            ['name', 'Name'],
            ['value', 'Value'],
          ],
          function () {
            return { name: '', value: '' };
          },
          function (re) {
            dirty = true;
            if (re) drawPanel();
          },
        ),
      );
      if ((c.method || (n.type === 'lookup' ? 'GET' : 'POST')) !== 'GET' && c.method !== 'DELETE')
        panel.appendChild(
          field(
            'Body',
            text(
              c.body,
              function (v) {
                c.body = v;
                dirty = true;
              },
              '{"title":"{{check}} is failing"}',
              true,
            ),
          ),
        );
      panel.appendChild(h('div', { class: 'wf-sec' }, 'Keep from the answer'));
      c.extract = c.extract || [];
      panel.appendChild(
        rows(
          c.extract,
          [
            ['name', 'Name'],
            ['path', 'Path, such as result.id or items[0].number'],
          ],
          function () {
            return { name: '', path: '' };
          },
          function (re) {
            dirty = true;
            if (re) touch();
          },
        ),
      );
      panel.appendChild(h('p', { class: 'mut' }, 'Always kept: status, ok (true/false) and body.'));
    } else if (n.type === 'condition') {
      panel.appendChild(
        field(
          'Value',
          text(
            c.left,
            function (v) {
              c.left = v;
              dirty = true;
              refreshSummary(n);
            },
            '{{find_ticket_count}}',
          ),
        ),
      );
      var op = h(
        'select',
        {
          onchange: function () {
            c.op = op.value;
            touch();
          },
        },
        D.ops.map(function (o) {
          return h('option', { value: o, selected: c.op === o }, cap(OPS[o]));
        }),
      );
      panel.appendChild(field('Compare', op));
      if (c.op !== 'empty' && c.op !== 'notempty')
        panel.appendChild(
          field(
            'Compared with',
            text(c.right, function (v) {
              c.right = v;
              dirty = true;
              refreshSummary(n);
            }),
          ),
        );
    } else if (n.type === 'wait') {
      var sec = text(String(c.seconds || ''), function (v) {
        c.seconds = Number(v);
        dirty = true;
        refreshSummary(n);
      });
      panel.appendChild(field('Seconds', sec, 'Up to 3600.'));
      var stop = h('input', {
        type: 'checkbox',
        checked: !!c.stop_if_recovered,
        onchange: function () {
          c.stop_if_recovered = stop.checked;
          touch();
        },
      });
      panel.appendChild(
        h('label', { class: 'wf-check' }, [stop, ' Stop here if the alert has recovered by then']),
      );
    } else if (n.type === 'ai') {
      panel.appendChild(
        field(
          'Question',
          text(
            c.prompt,
            function (v) {
              c.prompt = v;
              dirty = true;
              refreshSummary(n);
            },
            'Summarise this failure in two sentences for a ticket: {{check}} {{error}}',
            true,
          ),
          'Sent to the team’s model with the values filled in; credentials are hidden first. Its answer is {{' +
            slug(n.name) +
            '_text}} for the steps after it.',
        ),
      );
      panel.appendChild(
        field(
          'Instructions (optional)',
          text(
            c.system,
            function (v) {
              c.system = v;
              dirty = true;
            },
            'e.g. You write for an on-call engineer. No more than 60 words.',
            true,
          ),
        ),
      );
      panel.appendChild(
        h('p', { class: 'mut' }, 'Needs the model connection under Settings → Model connection.'),
      );
    } else if (n.type === 'notify') {
      var ch = h(
        'select',
        {
          onchange: function () {
            c.channel_id = ch.value;
            touch();
          },
        },
        [h('option', { value: '' }, 'Choose…')].concat(
          D.channels.map(function (x) {
            return h('option', { value: x.id, selected: c.channel_id === x.id }, x.name);
          }),
        ),
      );
      panel.appendChild(field('Channel', ch));
      panel.appendChild(
        field(
          'Message',
          text(
            c.message,
            function (v) {
              c.message = v;
              dirty = true;
            },
            'Leave empty to send the alert’s own message',
            true,
          ),
        ),
      );
    }
    if (n.type !== 'trigger' && n.type !== 'wait') {
      var ins = h(
        'select',
        {
          'aria-label': 'Insert a value',
          onchange: function () {
            if (ins.value) insert(ins.value);
            ins.value = '';
          },
        },
        [h('option', { value: '' }, 'Insert a value into the field you were typing in…')].concat(
          available(n.id).map(function (f) {
            return h('option', { value: f.name, title: f.desc }, '{{' + f.name + '}} · ' + f.desc);
          }),
          D.secrets.map(function (s) {
            return h('option', { value: 'secret.' + s }, '{{secret.' + s + '}} · a secret');
          }),
        ),
      );
      panel.appendChild(ins);
    }
    // what comes next
    panel.appendChild(h('div', { class: 'wf-sec' }, 'What comes next'));
    branches(n).forEach(function (b) {
      var def = n.type === 'condition' ? 'yes' : 'ok';
      var mine = g.edges.filter(function (e) {
        return e.from === n.id && (e.branch || def) === b;
      });
      var label = branches(n).length > 1 ? BRANCH_IF[b] : 'Then';
      var box = h('div', { class: 'wf-next' }, [h('b', {}, label)]);
      mine.forEach(function (e) {
        var t = byId(e.to);
        box.appendChild(
          h('div', { class: 'wf-line2' }, [
            h('span', {}, '→ ' + (t ? t.name : '?')),
            h(
              'button',
              {
                type: 'button',
                class: 'btn',
                'aria-label': 'Remove this connection',
                onclick: function () {
                  g.edges.splice(g.edges.indexOf(e), 1);
                  touch();
                },
              },
              '×',
            ),
          ]),
        );
      });
      var add = h(
        'select',
        {
          'aria-label': 'Connect ' + label + ' to',
          onchange: function () {
            if (add.value) connect(n.id, b, add.value);
          },
        },
        [h('option', { value: '' }, 'Connect to…')].concat(
          g.nodes
            .filter(function (x) {
              return x.id !== n.id && x.type !== 'trigger';
            })
            .map(function (x) {
              return h('option', { value: x.id }, x.name);
            }),
        ),
      );
      box.appendChild(add);
      panel.appendChild(box);
    });
    var r = results[n.id];
    if (r) {
      panel.appendChild(h('div', { class: 'wf-sec' }, 'Test run'));
      if (r.error) panel.appendChild(h('div', { class: 'wf-err' }, r.error));
      panel.appendChild(h('pre', { class: 'wf-detail' }, JSON.stringify(r.detail, null, 2)));
    }
    if (n.type !== 'trigger')
      panel.appendChild(
        h(
          'p',
          {},
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              onclick: function () {
                removeNode(n.id);
              },
            },
            'Delete this step',
          ),
        ),
      );
  }
  function refreshSummary(n) {
    var e = els[n.id];
    if (e) e.querySelector('.wf-sum').textContent = summary(n);
    status('Unsaved changes');
    lines();
  }

  // ---- saving and trying ----
  function body() {
    return JSON.stringify({
      name: nameIn.value,
      description: D.description,
      enabled: enabledIn.checked,
      on_state: onIn.value,
      rule_id: ruleIn.value,
      check_id: checkIn.value,
      tag: tagIn.value,
      check_type: typeIn.value,
      graph: g,
    });
  }
  function save() {
    status('Saving…');
    return fetch('/workflows/' + D.id, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: body(),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return [r.ok, j];
        });
      })
      .then(function (x) {
        if (x[0]) {
          dirty = false;
          status('Saved');
          return true;
        }
        status(x[1].error || 'Could not save', true);
        return false;
      })
      .catch(function () {
        status('Could not reach the server', true);
        return false;
      });
  }
  function test() {
    (dirty ? save() : Promise.resolve(true)).then(function (ok) {
      if (!ok) return;
      status('Running a test…');
      fetch('/workflows/' + D.id + '/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ state: onIn.value === 'ok' ? 'ok' : 'firing' }),
      })
        .then(function (r) {
          return r.json();
        })
        .then(function (j) {
          if (j.error) return status(j.error, true);
          results = {};
          j.steps.forEach(function (s) {
            results[s.id] = s;
          });
          status(
            'Test run finished with sample data; nothing was sent. Select a step to see what it would send.',
          );
          drawAll();
        })
        .catch(function () {
          status('Could not run the test', true);
        });
    });
  }
  addEventListener('beforeunload', function (e) {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  drawAll();
})();
