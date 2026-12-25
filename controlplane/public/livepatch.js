/* Brings the page on screen in line with the page as the server sends it now, changing only what the server changed. (When to do it is pulse.js.)

   It keeps a second copy of the page: what the server has said so far and the screen was given. A newer page is compared with that copy and not with
   the screen, because scripts and the person have changed the screen meanwhile (a chosen tab, a ticked box, times in their own zone), and to the
   server none of that is a difference. Each change is made in both, so the copy always says what the screen was given.

     - Rows and blocks are told apart by what they are about (keyOf), not by where they stand. When a list changes its order, a row takes its ticked box,
       its open details and its buttons with it: what stands beside a name always acts on that name.
     - What a script or the person changed stays: a class, a style, a section that was opened, words a script writes itself (TOLD).
     - A field keeps what was typed or chosen in it.
     - Selected text does not change under the pointer, and a row with a field that is being typed in stays where it is. Such a part waits, and only it:
       the answer says that something is still owed.
     - It is all or nothing. The changes are worked out first; when one of them needs a script (a chart that appears), none is made and the caller loads
       the page again. */
(function () {
  'use strict';

  // a script draws these and keeps them current itself: only what the server says about them, their attributes, is passed on
  var DRAWN = '.ichart, .rangenav, .txview, .iwf, .epv, .pr, .vsl, [data-nextrun], [data-locgrid]';
  // a script took hold of these when the page was loaded: one that appears or goes away needs the page to be loaded again
  var HELD =
    '.ichart, .rangenav, .txview, .iwf, .epv, .wmap, select[data-picker], [data-nextrun], canvas, iframe';
  // the words in these are written by a script, from what the server says in their attributes
  var TOLD = 'time[datetime], .chartscope, .epv-when, .epv-window';
  // what tells one thing from another
  var NAMES = ['id', 'data-key', 'data-id', 'data-place'];

  function list(nodes) {
    return Array.prototype.slice.call(nodes);
  }
  function isElement(n) {
    return n.nodeType === 1;
  }
  function isField(n) {
    return /^(INPUT|SELECT|TEXTAREA)$/.test(n.tagName);
  }
  function isChoice(field) {
    return /^(checkbox|radio)$/.test(field.type);
  }
  // a field a person writes or picks in, not one that carries something for the server or is a button
  function isWritten(field) {
    return !isChoice(field) && !/^(hidden|submit|button|reset|image)$/.test(field.type);
  }
  function has(n, selector) {
    return isElement(n) && (n.matches(selector) || !!n.querySelector(selector));
  }

  // What a row, a block or a field is about, or '' when nothing says so.
  function keyOf(e) {
    for (var i = 0; i < NAMES.length; i++) {
      var v = e.getAttribute(NAMES[i]);
      if (v) return NAMES[i] + ' ' + v;
    }
    if (isField(e))
      return [e.type, e.getAttribute('name'), isChoice(e) ? e.getAttribute('value') : ''].join(' ');
    if (/^(TR|LI)$/.test(e.tagName)) {
      // the box it is chosen with, or the page it leads to
      var box = e.querySelector('input[type=checkbox][value]');
      if (box) return 'box ' + box.getAttribute('value');
      var link = e.querySelector('a[href]');
      if (link) return 'link ' + link.getAttribute('href');
    }
    return '';
  }
  function keyed(n) {
    return isElement(n) ? keyOf(n) : '';
  }
  // two states of one thing, as far as the two of them can tell
  function alike(a, b) {
    return a.nodeName === b.nodeName && keyed(a) === keyed(b);
  }
  // for what has no name of its own: an element of the same sort, or text
  function sort(n) {
    return isElement(n)
      ? n.nodeName + '.' + (n.getAttribute('class') || '').split(' ')[0]
      : n.nodeName;
  }

  // For each node of the newer list the one of the older list it is another state of, or null when it is new.
  function match(olds, news) {
    if (
      olds.length === news.length &&
      news.every(function (b, i) {
        return alike(olds[i], b);
      })
    )
      return olds.slice();
    var found = news.map(function () {
        return null;
      }),
      used = new Set();
    // `name` gives what to compare by, or '' for a node that this round is not about
    function round(name) {
      var waiting = new Map();
      olds.forEach(function (a) {
        var k = used.has(a) ? '' : name(a);
        if (!k) return;
        if (waiting.has(k)) waiting.get(k).push(a);
        else waiting.set(k, [a]);
      });
      news.forEach(function (b, i) {
        var k = found[i] ? '' : name(b);
        var a = k && waiting.has(k) ? waiting.get(k).shift() : null;
        if (!a) return;
        found[i] = a;
        used.add(a);
      });
    }
    // word for word the same
    round(function (n) {
      return isElement(n) ? n.outerHTML : '"' + n.nodeValue;
    });
    // the same thing in another state
    round(function (n) {
      var k = keyed(n);
      return k ? n.nodeName + ' ' + k : '';
    });
    // and what has no name, in the order it stands
    round(function (n) {
      return keyed(n) ? '' : sort(n);
    });
    return found;
  }

  // Of nodes that are to stand in the order of `found`, the most that can stay where they are (the longest run that is in that order already).
  function staying(olds, found) {
    var place = new Map();
    olds.forEach(function (a, i) {
      place.set(a, i);
    });
    var kept = found.filter(Boolean),
      ends = [], // ends[n]: the last of the best run of n + 1 nodes, as an index into kept
      before = [];
    kept.forEach(function (a, i) {
      var lo = 0,
        hi = ends.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (place.get(kept[ends[mid]]) < place.get(a)) lo = mid + 1;
        else hi = mid;
      }
      before[i] = lo ? ends[lo - 1] : -1;
      ends[lo] = i;
    });
    var stay = new Set();
    for (var i = ends.length ? ends[ends.length - 1] : -1; i >= 0; i = before[i]) stay.add(kept[i]);
    return stay;
  }

  // ---- what the person is doing ----

  function selected(n) {
    var s = getSelection();
    return !!s && s.rangeCount > 0 && !s.isCollapsed && s.containsNode(n, true);
  }
  // moving this or taking it away would take something out of the person's hands
  function inUse(n) {
    if (selected(n)) return true;
    if (!isElement(n)) return false;
    var a = document.activeElement;
    if (
      a &&
      a !== document.body &&
      n.contains(a) &&
      (a.isContentEditable || (isField(a) && isWritten(a)))
    )
      return true;
    return list(n.querySelectorAll('video, audio')).some(function (m) {
      return !m.paused;
    });
  }
  // A node that is put somewhere else loses the focus. It gets it back.
  function keepingFocus(work) {
    var a = document.activeElement;
    work();
    if (a && a !== document.body && a !== document.activeElement && a.isConnected)
      a.focus({ preventScroll: true });
  }

  // ---- one attribute ----

  function put(e, name, value) {
    if (value === null) e.removeAttribute(name);
    else e.setAttribute(name, value);
  }
  function words(text) {
    return (text || '').split(/\s+/).filter(Boolean);
  }
  // only the classes the server took away or gave: a script's own (the chosen tab, a folded section) stay
  function classes(e, was, now) {
    var a = words(was),
      b = words(now);
    a.forEach(function (c) {
      if (b.indexOf(c) < 0) e.classList.remove(c);
    });
    b.forEach(function (c) {
      if (a.indexOf(c) < 0) e.classList.add(c);
    });
  }
  function styles(e, was, now) {
    var a = document.createElement('i').style,
      b = document.createElement('i').style;
    a.cssText = was || '';
    b.cssText = now || '';
    list(a).forEach(function (p) {
      if (!b.getPropertyValue(p)) e.style.removeProperty(p);
    });
    list(b).forEach(function (p) {
      var v = b.getPropertyValue(p);
      if (v !== a.getPropertyValue(p)) e.style.setProperty(p, v, b.getPropertyPriority(p));
    });
  }

  // What a browser without scripts would show is markup in a page that was fetched and plain text in this one: it is no part of the comparison.
  function bare(root) {
    root.querySelectorAll('noscript').forEach(function (e) {
      e.textContent = '';
    });
    return root;
  }

  /* `screen` is the part of the page to keep current, `sent` a copy of it from before any script changed it. */
  window.LivePatch = function (screen, sent) {
    var copy = bare(sent),
      liveOf = new WeakMap(); // for each node of the copy, the node on screen

    // The same page twice, one of them possibly with something put in by a script: in order, skipping what is not in the copy.
    function pair(c, s) {
      liveOf.set(c, s);
      var next = s.firstChild;
      list(c.childNodes).forEach(function (k) {
        for (var t = next; t; t = t.nextSibling) {
          if (t.nodeName !== k.nodeName) continue;
          if (isElement(k) ? k.id && k.id !== t.id : k.nodeValue !== t.nodeValue) continue;
          pair(k, t);
          next = t.nextSibling;
          return;
        }
      });
    }
    pair(copy, screen);

    // the node on screen, if a script has not taken it away
    function live(c) {
      var s = liveOf.get(c);
      return s && s.isConnected ? s : null;
    }
    // the child of `box` that is or holds what is on screen for this node (a script may have put a frame around it)
    function childIn(box, c) {
      var s = live(c);
      while (s && s.parentNode !== box) s = s.parentNode;
      return s;
    }

    var todo, owed;

    // Without a node on screen (`s`) only the copy learns of it.
    function planAttributes(c, n, s, leave) {
      var names = new Set();
      list(c.attributes)
        .concat(list(n.attributes))
        .forEach(function (a) {
          names.add(a.name);
        });
      names.forEach(function (k) {
        var was = c.getAttribute(k),
          now = n.getAttribute(k);
        if (was === now) return;
        todo.push(function () {
          put(c, k, now);
          if (!s || k === leave) return;
          if (k === 'class') classes(s, was, now);
          else if (k === 'style') styles(s, was, now);
          // what a script or the person has changed (a section that was opened) is theirs from then on
          else if (s.getAttribute(k) === was) put(s, k, now);
        });
      });
    }

    // what is inside is not compared, only remembered
    function remember(c, n) {
      todo.push(function () {
        c.replaceChildren.apply(c, list(n.childNodes));
      });
      return true;
    }

    // What was not touched follows the server, what was typed or chosen stays.
    function planField(c, n, s) {
      var written = isWritten(s);
      if (written && s === document.activeElement) return (owed = true);
      planAttributes(c, n, s, written ? 'value' : '');
      if (s.tagName === 'SELECT' && !s.matches('[data-picker]')) return planChildren(c, n, s);
      if (written && s.tagName !== 'SELECT' && s.value === s.defaultValue)
        todo.push(function () {
          s.value = s.defaultValue =
            n.tagName === 'TEXTAREA' ? n.textContent : n.getAttribute('value') || '';
        });
      return remember(c, n);
    }

    // The words on screen are not the ones the server sent any more (the browser translated the page, say): this part is made anew.
    function planAnew(c, n, s) {
      if (inUse(s)) return (owed = true);
      if (has(c, HELD) || has(n, HELD)) return false;
      todo.push(function () {
        s.replaceChildren.apply(
          s,
          list(n.childNodes).map(function (k) {
            return document.importNode(k, true);
          }),
        );
        c.replaceChildren.apply(c, list(n.childNodes));
        pair(c, s);
      });
      return true;
    }

    function planText(c, n, s) {
      var told = s.parentNode.closest(TOLD);
      if (!told && selected(s)) return (owed = true);
      todo.push(function () {
        c.nodeValue = n.nodeValue;
        if (!told) s.nodeValue = n.nodeValue;
      });
      return true;
    }

    function planChildren(c, n, s) {
      var olds = list(c.childNodes),
        news = list(n.childNodes),
        a = 0,
        z = 0;
      while (a < olds.length && a < news.length && olds[a].isEqualNode(news[a])) a++;
      while (
        z < olds.length - a &&
        z < news.length - a &&
        olds[olds.length - 1 - z].isEqualNode(news[news.length - 1 - z])
      )
        z++;
      var all = olds,
        after = olds.slice(olds.length - z); // what follows is the same as before
      olds = olds.slice(a, olds.length - z);
      news = news.slice(a, news.length - z);
      if (!olds.length && !news.length) return true;
      if (s.closest(TOLD) && !olds.concat(news).some(isElement)) return remember(c, n);

      var found = match(olds, news),
        kept = new Set(found),
        gone = olds.filter(function (k) {
          return !kept.has(k);
        });
      function held(k) {
        return has(k, HELD);
      }
      if (gone.some(held)) return false;
      if (
        news.some(function (k, i) {
          return !found[i] && held(k);
        })
      )
        return false;
      for (var i = 0; i < news.length; i++) {
        if (!found[i] || found[i].isEqualNode(news[i])) continue;
        var there = live(found[i]);
        if (!there && !isElement(found[i])) return planAnew(c, n, s);
        // (without one on screen: a script took it away, a note that was shown as a message, and it stays away)
        if (!plan(found[i], news[i], there)) return false;
      }
      var stay = staying(olds, found);
      if (!gone.length && stay.size === news.length) return true; // the same nodes in the same order

      todo.push(function () {
        // where on screen the list ends: at what follows it, or else behind its last node
        var ref = null,
          cref = after[0] || null,
          k;
        for (k = 0; k < after.length && !ref; k++) ref = childIn(s, after[k]);
        for (k = all.length - 1; k >= 0 && !after.length; k--) {
          var last = childIn(s, all[k]);
          if (!last) continue;
          ref = last.nextSibling;
          break;
        }
        gone.forEach(function (g) {
          var shown = childIn(s, g);
          if (shown && inUse(shown)) {
            owed = true; // it goes when the person is done with it
            return;
          }
          if (shown && shown === ref) ref = shown.nextSibling;
          if (shown) shown.remove();
          g.remove();
        });
        for (k = news.length - 1; k >= 0; k--) {
          var node = found[k],
            here;
          if (!node) {
            node = news[k];
            here = document.importNode(node, true);
            c.insertBefore(node, cref);
            s.insertBefore(here, ref);
            pair(node, here);
          } else {
            here = childIn(s, node);
            if (!stay.has(node)) {
              if (here && inUse(here)) {
                owed = true;
                continue;
              }
              c.insertBefore(node, cref);
              if (here) s.insertBefore(here, ref);
            }
          }
          cref = node;
          if (here) ref = here;
        }
      });
      return true;
    }

    // Works out what to do for one node that is not the same any more. False when it cannot be done by hand.
    function plan(c, n, s) {
      if (!isElement(c)) return planText(c, n, s);
      if (s && /^(VIDEO|AUDIO)$/.test(s.nodeName) && !s.paused) return (owed = true); // it is being watched
      if (s && isField(c)) return planField(c, n, s);
      planAttributes(c, n, s);
      if (!s || c.matches(DRAWN)) return remember(c, n);
      return planChildren(c, n, s);
    }

    /* Takes in a newer page (its counterpart of `screen`). Null when that cannot be done by hand, and then nothing was changed. Otherwise whether
       something had to wait for the person (`owed`): it is made up for by the next page that is taken in. */
    return function (now) {
      todo = [];
      owed = false;
      bare(now);
      if (!copy.isEqualNode(now) && !plan(copy, now, screen)) return null;
      keepingFocus(function () {
        todo.forEach(function (step) {
          step();
        });
      });
      return { owed: owed };
    };
  };
})();
