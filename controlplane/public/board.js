/* The checks list as a status board: each row's countdown to its next scheduled run, kept current every second. The list itself is
   refreshed in place when results arrive (pulse.js), so the rows are looked up afresh on every tick; the server's clock, written on the
   list, corrects for a browser clock that is off. */
(function () {
  'use strict';
  var skew = 0,
    seenNow = '';

  function dur(s) {
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60),
      r = s % 60;
    if (m < 60) return m + 'm' + (r ? ' ' + (r < 10 ? '0' : '') + r + 's' : '');
    var h = Math.floor(m / 60);
    return h + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
  }

  function tick() {
    var list = document.querySelector('.board-list[data-now]');
    if (!list) return;
    var at = list.getAttribute('data-now');
    if (at !== seenNow) {
      seenNow = at;
      var t = Date.parse(at);
      if (!isNaN(t)) skew = t - Date.now();
    }
    var now = Date.now() + skew;
    var els = list.querySelectorAll('time[data-due]');
    for (var i = 0; i < els.length; i++) {
      var due = Date.parse(els[i].getAttribute('data-due'));
      if (isNaN(due)) continue;
      var s = Math.round((due - now) / 1000),
        // a run more than two minutes past due is not about to start: say how late, so a stopped agent shows on the board
        late = s < -120,
        text = s > 0 ? 'in ' + dur(s) : late ? 'late ' + dur(-s) : 'due now';
      if (els[i].textContent !== text) els[i].textContent = text;
      els[i].classList.toggle('due', s <= 0 && !late);
      els[i].classList.toggle('late', late);
      if (late) els[i].title = 'No run since it was due. Is an agent for this check running?';
      else els[i].removeAttribute('title');
    }
  }

  function start() {
    if (!document.querySelector('.board-list')) return;
    tick();
    setInterval(function () {
      if (!document.hidden) tick();
    }, 1000);
    document.addEventListener('visibilitychange', tick);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
