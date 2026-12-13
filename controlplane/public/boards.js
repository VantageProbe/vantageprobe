/* Board editor: add, order and remove widgets, and show the fields that belong to each kind. */
(function () {
  var list = document.getElementById('wlist'),
    tpl = document.getElementById('wtpl');
  if (!list || !tpl) return;
  function sync(card) {
    var t = card.querySelector('[name=w_type]').value;
    card.querySelectorAll('[data-t]').forEach(function (f) {
      f.hidden = f.dataset.t.split(' ').indexOf(t) < 0;
    });
  }
  function all() {
    return Array.prototype.slice.call(list.querySelectorAll('[data-card]'));
  }
  all().forEach(sync);
  document.addEventListener('change', function (e) {
    var c = e.target.closest && e.target.closest('[data-card]');
    if (c && e.target.name === 'w_type') sync(c);
  });
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('button');
    if (!b) return;
    var card = b.closest('[data-card]');
    if (b.hasAttribute('data-add')) {
      var node = tpl.content.firstElementChild.cloneNode(true);
      node.querySelector('[name=w_type]').value = b.dataset.add;
      list.appendChild(node);
      sync(node);
      node.querySelector('[name=w_title]').focus();
    } else if (card && b.hasAttribute('data-rm')) card.remove();
    else if (card && b.hasAttribute('data-up') && card.previousElementSibling)
      list.insertBefore(card, card.previousElementSibling);
    else if (card && b.hasAttribute('data-down') && card.nextElementSibling)
      list.insertBefore(card.nextElementSibling, card);
  });
})();
