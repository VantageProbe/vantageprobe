/* API reference: search, copy buttons, and opening the endpoint named in the address. */
(function () {
  var q = document.getElementById('apiq');
  var eps = Array.prototype.slice.call(document.querySelectorAll('.ep'));
  function filter() {
    var v = ((q && q.value) || '').trim().toLowerCase(),
      words = v.split(/\s+/).filter(Boolean);
    eps.forEach(function (e) {
      var t = e.dataset.q || '';
      e.hidden = !words.every(function (w) {
        return t.indexOf(w) >= 0;
      });
      if (v && !e.hidden)
        e.querySelector('details').open =
          words.length > 0 &&
          eps.filter(function (x) {
            return !x.hidden;
          }).length <= 6;
    });
    Array.prototype.forEach.call(document.querySelectorAll('.apitag'), function (s) {
      s.hidden = !!v && !s.querySelector('.ep:not([hidden])');
    });
  }
  if (q) {
    q.addEventListener('input', filter);
  }
  function open() {
    var h = location.hash.slice(1);
    if (!h) return;
    var el = document.getElementById(h);
    if (el) {
      var d = el.querySelector('details');
      if (d) d.open = true;
      el.scrollIntoView();
    }
  }
  window.addEventListener('hashchange', open);
  open();
})();
