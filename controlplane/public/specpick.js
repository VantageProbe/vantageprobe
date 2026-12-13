/* The test picker of a browser check: a list of the tests in the repository, and a text box for a file that is not in it. Choosing from the
   list fills the box (the box is what is saved); "Another file…" shows the box. Without the script both are on the page and the box works. */
(function () {
  'use strict';
  function init() {
    document.querySelectorAll('select.spec-pick').forEach(function (sel) {
      if (sel.__pick) return;
      sel.__pick = true;
      var input = document.getElementById('cfg_spec');
      if (!input) return;
      function sync() {
        var other = sel.value === '';
        input.hidden = !other;
        if (!other) input.value = sel.value;
        else if (
          !input.value ||
          [].some.call(sel.options, function (o) {
            return o.value === input.value;
          })
        )
          input.value = '';
        if (other && document.activeElement === sel) input.focus();
      }
      sel.addEventListener('change', sync);
      // a value that is not in the list starts on "Another file…"; one that is starts on its entry
      var known = [].some.call(sel.options, function (o) {
        return o.value !== '' && o.value === input.value;
      });
      if (!input.value && sel.options.length > 1) sel.selectedIndex = 0;
      else if (!known) sel.value = '';
      sync();
    });
  }
  /* Which timeout and screenshot setting applies to the chosen test, read from the test and the repository's configuration by the server and
     redrawn as the test, the timeout or the screenshot options change. */
  function live() {
    var box = document.getElementById('specsettings-live');
    var input = document.getElementById('cfg_spec');
    if (!box || !input || box.__live) return;
    box.__live = true;
    var out = box.querySelector('.specsettings-out');
    var hint = out.textContent;
    var timer = null,
      seq = 0;
    function q() {
      var form = input.form || document;
      var f = function (n) {
        return form.querySelector('[name="' + n + '"]');
      };
      var t = f('timeout_seconds'),
        v = f('cfg_visual'),
        m = f('cfg_filmstrip');
      var pw = '';
      form.querySelectorAll('[name^="cfg_pw_"]').forEach(function (e) {
        pw += '&' + e.name.slice(4) + '=' + encodeURIComponent(e.value);
      });
      return (
        'spec=' +
        encodeURIComponent(input.value.trim()) +
        '&timeout=' +
        encodeURIComponent(t ? t.value : '') +
        '&visual=' +
        (v && v.checked ? 1 : 0) +
        '&filmstrip=' +
        (m && m.checked ? 1 : 0) +
        pw
      );
    }
    function refresh() {
      if (!input.value.trim()) {
        out.className = 'specsettings-out mut';
        out.textContent = hint;
        return;
      }
      var mine = ++seq;
      fetch(box.getAttribute('data-url') + '?' + q(), { credentials: 'same-origin' })
        .then(function (r) {
          return r.ok ? r.text() : Promise.reject();
        })
        .then(function (h) {
          if (mine !== seq) return;
          out.className = 'specsettings-out';
          out.innerHTML = h; // from the server, which escapes everything it writes
        })
        .catch(function () {});
    }
    function later() {
      clearTimeout(timer);
      timer = setTimeout(refresh, 250);
    }
    var form = input.form || document;
    ['cfg_spec', 'timeout_seconds', 'cfg_visual', 'cfg_filmstrip'].forEach(function (n) {
      var e = form.querySelector('[name="' + n + '"]');
      if (e) {
        e.addEventListener('input', later);
        e.addEventListener('change', later);
      }
    });
    form.querySelectorAll('[name^="cfg_pw_"]').forEach(function (e) {
      e.addEventListener('input', later);
      e.addEventListener('change', later);
    });
    document.querySelectorAll('select.spec-pick').forEach(function (s) {
      s.addEventListener('change', later);
    });
    refresh();
  }
  function all() {
    init();
    live();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all);
  else all();
})();
