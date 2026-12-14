/* Browser settings panel: each row says whether it is set here or inherited, each group how many it sets, and Reset goes back to the inherited value. */
(function () {
  'use strict';
  function value(row) {
    var radios = row.querySelectorAll('input[type=radio]');
    if (radios.length) {
      for (var i = 0; i < radios.length; i++) if (radios[i].checked) return radios[i].value;
      return '';
    }
    var f = row.querySelector('select, input, textarea');
    return f ? f.value.trim() : '';
  }
  function refresh(row) {
    row.classList.toggle('is-set', value(row) !== '');
    var group = row.closest('.pws');
    if (!group) return;
    var n = group.querySelectorAll('.pwr.is-set').length;
    var badge = group.querySelector('[data-count]');
    if (badge) {
      badge.hidden = !n;
      badge.textContent = n + ' set';
    }
  }
  function wire(root) {
    if (root.dataset.wired) return;
    root.dataset.wired = '1';
    root.addEventListener('input', function (e) {
      var row = e.target.closest && e.target.closest('.pwr');
      if (row) refresh(row);
    });
    root.addEventListener('change', function (e) {
      var row = e.target.closest && e.target.closest('.pwr');
      if (row) refresh(row);
    });
    root.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('[data-reset]');
      if (!b) return;
      e.preventDefault();
      var row = b.closest('.pwr');
      var radios = row.querySelectorAll('input[type=radio]');
      var changed;
      if (radios.length) {
        changed = radios[0];
        radios[0].checked = true;
      } else {
        changed = row.querySelector('select, input, textarea');
        if (changed) changed.value = '';
      }
      if (changed) changed.dispatchEvent(new Event('change', { bubbles: true }));
      refresh(row);
    });
  }
  function init() {
    document.querySelectorAll('[data-pwsets]').forEach(wire);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
