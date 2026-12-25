/* Agents page: open a card for its details. Narrowing, searching, ordering and paging are links and a form the server answers; a card's
   details are fetched when it is opened, so a page of a hundred agents stays small. An open card keeps up with its agent (pulse.js). */
(function () {
  if (!document.querySelector('[data-fleet]')) return;

  // the open details of a card are inside it, once they have been made: an open card takes the whole row of the grid
  function detailOf(row) {
    return row.querySelector(':scope > .fd');
  }

  // what the server says about an agent now; what was typed into its forms meanwhile stays (livepatch.js)
  function load(row) {
    var detail = detailOf(row);
    return fetch('/agents/' + row.getAttribute('data-id') + '/panel', {
      credentials: 'same-origin',
    })
      .then(function (res) {
        if (!res.ok) throw new Error(String(res.status));
        return res.text();
      })
      .then(function (html) {
        var now = detail.cloneNode(false);
        now.innerHTML = html;
        if (!detail.__update || !detail.__update(now)) {
          detail.replaceChildren.apply(detail, now.cloneNode(true).childNodes);
          detail.__update = window.LivePatch(detail, now);
        }
        window.VantageProbeTimes.local(detail);
      });
  }

  function show(row, open) {
    var button = row.querySelector('.fr-open'),
      detail = detailOf(row);
    row.classList.toggle('open', open);
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open ? 'Close' : 'Details';
    if (detail) detail.hidden = !open;
    if (!open) return;
    if (!detail) {
      detail = document.createElement('div');
      detail.className = 'fd';
      detail.innerHTML = '<div class="fd-body mut">Loading…</div>';
      row.appendChild(detail);
    }
    load(row).catch(function () {
      if (!detail.__update)
        detail.innerHTML =
          '<div class="fd-body">The details could not be loaded. Close the card and open it again.</div>';
    });
  }

  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('.fr-open');
    if (b) show(b.closest('.fr'), !b.closest('.fr').classList.contains('open'));
  });
  document.addEventListener('pulse:updated', function (e) {
    if (!e.detail.news) return;
    document.querySelectorAll('[data-fleet] .fr.open').forEach(function (row) {
      load(row).catch(function () {
        /* it keeps what it had */
      });
    });
  });
})();
