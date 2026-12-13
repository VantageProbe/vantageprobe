/* API step builder: edits an API check's steps as a form. The check form still submits the same JSON text (#apibtext); "Edit as JSON" shows it. */
(function () {
  var root = document.getElementById('apib');
  if (!root) return;
  var ta = document.getElementById('apibtext'),
    list = document.getElementById('apibsteps'),
    say = document.getElementById('apibmsg'),
    jsonBox = document.getElementById('apibjsonbox'),
    toggle = document.getElementById('apibjson'),
    model = [];
  var METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];
  var KINDS = {
    status: { label: 'Status code', ops: ['=', '!=', '<', '>', '<=', '>='], hint: '200' },
    time: { label: 'Response time (ms)', ops: ['<', '<=', '>', '>='], hint: '800' },
    header: {
      label: 'Response header',
      name: 'content-type',
      ops: ['contains', '=', '!=', 'not_contains', 'matches', 'exists', 'not_exists'],
      hint: 'application/json',
    },
    json: {
      label: 'JSON field',
      name: '$.status',
      ops: [
        '=',
        '!=',
        'exists',
        'not_exists',
        'contains',
        'not_contains',
        'matches',
        '<',
        '>',
        '<=',
        '>=',
      ],
      hint: 'healthy',
    },
    body: { label: 'Body', ops: ['contains', 'not_contains', 'matches', '=', '!='], hint: 'ok' },
  };
  var OPNAME = {
    '=': 'Equals',
    '!=': 'Is not',
    '<': 'Is below',
    '>': 'Is above',
    '<=': 'Is at most',
    '>=': 'Is at least',
    contains: 'Contains',
    not_contains: 'Does not contain',
    matches: 'Matches (regex)',
    exists: 'Exists',
    not_exists: 'Does not exist',
  };
  var HEADER_PRESETS = [
    ['Authorization', 'Bearer {{secret.API_TOKEN}}'],
    ['Content-Type', 'application/json'],
    ['Accept', 'application/json'],
  ];
  var OPS = '=|==|!=|<=|>=|<|>|contains|not_contains|equals|matches|exists|not_exists';

  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'class') el.className = attrs[k];
      else if (k === 'text') el.textContent = attrs[k];
      else if (attrs[k] === true) el.setAttribute(k, '');
      else if (attrs[k] !== false && attrs[k] != null) el.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) {
      if (c) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return el;
  }
  function parseLine(line) {
    var m = /^(status|time)\s*(=|==|!=|<=|>=|<|>)\s*(\d+)$/i.exec(line);
    if (m) return { kind: m[1].toLowerCase(), op: m[2] === '==' ? '=' : m[2], value: m[3] };
    m = /^body\s+(contains|not_contains|matches|=|!=)\s+(.+)$/i.exec(line);
    if (m) return { kind: 'body', op: m[1].toLowerCase(), value: m[2] };
    m = new RegExp('^(header|json)\\s+(\\S+)\\s+(' + OPS + ')\\s*(.*)$', 'i').exec(line);
    if (m && (/^(exists|not_exists)$/i.test(m[3]) || m[4] !== ''))
      return {
        kind: m[1].toLowerCase(),
        name: m[2],
        op: m[3].toLowerCase() === 'equals' ? '=' : m[3].toLowerCase(),
        value: m[4],
      };
    return { kind: 'raw', text: line };
  }
  function lineOf(a) {
    if (a.kind === 'raw') return a.text;
    if (a.kind === 'status' || a.kind === 'time') return a.kind + ' ' + a.op + ' ' + a.value;
    if (a.kind === 'body') return 'body ' + a.op + ' ' + a.value;
    return (
      a.kind +
      ' ' +
      (a.name || KINDS[a.kind].name) +
      ' ' +
      a.op +
      (/^(exists|not_exists)$/.test(a.op) ? '' : ' ' + a.value)
    );
  }
  function fromJson(text) {
    var arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error('The steps must be a list.');
    return arr.map(function (s, i) {
      var lines = Array.isArray(s.assert)
        ? s.assert
        : Array.isArray(s.assertions)
          ? s.assertions.map(function (a) {
              return lineOf(a);
            })
          : [];
      var caps =
        s.capture && typeof s.capture === 'object'
          ? Object.keys(s.capture).map(function (k) {
              var spec = String(s.capture[k]),
                m = /^(json|header|regex)\s+(.+)$/i.exec(spec);
              return { name: k, from: m ? m[1].toLowerCase() : 'json', path: m ? m[2] : spec };
            })
          : [];
      return {
        name: s.name || '',
        method: String(s.method || 'GET').toUpperCase(),
        url: s.url || '',
        headers:
          s.headers && typeof s.headers === 'object'
            ? Object.keys(s.headers).map(function (k) {
                return { k: k, v: String(s.headers[k]) };
              })
            : [],
        body:
          typeof s.body === 'string'
            ? s.body
            : s.body != null
              ? JSON.stringify(s.body, null, 2)
              : '',
        asserts: lines.map(function (l) {
          return parseLine(String(l).trim());
        }),
        captures: caps,
      };
    });
  }
  function toJson() {
    return model.map(function (s, i) {
      var o = { name: s.name || 'step ' + (i + 1), method: s.method, url: s.url };
      var hd = {};
      s.headers.forEach(function (r) {
        if (r.k) hd[r.k] = r.v;
      });
      if (Object.keys(hd).length) o.headers = hd;
      if (s.body && s.method !== 'GET' && s.method !== 'HEAD') o.body = s.body;
      var as = s.asserts.map(lineOf).filter(Boolean);
      if (as.length) o.assert = as;
      var cp = {};
      s.captures.forEach(function (c) {
        if (c.name && c.path) cp[c.name] = c.from + ' ' + c.path;
      });
      if (Object.keys(cp).length) o.capture = cp;
      return o;
    });
  }
  function save() {
    ta.value = JSON.stringify(toJson(), null, 2);
  }
  function blank() {
    return {
      name: '',
      method: 'GET',
      url: '',
      headers: [],
      body: '',
      asserts: [{ kind: 'status', op: '=', value: '200' }],
      captures: [],
    };
  }
  function field(label, input, hint) {
    return h('label', { class: 'apib-f' }, [
      h('span', { text: label }),
      input,
      hint ? h('small', { class: 'mut', text: hint }) : null,
    ]);
  }
  function select(opts, cur, cb, label) {
    var s = h(
      'select',
      { 'aria-label': label },
      opts.map(function (o) {
        var v = Array.isArray(o) ? o[0] : o,
          t = Array.isArray(o) ? o[1] : o;
        return h('option', { value: v, text: t, selected: v === cur });
      }),
    );
    s.addEventListener('change', function () {
      cb(s.value);
    });
    return s;
  }
  function text(val, cb, ph, extra) {
    var i = h(
      'input',
      Object.assign(
        { type: 'text', value: val || '', placeholder: ph || '', autocomplete: 'off' },
        extra || {},
      ),
    );
    i.addEventListener('input', function () {
      cb(i.value);
      save();
    });
    return i;
  }
  function stepCard(s, i) {
    var urlOk = !s.url || /^(https?:\/\/|\{\{)/.test(s.url);
    var card = h('div', { class: 'apib-step' });
    var head = h('div', { class: 'apib-shead' }, [
      h('span', { class: 'apib-n', text: String(i + 1) }),
      text(
        s.name,
        function (v) {
          s.name = v;
        },
        'Step name, e.g. log in',
        { 'aria-label': 'Step name', maxlength: 60 },
      ),
      h('span', { class: 'apib-ctl' }, [
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'up',
          'aria-label': 'Move step up',
          disabled: i === 0,
          text: '↑',
        }),
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'down',
          'aria-label': 'Move step down',
          disabled: i === model.length - 1,
          text: '↓',
        }),
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'dup',
          'aria-label': 'Duplicate step',
          text: 'Copy',
        }),
        h('button', {
          type: 'button',
          class: 'sm dng',
          'data-do': 'del',
          'aria-label': 'Remove step',
          text: '✕',
        }),
      ]),
    ]);
    var req = h('div', { class: 'apib-req' }, [
      select(
        METHODS,
        s.method,
        function (v) {
          s.method = v;
          save();
          render();
        },
        'Method',
      ),
      text(
        s.url,
        function (v) {
          s.url = v;
          var ok = !v || /^(https?:\/\/|\{\{)/.test(v);
          urlNote.hidden = ok;
        },
        'https://api.example.com/orders',
        { 'aria-label': 'URL' },
      ),
    ]);
    var urlNote = h('p', {
      class: 'apib-warn',
      text: 'The address must start with https:// or http:// (or a {{variable}} that does).',
      hidden: urlOk,
    });
    card.appendChild(head);
    card.appendChild(req);
    card.appendChild(urlNote);

    var hd = h('div', { class: 'apib-sec' }, [h('div', { class: 'apib-st', text: 'Headers' })]);
    s.headers.forEach(function (r, hi) {
      hd.appendChild(
        h('div', { class: 'apib-row' }, [
          text(
            r.k,
            function (v) {
              r.k = v;
            },
            'Name',
            { 'aria-label': 'Header name', list: 'apib-hnames' },
          ),
          text(
            r.v,
            function (v) {
              r.v = v;
            },
            'Value, e.g. Bearer {{secret.API_TOKEN}}',
            { 'aria-label': 'Header value' },
          ),
          h('button', {
            type: 'button',
            class: 'sm',
            'data-do': 'delhdr',
            'data-i': hi,
            'aria-label': 'Remove header',
            text: '✕',
          }),
        ]),
      );
    });
    var hbar = h('div', { class: 'apib-bar' }, [
      h('button', { type: 'button', class: 'sm', 'data-do': 'addhdr', text: '+ Header' }),
    ]);
    HEADER_PRESETS.forEach(function (p) {
      if (
        !s.headers.some(function (r) {
          return r.k.toLowerCase() === p[0].toLowerCase();
        })
      )
        hbar.appendChild(
          h('button', {
            type: 'button',
            class: 'sm chip',
            'data-do': 'preset',
            'data-k': p[0],
            'data-v': p[1],
            text: p[0] + ': ' + (p[1].length > 22 ? p[1].slice(0, 20) + '…' : p[1]),
          }),
        );
    });
    hd.appendChild(hbar);
    card.appendChild(hd);

    if (s.method !== 'GET' && s.method !== 'HEAD') {
      var ta2 = h('textarea', {
        rows: 4,
        class: 'mono',
        placeholder: '{"user": "monitor"}',
        'aria-label': 'Request body',
      });
      ta2.value = s.body;
      ta2.addEventListener('input', function () {
        s.body = ta2.value;
        save();
      });
      var sec = h('div', { class: 'apib-sec' }, [
        h('div', { class: 'apib-st', text: 'Body' }),
        ta2,
      ]);
      if (
        s.body &&
        !s.headers.some(function (r) {
          return r.k.toLowerCase() === 'content-type';
        })
      )
        sec.appendChild(
          h('div', { class: 'apib-bar' }, [
            h('button', {
              type: 'button',
              class: 'sm chip',
              'data-do': 'preset',
              'data-k': 'Content-Type',
              'data-v': 'application/json',
              text: 'Send as JSON (add Content-Type)',
            }),
          ]),
        );
      card.appendChild(sec);
    }

    var as = h('div', { class: 'apib-sec' }, [
      h('div', { class: 'apib-st', text: 'The step passes when' }),
      h('p', {
        class: 'mut apib-sub',
        text: s.asserts.length
          ? 'All of these hold. With none, any status below 400 passes.'
          : 'Nothing is checked: any status below 400 passes.',
      }),
    ]);
    s.asserts.forEach(function (a, ai) {
      if (a.kind === 'raw') {
        as.appendChild(
          h('div', { class: 'apib-row' }, [
            text(
              a.text,
              function (v) {
                a.text = v;
              },
              'status = 200',
              { 'aria-label': 'Check', class: 'mono' },
            ),
            h('button', {
              type: 'button',
              class: 'sm',
              'data-do': 'delchk',
              'data-i': ai,
              'aria-label': 'Remove check',
              text: '✕',
            }),
          ]),
        );
        return;
      }
      var K = KINDS[a.kind],
        kids = [
          select(
            Object.keys(KINDS).map(function (k) {
              return [k, KINDS[k].label];
            }),
            a.kind,
            function (v) {
              a.kind = v;
              a.op = KINDS[v].ops[0];
              a.name = '';
              a.value = '';
              save();
              render();
            },
            'What to check',
          ),
        ];
      if (K.name)
        kids.push(
          text(
            a.name,
            function (v) {
              a.name = v;
            },
            K.name,
            { 'aria-label': a.kind === 'json' ? 'JSON path' : 'Header name' },
          ),
        );
      kids.push(
        select(
          K.ops.map(function (o) {
            return [o, OPNAME[o] || o];
          }),
          a.op,
          function (v) {
            a.op = v;
            save();
            render();
          },
          'Comparison',
        ),
      );
      if (!/^(exists|not_exists)$/.test(a.op))
        kids.push(
          text(
            a.value,
            function (v) {
              a.value = v;
            },
            K.hint,
            { 'aria-label': 'Value' },
          ),
        );
      kids.push(
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'delchk',
          'data-i': ai,
          'aria-label': 'Remove check',
          text: '✕',
        }),
      );
      as.appendChild(h('div', { class: 'apib-row' }, kids));
    });
    as.appendChild(
      h('div', { class: 'apib-bar' }, [
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'addchk',
          'data-kind': 'status',
          text: '+ Status',
        }),
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'addchk',
          'data-kind': 'time',
          text: '+ Response time',
        }),
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'addchk',
          'data-kind': 'json',
          text: '+ JSON field',
        }),
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'addchk',
          'data-kind': 'header',
          text: '+ Header',
        }),
        h('button', {
          type: 'button',
          class: 'sm',
          'data-do': 'addchk',
          'data-kind': 'body',
          text: '+ Body',
        }),
      ]),
    );
    card.appendChild(as);

    var cp = h('div', { class: 'apib-sec' }, [
      h('div', { class: 'apib-st', text: 'Keep a value for later steps' }),
    ]);
    s.captures.forEach(function (c, ci) {
      cp.appendChild(
        h('div', { class: 'apib-row' }, [
          text(
            c.name,
            function (v) {
              c.name = v;
            },
            'name, e.g. token',
            { 'aria-label': 'Variable name' },
          ),
          select(
            [
              ['json', 'JSON field'],
              ['header', 'Response header'],
              ['regex', 'Regex on the body'],
            ],
            c.from,
            function (v) {
              c.from = v;
              save();
            },
            'Take it from',
          ),
          text(
            c.path,
            function (v) {
              c.path = v;
            },
            c.from === 'regex' ? '"id":(\\d+)' : c.from === 'header' ? 'X-Request-Id' : '$.token',
            { 'aria-label': 'Where' },
          ),
          h('button', {
            type: 'button',
            class: 'sm',
            'data-do': 'delcap',
            'data-i': ci,
            'aria-label': 'Remove value',
            text: '✕',
          }),
        ]),
      );
    });
    cp.appendChild(
      h('div', { class: 'apib-bar' }, [
        h('button', { type: 'button', class: 'sm', 'data-do': 'addcap', text: '+ Value' }),
        s.captures.length
          ? h('small', {
              class: 'mut',
              text:
                'Use ' +
                s.captures
                  .filter(function (c) {
                    return c.name;
                  })
                  .map(function (c) {
                    return '{{' + c.name + '}}';
                  })
                  .join(', ') +
                ' in the address, headers or body of later steps.',
            })
          : h('small', {
              class: 'mut',
              text: 'For example the token a login returns, to send it with the next request.',
            }),
      ]),
    );
    card.appendChild(cp);
    card.addEventListener('click', function (e) {
      var b = e.target.closest('[data-do]');
      if (b) act(b, s, i);
    });
    return card;
  }
  function act(b, s, i) {
    var d = b.getAttribute('data-do'),
      ix = Number(b.getAttribute('data-i'));
    if (d === 'up' && i > 0) model.splice(i - 1, 0, model.splice(i, 1)[0]);
    else if (d === 'down' && i < model.length - 1) model.splice(i + 1, 0, model.splice(i, 1)[0]);
    else if (d === 'dup') model.splice(i + 1, 0, JSON.parse(JSON.stringify(s)));
    else if (d === 'del') {
      model.splice(i, 1);
      if (!model.length) model.push(blank());
    } else if (d === 'addhdr') s.headers.push({ k: '', v: '' });
    else if (d === 'delhdr') s.headers.splice(ix, 1);
    else if (d === 'preset')
      s.headers.push({ k: b.getAttribute('data-k'), v: b.getAttribute('data-v') });
    else if (d === 'addchk') {
      var k = b.getAttribute('data-kind');
      s.asserts.push({
        kind: k,
        name: '',
        op: KINDS[k].ops[0],
        value: k === 'status' ? '200' : '',
      });
    } else if (d === 'delchk') s.asserts.splice(ix, 1);
    else if (d === 'addcap') s.captures.push({ name: '', from: 'json', path: '' });
    else if (d === 'delcap') s.captures.splice(ix, 1);
    else return;
    save();
    render();
  }
  function render() {
    var scroll = window.scrollY;
    list.innerHTML = '';
    model.forEach(function (s, i) {
      list.appendChild(stepCard(s, i));
    });
    if (!document.getElementById('apib-hnames')) {
      var dl = h(
        'datalist',
        { id: 'apib-hnames' },
        ['Authorization', 'Content-Type', 'Accept', 'User-Agent', 'X-API-Key', 'X-Request-Id'].map(
          function (n) {
            return h('option', { value: n });
          },
        ),
      );
      root.appendChild(dl);
    }
    window.scrollTo(0, scroll);
  }
  document.getElementById('apibadd').addEventListener('click', function () {
    model.push(blank());
    save();
    render();
    var last = list.lastElementChild;
    if (last) last.querySelector('input').focus();
  });
  toggle.addEventListener('click', function () {
    if (jsonBox.hidden) {
      save();
      jsonBox.hidden = false;
      ta.hidden = false;
      list.hidden = true;
      document.getElementById('apibadd').parentNode.hidden = true;
      toggle.textContent = 'Back to the builder';
      ta.focus();
      return;
    }
    try {
      model = fromJson(ta.value);
      if (!model.length) model.push(blank());
      say.textContent = '';
    } catch (e) {
      say.textContent = 'That is not valid JSON, so the builder cannot show it yet: ' + e.message;
      return;
    }
    jsonBox.hidden = true;
    ta.hidden = true;
    list.hidden = false;
    document.getElementById('apibadd').parentNode.hidden = false;
    toggle.textContent = 'Edit as JSON';
    render();
  });
  try {
    model = ta.value.trim() ? fromJson(ta.value) : [];
  } catch (e) {
    model = [];
    say.textContent =
      'The saved steps could not be read as JSON (' + e.message + '); they are in the JSON view.';
    jsonBox.hidden = false;
    ta.hidden = false;
    list.hidden = true;
    toggle.textContent = 'Back to the builder';
  }
  if (!model.length && jsonBox.hidden) model.push(blank());
  if (jsonBox.hidden) {
    save();
    render();
  }
  document.addEventListener(
    'submit',
    function () {
      if (jsonBox.hidden) save();
    },
    true,
  );
})();
