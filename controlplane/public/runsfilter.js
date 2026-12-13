// The runs of a check: the latest few, with the rest behind "Show all" and a "Failed only" filter.
(function () {
  document.querySelectorAll('[data-runsbar]').forEach(function (bar) {
    var card = bar.nextElementSibling;
    var rows = card ? [].slice.call(card.querySelectorAll('tbody tr')) : [];
    var limit = Number(bar.dataset.limit) || 10;
    var all = false;
    var onlyFailed = false;
    var count = bar.querySelector('[data-runscount]');
    var btn = bar.querySelector('[data-showall]');
    var box = bar.querySelector('[data-failedonly]');
    function render() {
      var shown = 0;
      var match = 0;
      rows.forEach(function (r) {
        var ok = !onlyFailed || r.dataset.status === 'failed';
        if (ok) match++;
        var show = ok && (all || shown < limit);
        if (show) shown++;
        r.hidden = !show;
      });
      count.textContent =
        shown < match
          ? 'Latest ' + shown + ' of ' + match + (onlyFailed ? ' failed runs' : ' runs')
          : match + (match === 1 ? ' run' : ' runs') + (onlyFailed ? ' failed' : '');
      if (btn) {
        btn.hidden = match <= limit;
        btn.textContent = all ? 'Show latest ' + limit : 'Show all ' + match;
      }
    }
    if (btn)
      btn.addEventListener('click', function () {
        all = !all;
        render();
      });
    if (box)
      box.addEventListener('change', function () {
        onlyFailed = box.checked;
        render();
      });
    render();
  });
})();
