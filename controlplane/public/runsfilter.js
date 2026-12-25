// The runs of a check: the latest few, with the rest behind "Show all" and a "Failed only" filter. The list changes while the page is open
// (pulse.js), so its rows are looked up each time.
(function () {
  function render(bar) {
    var limit = Number(bar.dataset.limit) || 10,
      box = bar.querySelector('[data-failedonly]'),
      btn = bar.querySelector('[data-showall]'),
      onlyFailed = !!box && box.checked,
      shown = 0,
      match = 0;
    bar.nextElementSibling.querySelectorAll('tbody tr').forEach(function (r) {
      var ok = !onlyFailed || r.dataset.status === 'failed';
      if (ok) match++;
      var show = ok && (bar.__all || shown < limit);
      if (show) shown++;
      r.hidden = !show;
    });
    bar.querySelector('[data-runscount]').textContent =
      shown < match
        ? 'Latest ' + shown + ' of ' + match + (onlyFailed ? ' failed runs' : ' runs')
        : match + (match === 1 ? ' run' : ' runs') + (onlyFailed ? ' failed' : '');
    if (btn) {
      btn.hidden = match <= limit;
      btn.textContent = bar.__all ? 'Show latest ' + limit : 'Show all ' + match;
    }
  }
  function all() {
    document.querySelectorAll('[data-runsbar]').forEach(render);
  }
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-showall]');
    if (!btn) return;
    var bar = btn.closest('[data-runsbar]');
    bar.__all = !bar.__all;
    render(bar);
  });
  document.addEventListener('change', function (e) {
    if (e.target.matches('[data-failedonly]')) render(e.target.closest('[data-runsbar]'));
  });
  document.addEventListener('pulse:updated', all);
  all();
})();
