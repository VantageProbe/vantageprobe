(function () {
  var q = document.getElementById('q'), hits = document.getElementById('hits'), index = null, active = -1;
  document.querySelector('.menu').addEventListener('click', function (e) { var n = document.getElementById('nav'); var o = n.classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', o); });
  function load() { if (index) return Promise.resolve(index); return fetch((window.__base || '') + '/search-index.json').then(function (r) { return r.json(); }).then(function (j) { index = j; return j; }); }
  function esc(s) { return s.replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function mark(s, terms) { var out = esc(s); terms.forEach(function (t) { out = out.replace(new RegExp('(' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>'); }); return out; }
  function search(text) {
    var terms = text.toLowerCase().split(/\s+/).filter(function (t) { return t.length > 1; });
    if (!terms.length) return [];
    var res = [];
    index.forEach(function (p) {
      var title = p.title.toLowerCase(), body = p.text.toLowerCase(), score = 0, hit = null;
      terms.forEach(function (t) { if (title.indexOf(t) >= 0) score += 12; if (body.indexOf(t) >= 0) score += 3 + Math.min(4, body.split(t).length - 1); });
      p.sections.forEach(function (s) { var h = s.text.toLowerCase(); var all = terms.every(function (t) { return h.indexOf(t) >= 0; }); if (all) { score += 9; if (!hit) hit = s; } });
      if (terms.every(function (t) { return body.indexOf(t) >= 0 || title.indexOf(t) >= 0; })) score += 6; else if (!terms.some(function (t) { return body.indexOf(t) >= 0 || title.indexOf(t) >= 0; })) return;
      var at = body.indexOf(terms[0]); var snip = at >= 0 ? p.text.slice(Math.max(0, at - 50), at + 110) : '';
      res.push({ p: p, score: score, hit: hit, snip: snip });
    });
    return res.sort(function (a, b) { return b.score - a.score; }).slice(0, 8);
  }
  function show(text) {
    load().then(function () {
      var terms = text.toLowerCase().split(/\s+/).filter(function (t) { return t.length > 1; }), r = search(text);
      if (!text.trim()) { hits.hidden = true; return; }
      hits.hidden = false; active = -1;
      hits.innerHTML = r.length ? r.map(function (x) {
        return '<a href="' + (window.__base || '') + '/' + x.p.slug + '.html' + (x.hit ? '#' + x.hit.id : '') + '"><b>' + mark(x.p.title, terms) + '</b>' + (x.hit ? ' <span>› ' + mark(x.hit.text, terms) + '</span>' : '') + '<small>' + mark(x.snip, terms) + '</small></a>';
      }).join('') : '<a href="#" tabindex="-1">Nothing found for “' + esc(text) + '”</a>';
    });
  }
  q.addEventListener('input', function () { show(q.value); });
  q.addEventListener('keydown', function (e) {
    var items = hits.querySelectorAll('a[href]:not([href="#"])');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % Math.max(1, items.length); items.forEach(function (a, i) { a.classList.toggle('on', i === active); }); }
    else if (e.key === 'Enter' && items[Math.max(0, active)]) { location.href = items[Math.max(0, active)].href; }
    else if (e.key === 'Escape') { hits.hidden = true; q.blur(); }
  });
  document.addEventListener('keydown', function (e) { if (e.key === '/' && document.activeElement !== q && !/input|textarea/i.test(document.activeElement.tagName)) { e.preventDefault(); q.focus(); } });
  document.addEventListener('click', function (e) { if (!e.target.closest('.search')) hits.hidden = true; });
})();
