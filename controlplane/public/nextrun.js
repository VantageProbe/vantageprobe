/* The check page's schedule chip: a countdown to the next scheduled run, and while one is going, which agent runs it and for how long.
   It asks the server where the schedule stands (/checks/:id/schedule) when the page opens, every 15 seconds, and when the countdown
   reaches zero, and counts the seconds in between itself. */
(function () {
  'use strict';
  var el = document.querySelector('[data-nextrun]');
  if (!el) return;
  var id = el.getAttribute('data-nextrun'),
    state = null,
    skew = 0,
    timer = 0,
    asking = false,
    askAt = 0;

  function dur(s) {
    s = Math.max(0, Math.round(s));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60),
      r = s % 60;
    if (m < 60) return m + 'm ' + (r < 10 ? '0' : '') + r + 's';
    var h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }
  function now() {
    return Date.now() + skew;
  }
  function clock(iso) {
    var d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function ring(frac) {
    var r = 7,
      c = 2 * Math.PI * r,
      f = Math.max(0, Math.min(1, frac));
    return (
      '<svg class="nr-ring" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="' +
      r +
      '" class="nr-track"/>' +
      '<circle cx="9" cy="9" r="' +
      r +
      '" class="nr-fill" stroke-dasharray="' +
      c.toFixed(2) +
      '" stroke-dashoffset="' +
      (c * (1 - f)).toFixed(2) +
      '" transform="rotate(-90 9 9)"/></svg>'
    );
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch];
    });
  }
  function draw() {
    var s = state;
    if (!s || !s.enabled) {
      el.hidden = true;
      return;
    }
    var running = s.open.filter(function (o) {
        return o.state === 'running';
      }),
      waiting = s.open.filter(function (o) {
        return o.state === 'waiting';
      }),
      t = now(),
      html,
      tip = [];
    el.hidden = false;
    if (running.length) {
      var since = Math.min.apply(
          null,
          running.map(function (o) {
            return Date.parse(o.since);
          }),
        ),
        took = (t - since) / 1000;
      el.className = 'nextrun is-running';
      html =
        '<span class="nr-live"></span><span>Running now' +
        (running.length > 1
          ? ' on ' + running.length + ' agents'
          : ' on <b>' + esc(running[0].agent) + '</b>') +
        '</span><span class="nr-t">' +
        dur(took) +
        '</span>' +
        '<span class="nr-bar" title="Of the ' +
        dur(s.timeout_s) +
        ' time limit"><i style="width:' +
        Math.min(100, (100 * took) / s.timeout_s).toFixed(1) +
        '%"></i></span>' +
        '<a class="nr-watch" href="/checks/' +
        encodeURIComponent(el.dataset.nextrun || '') +
        '/live?jobs=' +
        running
          .map(function (o) {
            return o.job_id;
          })
          .join(',') +
        '">Watch</a>';
      tip.push(
        'Started ' + clock(new Date(since).toISOString()) + ', time limit ' + dur(s.timeout_s),
      );
    } else if (waiting.length) {
      el.className = 'nextrun is-waiting';
      html =
        '<span class="nr-wait"></span><span>Waiting for ' +
        (waiting.length > 1 ? waiting.length + ' agents' : '<b>' + esc(waiting[0].agent) + '</b>') +
        '</span><span class="nr-t">' +
        dur((t - Date.parse(waiting[0].since)) / 1000) +
        '</span>';
      tip.push('The run is due and waiting for its agent to pick it up.');
    } else if (s.next_due && s.offline) {
      el.className = 'nextrun is-idle';
      html =
        '<span>Waiting for an agent: ' +
        (s.agents.length > 1 ? 'every agent that runs it is' : 'its agent is') +
        ' offline</span> <a href="/agents">Agents</a>';
      tip.push('The next run starts when an agent that runs this check is back online.');
    } else if (s.next_due) {
      var left = (Date.parse(s.next_due) - t) / 1000;
      el.className = 'nextrun';
      html =
        ring(1 - left / s.interval_s) +
        (left > 0.5
          ? '<span>Next run in</span><span class="nr-t">' + dur(left) + '</span>'
          : '<span>Starting the next run…</span>');
      if (left <= 0 && t > askAt) ask(2000);
    } else {
      el.className = 'nextrun is-idle';
      html = '<span>Not scheduled: no agent can run it</span>';
    }
    if (s.agents.length > 1)
      tip.push(
        s.agents
          .slice(0, 12)
          .map(function (a) {
            return a.agent + ': ' + clock(a.next_due);
          })
          .join('\n') + (s.agents.length > 12 ? '\n…and ' + (s.agents.length - 12) + ' more' : ''),
      );
    else if (s.next_due) tip.push('Next run at ' + clock(s.next_due));
    tip.push('Runs every ' + dur(s.interval_s));
    el.title = tip.join('\n');
    if (el.innerHTML !== html) el.innerHTML = html;
  }
  function ask(delay) {
    askAt = now() + (delay || 0) + 4000;
    setTimeout(function () {
      if (asking) return;
      asking = true;
      fetch('/checks/' + id + '/schedule', {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      })
        .then(function (r) {
          return r.ok ? r.json() : null;
        })
        .then(function (j) {
          asking = false;
          if (!j) return;
          skew = Date.parse(j.now) - Date.now();
          state = j;
          draw();
        })
        .catch(function () {
          asking = false;
        });
    }, delay || 0);
  }
  ask(0);
  timer = setInterval(function () {
    if (!document.hidden) draw();
  }, 1000);
  setInterval(function () {
    if (!document.hidden) ask(0);
  }, 15000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) ask(0);
  });
  // a run of this check was picked up, finished or reported: the countdown starts again from the new next run at once
  document.addEventListener('pulse:push', function () {
    ask(300);
  });
})();
