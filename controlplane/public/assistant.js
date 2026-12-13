/* Argus: the assistant. A panel that answers questions about the checks, runs and alerts. It knows which page you are on, offers questions that
   fit it, and can be opened from a button on a failure ("Explain with Argus"), the command palette, or Ctrl or Cmd with J. It asks the server,
   which asks the model with a few read-only lookups of its own; the answer comes with the pages it is based on. Nothing here changes anything. */
(function () {
  var NAME = 'Argus';
  var SPARK =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 3l1.9 5.1L18 10l-5.1 1.9L11 17l-1.9-5.1L4 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>';
  var history = [];
  var open = false;
  var busy = false;
  var btn, panel, list, input, send, chips;

  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'class') e.className = attrs[k];
      else if (k === 'html') e.innerHTML = attrs[k];
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
    }
    [].concat(kids === undefined ? [] : kids).forEach(function (c) {
      if (c === null || c === undefined) return;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  }

  // a small, safe subset of formatting: paragraphs, bullet lists, **bold** and `code`; everything else stays text
  function inline(text) {
    var out = document.createDocumentFragment();
    text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).forEach(function (part) {
      if (!part) return;
      if (/^\*\*[^*]+\*\*$/.test(part)) out.appendChild(h('strong', {}, part.slice(2, -2)));
      else if (/^`[^`]+`$/.test(part)) out.appendChild(h('code', {}, part.slice(1, -1)));
      else out.appendChild(document.createTextNode(part));
    });
    return out;
  }
  function format(text) {
    var box = h('div', { class: 'as-text' });
    var ul = null;
    text.split(/\n/).forEach(function (line) {
      var m = /^\s*[-*•]\s+(.*)$/.exec(line);
      if (m) {
        if (!ul) {
          ul = h('ul');
          box.appendChild(ul);
        }
        var li = h('li');
        li.appendChild(inline(m[1]));
        ul.appendChild(li);
        return;
      }
      ul = null;
      if (!line.trim()) return;
      var p = h('p');
      p.appendChild(inline(line));
      box.appendChild(p);
    });
    return box;
  }

  function where() {
    return location.pathname + location.search;
  }
  // questions that fit the page the person is on
  function suggestions() {
    var path = location.pathname;
    var run = /^\/runs\/job-\d+$/.test(path) || /[?&]run=job-\d+/.test(location.search);
    if (run)
      return ['Explain this failure', 'Is this a one-off?', 'When did this check last pass?'];
    if (/^\/checks\/[0-9a-f-]{36}/.test(path))
      return [
        'Why did this fail recently?',
        'How did it perform this week?',
        'Which agents saw problems?',
      ];
    if (/^\/alerts/.test(path)) return ['What is firing right now?', 'What started this?'];
    return [
      'What is failing right now?',
      'Which checks failed most today?',
      'Summarise the last 24 hours',
    ];
  }
  function drawChips() {
    chips.textContent = '';
    if (history.length) return;
    suggestions().forEach(function (q) {
      chips.appendChild(
        h(
          'button',
          {
            type: 'button',
            class: 'as-chip',
            onclick: function () {
              ask(q);
            },
          },
          q,
        ),
      );
    });
  }

  function say(role, content, sources, bad) {
    var bubble = h('div', { class: 'as-msg as-' + role + (bad ? ' as-bad' : '') });
    bubble.appendChild(
      typeof content === 'string'
        ? role === 'assistant' && !bad
          ? format(content)
          : h('div', { class: 'as-text' }, content)
        : content,
    );
    if (sources && sources.length)
      bubble.appendChild(
        h(
          'div',
          { class: 'as-src' },
          [h('span', { class: 'mut' }, 'Based on')].concat(
            sources.map(function (s) {
              return h('a', { href: s.url }, s.label);
            }),
          ),
        ),
      );
    list.appendChild(bubble);
    list.scrollTop = list.scrollHeight;
    return bubble;
  }

  function ask(text) {
    var q = (text || input.value).trim();
    if (!q || busy) return;
    if (!open) toggle(true);
    input.value = '';
    history.push({ role: 'user', content: q });
    drawChips();
    say('user', q);
    busy = true;
    send.disabled = true;
    var waiting = say(
      'assistant',
      h('div', { class: 'as-typing', 'aria-label': NAME + ' is looking' }, [
        h('i'),
        h('i'),
        h('i'),
      ]),
    );
    fetch('/ui/assistant', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ messages: history.slice(-10), page: where() }),
    })
      .then(function (r) {
        return r.json().then(function (j) {
          return [r.ok, j];
        });
      })
      .then(function (x) {
        waiting.remove();
        if (x[0]) {
          history.push({ role: 'assistant', content: x[1].answer });
          say('assistant', x[1].answer, x[1].sources);
        } else {
          history.pop();
          say('assistant', x[1].error || 'Something went wrong.', null, true);
        }
      })
      .catch(function () {
        waiting.remove();
        history.pop();
        say('assistant', 'Could not reach the server.', null, true);
      })
      .then(function () {
        busy = false;
        send.disabled = false;
        input.focus();
      });
  }

  function toggle(on) {
    open = on === undefined ? !open : on;
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      drawChips();
      input.focus();
    } else btn.focus();
  }

  function build() {
    if (!document.getElementById('main') || document.getElementById('as-btn')) return;
    btn = h(
      'button',
      {
        id: 'as-btn',
        type: 'button',
        class: 'as-btn',
        'aria-expanded': 'false',
        'aria-controls': 'as-panel',
        title: 'Ask ' + NAME + ' (Ctrl or Cmd + J)',
        onclick: function () {
          toggle();
        },
      },
      [h('span', { class: 'as-mark', html: SPARK }), h('span', { class: 'as-lbl' }, 'Ask ' + NAME)],
    );
    list = h('div', { class: 'as-list', role: 'log', 'aria-live': 'polite' });
    chips = h('div', { class: 'as-chips' });
    input = h('textarea', {
      rows: '2',
      placeholder: 'Ask about your checks, runs and alerts',
      'aria-label': 'Your question',
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        ask();
      }
    });
    send = h(
      'button',
      {
        type: 'button',
        class: 'btn pri',
        onclick: function () {
          ask();
        },
      },
      'Send',
    );
    panel = h(
      'section',
      { id: 'as-panel', class: 'as-panel', 'aria-label': NAME, hidden: 'hidden' },
      [
        h('div', { class: 'as-head' }, [
          h('span', { class: 'as-mark', html: SPARK }),
          h('div', { class: 'as-title' }, [
            h('b', {}, NAME),
            h('span', { class: 'mut' }, 'Reads your checks, runs and alerts. Changes nothing.'),
          ]),
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              'aria-label': 'Close ' + NAME,
              onclick: function () {
                toggle(false);
              },
            },
            '×',
          ),
        ]),
        list,
        chips,
        h('div', { class: 'as-foot' }, [input, send]),
      ],
    );
    panel.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') toggle(false);
    });
    document.body.appendChild(panel);
    document.body.appendChild(btn);
    say(
      'assistant',
      'Ask me about a check, a failure or an alert. I look at the results and tell you what I find, and which runs it is based on.',
    );
    drawChips();
  }

  // a button anywhere on a page can hand Argus a question: <button data-ask="Explain this failure">
  document.addEventListener('click', function (e) {
    var t = e.target.closest && e.target.closest('[data-ask]');
    if (!t || !panel) return;
    e.preventDefault();
    ask(t.getAttribute('data-ask'));
  });
  document.addEventListener('keydown', function (e) {
    if (
      (e.metaKey || e.ctrlKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === 'j' &&
      panel
    ) {
      e.preventDefault();
      toggle();
    }
  });
  window.VantageProbeAssistant = {
    open: function (q) {
      if (!panel) return;
      if (q) ask(q);
      else toggle(true);
    },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
  else build();
})();
