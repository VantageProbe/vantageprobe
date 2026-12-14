// Insert a variable or secret reference into the field you were typing in. Built for hundreds of names:
// a search box and a short list, never one button for each.
(function () {
  var box = document.getElementById('insert');
  if (!box) return;
  var names = [];
  try {
    JSON.parse(box.dataset.vars || '[]').forEach(function (n) {
      names.push({ n: n, kind: 'var' });
    });
    JSON.parse(box.dataset.secrets || '[]').forEach(function (n) {
      names.push({ n: n, kind: 'secret' });
    });
  } catch (e) {
    return;
  }
  var LIMIT = 8;
  var kind = 'all';
  var last = null;
  var q = box.querySelector('input[type=search]');
  var list = box.querySelector('.ins-list');
  var count = box.querySelector('.ins-count');

  // The panel is a pop-up under the field it fills, opened from the field's {{ }} button or by typing {{ in it,
  // so it never takes room in the form while nobody needs it.
  var typed = false;
  var form0 = box.closest('form');
  function eligible(t) {
    return (
      t &&
      t.matches &&
      t.matches('form.card input[type=text], form.card textarea') &&
      !t.closest('#insert')
    );
  }
  function place() {
    if (!last || !form0) return;
    var fr = form0.getBoundingClientRect();
    var r = last.getBoundingClientRect();
    box.style.top = r.bottom - fr.top + 6 + 'px';
    box.style.left = Math.max(0, Math.min(r.left - fr.left, fr.width - box.offsetWidth - 8)) + 'px';
  }
  function open(field, fromTyping) {
    last = field;
    typed = !!fromTyping;
    box.hidden = false;
    q.value = '';
    render();
    place();
    if (!fromTyping) q.focus();
  }
  function close() {
    if (box.hidden) return;
    closeForm();
    box.hidden = true;
    typed = false;
  }
  window.addEventListener('resize', function () {
    if (!box.hidden) place();
  });
  document.addEventListener('mousedown', function (e) {
    if (box.hidden || box.contains(e.target) || (e.target.closest && e.target.closest('.ins-open')))
      return;
    if (e.target !== last) close();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !box.hidden && !form) {
      var f = last;
      close();
      if (f) f.focus();
    }
  });
  document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (eligible(t)) {
      if (t !== last) close();
      last = t;
    }
  });
  document.addEventListener('input', function (e) {
    var t = e.target;
    if (!eligible(t) || t.selectionStart == null) return;
    var before = t.value.slice(0, t.selectionStart);
    if (before.slice(-2) === '{{') return open(t, true);
    if (typed && !box.hidden && t === last) {
      // what is typed after {{ narrows the list; anything else closes it
      var m = /\{\{([A-Za-z0-9_.]*)$/.exec(before);
      if (!m) return close();
      q.value = m[1].replace(/^(var|secret)\.?/, '');
      render();
    }
  });
  document.addEventListener('keydown', function (e) {
    if (!typed || box.hidden || e.target !== last) return;
    if (e.key === 'Enter' || e.key === 'Tab') {
      var first = list.querySelector('button');
      if (first) {
        e.preventDefault();
        first.click();
      }
    } else if (e.key === 'ArrowDown') {
      var b = list.querySelector('button');
      if (b) {
        e.preventDefault();
        b.focus();
      }
    }
  });

  // The target, and fields whose label says they take a secret or a variable, get a button that opens this panel
  // for that field, so a password box is not a place where the name has to be typed from memory.
  document.querySelectorAll('form.card input[type=text]').forEach(function (inp) {
    var wrap = inp.parentElement;
    var lab = wrap && wrap.querySelector('label');
    if (inp.name !== 'target' && (!lab || !/\{\{secret\.|@name/.test(lab.textContent || '')))
      return;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'sm ins-open';
    b.textContent = '{{ }}';
    b.title = 'Insert a variable or secret here';
    b.setAttribute('aria-label', 'Insert a variable or secret');
    b.addEventListener('click', function () {
      if (!box.hidden && last === inp) return close();
      open(inp, false);
    });
    var holder = document.createElement('span');
    holder.className = 'ins-field';
    inp.parentNode.insertBefore(holder, inp);
    holder.append(inp, b);
  });

  function put(text) {
    var t = last || document.querySelector('input[name=target]');
    if (!t) return;
    var s = t.selectionStart == null ? t.value.length : t.selectionStart;
    // typing {{ opened the panel: the reference replaces those two braces
    var partial = typed ? /\{\{[A-Za-z0-9_.]*$/.exec(t.value.slice(0, s)) : null;
    if (partial) {
      t.value = t.value.slice(0, s - partial[0].length) + t.value.slice(s);
      s -= partial[0].length;
    }
    var en = t.selectionEnd == null ? s : t.selectionEnd;
    t.value = t.value.slice(0, s) + text + t.value.slice(en);
    t.focus();
    if (t.setSelectionRange) t.setSelectionRange(s + text.length, s + text.length);
    t.dispatchEvent(new Event('input', { bubbles: true }));
    close();
  }

  var canVar = box.dataset.canVar === '1';
  var canSecret = box.dataset.canSecret === '1';
  var NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
  var form = null;

  function closeForm() {
    if (form) form.remove();
    form = null;
  }

  // A name that does not exist yet can be made here, without leaving the form: ask for the value, save it, insert it.
  function openCreate(kindOf, name) {
    closeForm();
    var isSecret = kindOf === 'secret';
    var shown = isSecret ? name.toUpperCase() : name;
    form = document.createElement('div');
    form.className = 'ins-new';
    var lab = document.createElement('span');
    lab.textContent = (isSecret ? 'Secret ' : 'Variable ') + shown + ':';
    var inp = document.createElement('input');
    inp.type = isSecret ? 'password' : 'text';
    inp.autocomplete = isSecret ? 'new-password' : 'off';
    inp.placeholder = isSecret ? 'Value (never shown again)' : 'Default value';
    inp.setAttribute('aria-label', 'Value of ' + shown);
    var save = document.createElement('button');
    save.type = 'button';
    save.className = 'sm pri';
    save.textContent = 'Save and insert';
    var msg = document.createElement('span');
    msg.className = 'mut';
    msg.setAttribute('aria-live', 'polite');
    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'sm';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', closeForm);
    function done() {
      names.push({ n: shown, kind: kindOf });
      put('{{' + (isSecret ? 'secret.' : 'var.') + shown + '}}');
      closeForm();
      q.value = '';
      render();
    }
    function fail(t) {
      msg.textContent = t || 'Could not save.';
      save.disabled = false;
    }
    save.addEventListener('click', function () {
      if (!inp.value) return fail('Enter a value.');
      save.disabled = true;
      msg.textContent = 'Saving…';
      var body = new URLSearchParams({ name: shown, value: inp.value });
      fetch(isSecret ? '/settings/secrets' : '/variables/set', {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: body,
        credentials: 'same-origin',
      })
        .then(function (r) {
          if (isSecret) {
            // the form post answers with a redirect back to the Secrets page, which carries the outcome
            var u = new URL(r.url);
            var err = u.searchParams.get('err');
            return err || !r.ok ? fail(err || 'Could not save.') : done();
          }
          return r.json().then(function (j) {
            return r.ok ? done() : fail(j.error);
          });
        })
        .catch(function () {
          fail();
        });
    });
    inp.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        save.click();
      } else if (e.key === 'Escape') closeForm();
    });
    form.append(lab, inp, save, cancel, msg);
    box.appendChild(form);
    inp.focus();
  }

  function render() {
    var term = q.value.trim().toLowerCase();
    var hits = names.filter(function (x) {
      return (kind === 'all' || x.kind === kind) && (!term || x.n.toLowerCase().indexOf(term) >= 0);
    });
    list.textContent = '';
    hits.slice(0, LIMIT).forEach(function (x) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = (x.kind === 'var' ? 'var.' : 'secret.') + x.n;
      b.addEventListener('mousedown', function (e) {
        e.preventDefault();
      });
      b.addEventListener('click', function () {
        put('{{' + (x.kind === 'var' ? 'var.' : 'secret.') + x.n + '}}');
      });
      list.appendChild(b);
    });
    if (NAME.test(term)) {
      [
        ['var', canVar, q.value.trim()],
        ['secret', canSecret, term.toUpperCase()],
      ].forEach(function (c) {
        if (!c[1] || (kind !== 'all' && kind !== c[0])) return;
        var exists = names.some(function (x) {
          return x.kind === c[0] && x.n.toLowerCase() === term;
        });
        if (exists) return;
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip ins-make';
        b.textContent = 'Create ' + (c[0] === 'var' ? 'variable ' : 'secret ') + c[2] + '…';
        b.addEventListener('mousedown', function (e) {
          e.preventDefault();
        });
        b.addEventListener('click', function () {
          openCreate(c[0], q.value.trim());
        });
        list.appendChild(b);
      });
    }
    count.textContent = hits.length
      ? hits.length > LIMIT
        ? 'Showing ' + LIMIT + ' of ' + hits.length + '. Type to narrow.'
        : hits.length + (hits.length === 1 ? ' match' : ' matches')
      : 'No existing name matches.';
  }

  q.addEventListener('input', render);
  q.addEventListener('keydown', function (e) {
    // Enter takes the first name shown, like any suggestion list
    if (e.key === 'Enter') {
      e.preventDefault();
      var first = list.querySelector('button');
      if (first) first.click();
    }
  });
  box.querySelectorAll('[data-kind]').forEach(function (b) {
    b.addEventListener('click', function () {
      kind = b.dataset.kind;
      box.querySelectorAll('[data-kind]').forEach(function (o) {
        o.setAttribute('aria-pressed', String(o === b));
      });
      render();
    });
  });
  render();
})();
