/* Arrange a board in place: drag a widget to move it, drag its right edge to resize it (one to three columns), or use the keyboard
   (arrows move the focused widget, + and - change its width). Save sends each widget's old place and new width; Cancel puts the page back. */
(function () {
  'use strict';
  var board = document.querySelector('.board[data-board]'),
    btn = document.querySelector('[data-arrange]'),
    bar = document.querySelector('.arrange-bar');
  if (!board || !btn || !bar) return;
  var msg = bar.querySelector('[data-arrange-msg]'),
    save = bar.querySelector('[data-arrange-save]'),
    dragged = null;
  btn.hidden = false;

  function widgets() {
    return Array.prototype.slice.call(board.querySelectorAll('.bw[data-i]'));
  }
  function setW(el, n) {
    n = Math.max(1, Math.min(3, n));
    el.classList.remove('w1', 'w2', 'w3');
    el.classList.add('w' + n);
    el.dataset.w = String(n);
    var h = el.querySelector('.bw-size');
    if (h) {
      h.setAttribute('aria-valuenow', String(n));
      h.setAttribute('aria-valuetext', ['', 'narrow', 'wide', 'full width'][n]);
    }
  }
  function start() {
    board.classList.add('arranging');
    bar.hidden = false;
    btn.hidden = true;
    msg.textContent = '';
    widgets().forEach(function (el) {
      el.draggable = true;
      el.tabIndex = 0;
      el.setAttribute('aria-roledescription', 'movable widget');
      var h = document.createElement('span');
      h.className = 'bw-size';
      h.setAttribute('role', 'slider');
      h.setAttribute('aria-label', 'Width');
      h.setAttribute('aria-valuemin', '1');
      h.setAttribute('aria-valuemax', '3');
      el.appendChild(h);
      setW(el, Number(el.dataset.w) || 1);
    });
  }
  function stop() {
    board.classList.remove('arranging');
    bar.hidden = true;
    btn.hidden = false;
    widgets().forEach(function (el) {
      el.draggable = false;
      el.removeAttribute('tabindex');
      el.removeAttribute('aria-roledescription');
      var h = el.querySelector('.bw-size');
      if (h) h.remove();
    });
  }
  btn.addEventListener('click', start);
  bar.querySelector('[data-arrange-cancel]').addEventListener('click', function () {
    location.reload();
  });
  save.addEventListener('click', function () {
    save.disabled = true;
    msg.textContent = 'Saving…';
    var layout = widgets()
      .map(function (el) {
        return el.dataset.i + ':' + el.dataset.w;
      })
      .join(',');
    fetch('/boards/' + encodeURIComponent(board.dataset.board) + '/layout', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ layout: layout }),
      credentials: 'same-origin',
    })
      .then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok) throw new Error(j.error || 'Could not save the layout.');
        });
      })
      .then(function () {
        // the saved order is now the page's order
        widgets().forEach(function (el, i) {
          el.dataset.i = String(i);
        });
        save.disabled = false;
        stop();
      })
      .catch(function (e) {
        save.disabled = false;
        msg.textContent = e.message || 'Could not save the layout.';
      });
  });

  // moving by dragging the widget
  board.addEventListener('dragstart', function (e) {
    if (!board.classList.contains('arranging')) return;
    var el = e.target.closest && e.target.closest('.bw');
    if (!el) return;
    dragged = el;
    el.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', el.dataset.i);
  });
  board.addEventListener('dragover', function (e) {
    if (!dragged) return;
    e.preventDefault();
    var over = e.target.closest && e.target.closest('.bw');
    if (!over || over === dragged) return;
    var r = over.getBoundingClientRect(),
      after =
        e.clientY > r.bottom - r.height / 3 ||
        (e.clientY > r.top + r.height / 3 && e.clientX > r.left + r.width / 2);
    board.insertBefore(dragged, after ? over.nextSibling : over);
  });
  board.addEventListener('drop', function (e) {
    if (dragged) e.preventDefault();
  });
  board.addEventListener('dragend', function () {
    if (dragged) dragged.classList.remove('dragging');
    dragged = null;
  });

  // resizing by dragging the right edge: the width snaps to whole columns
  board.addEventListener('pointerdown', function (e) {
    var h = e.target.closest && e.target.closest('.bw-size');
    if (!h) return;
    e.preventDefault();
    var el = h.parentNode,
      left = el.getBoundingClientRect().left,
      gap = parseFloat(getComputedStyle(board).columnGap) || 0,
      col = (board.getBoundingClientRect().width - 2 * gap) / 3;
    h.setPointerCapture(e.pointerId);
    el.draggable = false;
    function move(ev) {
      setW(el, Math.round((ev.clientX - left + gap) / (col + gap)));
    }
    function up() {
      h.removeEventListener('pointermove', move);
      h.removeEventListener('pointerup', up);
      h.removeEventListener('pointercancel', up);
      el.draggable = true;
    }
    h.addEventListener('pointermove', move);
    h.addEventListener('pointerup', up);
    h.addEventListener('pointercancel', up);
  });

  // the keyboard: arrows move, + and - resize
  board.addEventListener('keydown', function (e) {
    if (!board.classList.contains('arranging')) return;
    var el = e.target.closest && e.target.closest('.bw');
    if (!el) return;
    var k = e.key;
    if (k === 'ArrowLeft' || k === 'ArrowUp') {
      if (el.previousElementSibling) board.insertBefore(el, el.previousElementSibling);
    } else if (k === 'ArrowRight' || k === 'ArrowDown') {
      if (el.nextElementSibling) board.insertBefore(el.nextElementSibling, el);
    } else if (k === '+' || k === '=') setW(el, Number(el.dataset.w) + 1);
    else if (k === '-' || k === '_') setW(el, Number(el.dataset.w) - 1);
    else return;
    e.preventDefault();
    el.focus();
  });
})();
