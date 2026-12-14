/* Alert channel editor: shows the parts that belong to the chosen kind, fills presets, inserts fields where the cursor is,
   and shows what the channel would send (the server renders it; nothing is sent). */
(function () {
  var form = document.getElementById('chform');
  if (!form) return;
  var data = {};
  try {
    data = JSON.parse(document.getElementById('chdata').textContent);
  } catch (e) {
    data = { presets: {}, defaults: {} };
  }
  var kindEl = form.querySelector('#kind') || form.querySelector('input[name=kind]');
  var kind = function () {
    return kindEl ? kindEl.value : form.dataset.kind;
  };
  var sample = 'firing',
    last = null,
    timer = null,
    seq = 0,
    presetUrl = '';
  var $ = function (s, r) {
    return (r || form).querySelector(s);
  };
  var $$ = function (s, r) {
    return Array.prototype.slice.call((r || form).querySelectorAll(s));
  };
  var hints = {
    slack: 'Any Slack-compatible incoming webhook (Slack, Mattermost, Rocket.Chat…)',
    teams: 'A Teams incoming webhook',
    email: 'Through your own SMTP relay',
    sms: 'Through your own gateway or provider',
    webhook: 'Any HTTP endpoint: you write the request',
    pagerduty: 'Events API v2',
    opsgenie: 'Alert API',
  };

  function sections() {
    var k = kind();
    $$('[data-kind]').forEach(function (el) {
      if (el === form) return;
      var on = el.dataset.kind.split(' ').indexOf(k) >= 0;
      el.hidden = !on;
      $$('input,select,textarea', el).forEach(function (i) {
        i.disabled = !on || i.hasAttribute('data-keep-disabled');
      });
    });
    var h = $('#kindhint');
    if (h) h.textContent = hints[k] || '';
    authFields();
  }
  function authFields() {
    var t = $('select[name=auth_type]:not(:disabled)');
    var v = t ? t.value : 'none';
    $$('[data-auth]').forEach(function (el) {
      el.hidden = el.dataset.auth.split(' ').indexOf(v) < 0;
    });
    $$('[data-authlabel]').forEach(function (l) {
      l.textContent = v === 'basic' ? 'password' : 'token';
    });
  }
  function addHeader(box, name, value) {
    var d = document.createElement('div');
    d.className = 'hrow';
    d.innerHTML =
      '<input type="text" name="hname" placeholder="Header" aria-label="Header name"><input type="text" name="hvalue" class="tpl" placeholder="Value (fields and {{secret.NAME}} allowed)" aria-label="Header value"><button type="button" class="sm" data-rmheader aria-label="Remove header">×</button>';
    d.children[0].value = name || '';
    d.children[1].value = value || '';
    box.appendChild(d);
  }
  function section() {
    return $$('[data-kind]').filter(function (el) {
      return el !== form && !el.hidden && el.querySelector('.hrows');
    })[0];
  }
  function setVal(name, v) {
    var el = $$('[name=' + name + ']').filter(function (e) {
      return !e.disabled;
    })[0];
    if (el && v !== undefined) el.value = v;
  }
  function applySettings(s, url) {
    setVal('s_method', s.method);
    setVal('s_content_type', s.content_type);
    setVal('s_body', s.body);
    setVal('s_text', s.text);
    setVal('s_subject', s.subject);
    setVal('s_message', s.message);
    var sec = section();
    if (sec && s.headers) {
      var box = sec.querySelector('.hrows');
      box.innerHTML = '';
      s.headers.forEach(function (h) {
        addHeader(box, h.name, h.value);
      });
    }
    if (s.preset)
      $$('select[data-presets]').forEach(function (x) {
        if (x.querySelector('option[value="' + s.preset + '"]')) x.value = s.preset;
      });
    if (s.preset === undefined && url === undefined)
      $$('select[data-presets]').forEach(function (x) {
        x.value = '';
      });
    if (s.auth) {
      setVal('auth_type', s.auth.type);
      setVal('auth_user', s.auth.user || '');
      setVal('auth_secret', s.auth.secret || '');
    }
    if (s.html !== undefined) {
      var c = $('input[name=s_html]:not(:disabled)');
      if (c) c.checked = s.html !== false;
    }
    authFields();
  }

  // insert a field (or snippet) where the cursor last was
  form.addEventListener('focusin', function (e) {
    if (e.target.matches && e.target.matches('.tpl,textarea.tpl')) last = e.target;
  });
  function insert(text) {
    var el =
      last && !last.disabled && !last.closest('[hidden]')
        ? last
        : $$('textarea.tpl').filter(function (t) {
            return !t.disabled && !t.closest('[hidden]');
          })[0];
    if (!el) return;
    var s = el.selectionStart == null ? el.value.length : el.selectionStart,
      e = el.selectionEnd == null ? s : el.selectionEnd;
    el.value = el.value.slice(0, s) + text + el.value.slice(e);
    el.focus();
    var p = s + text.length;
    el.setSelectionRange(p, p);
    queue();
  }
  form.addEventListener('mousedown', function (e) {
    if (e.target.closest && e.target.closest('.fchip,[data-snippet]')) e.preventDefault();
  }); // keep the cursor in the field
  form.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('button') : null;
    if (!t) return;
    if (t.dataset.field) insert('{{' + t.dataset.field + '}}');
    else if (t.dataset.snippet) insert(t.dataset.snippet);
    else if (t.hasAttribute('data-addheader')) {
      addHeader(t.previousElementSibling, '', '');
      queue();
    } else if (t.hasAttribute('data-rmheader')) {
      t.parentNode.remove();
      queue();
    } else if (t.dataset.sample) {
      sample = t.dataset.sample;
      $$('[data-sample]').forEach(function (b) {
        b.classList.toggle('on', b === t);
      });
      queue(0);
    } else if (t.id === 'reset') {
      window.vantageprobeConfirm(
        {
          title: 'Use the default?',
          message: 'What you wrote is replaced with the default for this kind.',
          ok: 'Use the default',
          tone: 'plain',
        },
        function () {
          applySettings(data.defaults[kind()] || {});
          queue(0);
        },
      );
    }
  });
  form.addEventListener('change', function (e) {
    var t = e.target;
    var urlField = function () {
      return $$('[name=url]').filter(function (x) {
        return !x.disabled;
      })[0];
    };
    if (t.id === 'kind') {
      sections();
      applySettings(data.defaults[kind()] || {});
      var u0 = urlField();
      if (u0) {
        u0.placeholder = 'https://…';
        if (presetUrl && u0.value === presetUrl) u0.value = '';
        presetUrl = '';
        if (kind() === 'sms' && !u0.value) {
          var tw = (data.presets.sms || [])[0];
          if (tw && tw.url) {
            u0.value = tw.url;
            presetUrl = tw.url;
          }
        }
      }
      queue(0);
      return;
    }
    if (t.matches && t.matches('select[data-presets]')) {
      var list = data.presets[t.dataset.presets] || [];
      var p = list.filter(function (x) {
        return x.id === t.value;
      })[0];
      if (p) {
        applySettings(p.settings, p.url || '');
        var u = urlField();
        // a preset's own address replaces an empty field or an earlier preset's; an address you typed stays
        if (u && p.url) {
          if (!u.value || u.value === presetUrl) {
            u.value = /…/.test(p.url) ? '' : p.url;
            presetUrl = u.value;
          }
          u.placeholder = p.url;
        } else if (u && u.value === presetUrl) {
          u.value = '';
          presetUrl = '';
        }
      }
    }
    if (t.name === 'auth_type') authFields();
    queue();
  });
  form.addEventListener('input', function () {
    queue();
  });

  // preview
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function show(r) {
    var box = document.getElementById('preview');
    box.innerHTML = '';
    if (!r.ok) {
      box.appendChild(el('div', 'perr', r.error));
      return;
    }
    function pre(label, text) {
      box.appendChild(el('div', 'pk', label));
      box.appendChild(el('pre', '', text));
    }
    function request(q) {
      pre(
        (q.to ? 'To ' + q.to + ': ' : '') + q.method + ' ' + q.url,
        Object.keys(q.headers)
          .map(function (k) {
            return k + ': ' + q.headers[k];
          })
          .join('\n'),
      );
      pre('Body', q.body);
    }
    if (r.kind === 'email') {
      pre('Subject', r.subject);
      pre('Text', r.text);
      if (r.html) {
        box.appendChild(el('div', 'pk', 'Formatted version'));
        var f = document.createElement('iframe');
        f.setAttribute('sandbox', '');
        f.title = 'Formatted email';
        f.srcdoc = r.html;
        box.appendChild(f);
      }
    } else if (r.kind === 'sms') {
      pre('Text message', r.message);
      var c = document.getElementById('smscount');
      var n = r.sms;
      var msg =
        n.chars +
        ' characters, ' +
        n.segments +
        ' message' +
        (n.segments === 1 ? '' : 's') +
        (n.unicode ? ' (contains characters that need Unicode: 70 per message)' : '') +
        ' per number';
      if (c) c.textContent = msg;
      box.appendChild(el('div', 'mut', msg));
      r.requests.slice(0, 1).forEach(request);
      if (r.requests.length > 1)
        box.appendChild(
          el(
            'div',
            'mut',
            '…and the same to ' +
              (r.requests.length - 1) +
              ' more number' +
              (r.requests.length === 2 ? '' : 's'),
          ),
        );
    } else if (r.kind === 'text') {
      pre('Text shown', r.text);
      request(r.request);
    } else r.requests.forEach(request);
  }
  function run() {
    var my = ++seq;
    var fd = new URLSearchParams(new FormData(form));
    fd.set('sample', sample);
    fd.set('kind', kind());
    fetch('/alerts/channels/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: fd,
    })
      .then(function (r) {
        return r.json();
      })
      .then(function (r) {
        if (my === seq) show(r);
      })
      .catch(function () {
        if (my === seq) show({ ok: false, error: 'Could not reach the server for a preview.' });
      });
  }
  function queue(ms) {
    clearTimeout(timer);
    timer = setTimeout(run, ms === undefined ? 350 : ms);
  }

  sections();
  run();
})();
