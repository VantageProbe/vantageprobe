/* Compare slider for a screenshot and its baseline: drag to wipe from the baseline (left) to this run's picture (right). The same pictures are listed
 * side by side below it, so nothing depends on this script. */
(function () {
  'use strict';
  function build(root, base, now) {
    var stage = document.createElement('div');
    stage.className = 'vsl-stage';
    var a = new Image(),
      b = new Image();
    a.src = base;
    a.alt = 'Baseline';
    b.src = now;
    b.alt = 'This run';
    a.loading = b.loading = 'lazy';
    var top = document.createElement('div');
    top.className = 'vsl-top';
    top.appendChild(b);
    stage.appendChild(a);
    stage.appendChild(top);
    var range = document.createElement('input');
    range.type = 'range';
    range.min = '0';
    range.max = '100';
    range.value = '50';
    range.className = 'vsl-range';
    range.setAttribute('aria-label', 'Wipe between the baseline (left) and this run (right)');
    function set() {
      top.style.clipPath = 'inset(0 0 0 ' + range.value + '%)';
      stage.style.setProperty('--vsl', range.value + '%');
    }
    range.addEventListener('input', set);
    set();
    var cap = document.createElement('div');
    cap.className = 'vsl-cap';
    cap.innerHTML = '<span>Baseline</span><span>This run</span>';
    root.replaceChildren(cap, stage, range);
  }
  function init() {
    document.querySelectorAll('.vsl[data-base][data-now]').forEach(function (r) {
      var base = r.getAttribute('data-base'),
        now = r.getAttribute('data-now'),
        pair = base + ' ' + now;
      if (!base || !now || r.__v === pair) return;
      r.__v = pair;
      build(r, base, now);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  document.addEventListener('pulse:updated', init); // another run's pictures
})();
