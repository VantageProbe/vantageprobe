/* Role editor: ticking a change implies being able to see it; unticking "See" unticks what needs it. */
(function () {
  var form = document.getElementById('roleform');
  if (!form) return;
  var rows = form.querySelectorAll('tr[data-area]');
  Array.prototype.forEach.call(rows, function (tr) {
    var boxes = tr.querySelectorAll('input[type=checkbox]');
    var view = tr.querySelector('input[data-action=view]');
    Array.prototype.forEach.call(boxes, function (b) {
      b.addEventListener('change', function () {
        if (!view) return;
        if (b !== view && b.checked && !view.disabled) view.checked = true;
        if (b === view && !view.checked)
          Array.prototype.forEach.call(boxes, function (o) {
            if (o !== view && !o.disabled) o.checked = false;
          });
        if (b.dataset.action === 'edit' && b.checked) {
          var ack = tr.querySelector('input[data-action=ack]');
          if (ack && !ack.disabled) ack.checked = true;
        }
      });
    });
  });
})();
