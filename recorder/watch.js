/*
 * Watches a page and turns what a person does into steps (a click, typed text, a choice, a key press). It knows nothing about where the steps
 * go: the Chrome extension passes a function that messages its background page, and the recorder inside VantageProbe passes one that tells the
 * agent's browser. One copy, so both record the same way. Needs core.js (finding a target) loaded first.
 */
(function (root) {
  'use strict';
  /** watch({ send(step), enabled() }) starts listening and returns the actions that need a person to ask for them. */
  function watch(opts) {
    var core = root.__vantageprobeCore, last = null, lastAt = 0;
    var enterAt = 0;   // Enter in a field makes the browser click the form's submit button: that click is the Enter, not a second step
    var clicked = null;   // what was last clicked and when: a custom checkbox is a click on something that is not the box
    // the element an event really came from: through an open shadow root the page-level listener sees only the host
    function tgt(e) { var path = e.composedPath && e.composedPath(), t = (path && path[0]) || e.target; return t && t.nodeType === 1 ? t : null; }
    /** The element with the focus, through open shadow roots (the page itself reports only the host of a component). */
    function focused() {
      var a = document.activeElement;
      while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
      return a;
    }
    function overAt(x, y) {
      var el = document.elementFromPoint(x, y);
      while (el && el.shadowRoot) { var inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
      return el;
    }
    var typed = new WeakMap();   // element -> last value recorded, so Enter after typing does not record it twice

    function send(step) {
      if (!opts.enabled()) return;
      var key = JSON.stringify(step), now = Date.now();
      // the same step twice in the same instant is one gesture reported twice (a label and its box); the same step a moment later is a person doing it again
      // (adding three of an item is three clicks on the same button)
      if (key === last && now - lastAt < 80 && step.action !== 'press') return;
      last = key; lastAt = now;
      opts.send(step);
    }

    function isField(el) { return el && /^(input|textarea|select)$/i.test(el.tagName); }
    function textual(el) { return el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset|image|file|range|color)$/i.test(el.type)); }
    function targets(el) { return core.candidates(el); }
    /** A field for a code from an authenticator app (two-step sign-in): marked as one by the page, or named like one. */
    function oneTimeCode(el) {
      if ((el.getAttribute('autocomplete') || '').indexOf('one-time-code') >= 0) return true;
      var words = [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, el.labels && el.labels[0] && el.labels[0].textContent].join(' ');
      return /\b(otp|totp|2fa|mfa|one[- ]?time|authenticat\w*|verification code|security code|auth code)\b/i.test(words);
    }

    var userVal = new WeakMap();   // element -> what the person last typed in it (the page may rewrite the field afterwards, as a list that fills it in when an option is chosen does)
    var pending = [];   // fields typed in and not yet recorded: what flushAll() must not leave behind
    function flush(el) {
      var at = pending.indexOf(el); if (at >= 0) pending.splice(at, 1);
      if (!textual(el)) return;
      var v = userVal.has(el) ? userVal.get(el) : core.valueFor(el);
      if (typed.get(el) === v) return; typed.set(el, v);
      // a code from an authenticator app is different every time: the step makes it from the key (kept as a secret) when the test runs
      if (oneTimeCode(el) && /^\d{4,8}$/.test(String(el.value).trim())) {
        send({ action: 'totp', name: 'Type the one-time code into ' + core.describe(el), targets: targets(el), value: '{{secret.MFA_KEY}}' });
        return;
      }
      send({ action: 'fill', name: 'Type into ' + core.describe(el), targets: targets(el), value: v });
    }

    // A press is looked at before the page reacts to it. A list option often chooses itself on mousedown and then removes itself, taking the click's target
    // with it (the click lands on whatever was behind), and it often rewrites the field that was being typed in. So what was typed is recorded as it was, and
    // what was pressed is read now, while it is still there.
    var down = null, slowDown = false, earlySent = null;
    document.addEventListener('mousedown', function (e) {
      if (!e.isTrusted || e.button !== 0) return;
      var el = tgt(e); if (!el) return;
      var act = focused(); if (act && act !== el && textual(act)) flush(act);
      down = null; dragSeen = false;   // a drop reported by the browser belongs to the press before this one
      if (slowDown) return;
      var began = Date.now();
      try {
        var m = core.meaningful(el);
        if (isField(m) && !/^(button|submit|reset|image)$/i.test(m.type || '')) return;
        down = { el: el, m: m, at: began, x: e.clientX, y: e.clientY, targets: targets(m), name: core.describe(m) };
      } catch (err) { down = null; }
      if (Date.now() - began > 60) slowDown = true;   // a page so large that this is felt: fall back to reading at click time
      // A window the page opened (a sign-in popup, a consent dialog) often closes itself on the click, and a step sent as the window goes can be lost with it: there the
      // press is the step, sent now, and the click that follows is not recorded a second time.
      if (down && (window.__vantageprobeEarlyClicks || window.opener) && !(down.m.tagName === 'LABEL')) {
        var d = down; earlySent = d.el;
        send({ action: e.detail === 2 ? 'dblclick' : 'click', name: 'Click ' + d.name, targets: d.targets });
      }
    }, true);

    // When the pressed element is removed before the button is released there is no click at all (the browser has no element to report it on). The press is
    // then the step: if no click arrives right after the release, it is recorded from what was read at the press.
    var clickSeen = false, suppressClick = 0, dragSeen = false;
    document.addEventListener('mouseup', function (e) {
      if (!e.isTrusted || e.button !== 0 || !down) return;
      var d = down; clickSeen = false;
      // pressed on one thing, moved, and released over another: that is a drag, not a click (a page that moves things with the pointer rather than with the browser's own drag and drop)
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10) {
        var over = overAt(e.clientX, e.clientY);
        if (over && over !== d.el && !d.el.contains(over) && !over.contains(d.el)) {
          down = null; suppressClick = Date.now() + 300;
          if (dragSeen) { dragSeen = false; return; }
          var to = core.meaningful(over);
          send({ action: 'dragTo', name: 'Drag ' + d.name + ' to ' + core.describe(to), targets: d.targets, to: targets(to) });
          return;
        }
      }
      setTimeout(function () {
        if (clickSeen || down !== d) return;
        down = null;
        send({ action: 'click', name: 'Click ' + d.name, targets: d.targets });
      }, 40);
    }, true);

    document.addEventListener('click', function (e) {
      var el = tgt(e); if (!el || !e.isTrusted) return;
      clickSeen = true;
      if (suppressClick > Date.now()) { suppressClick = 0; return; }   // the click that follows a drag is part of the drag
      if (earlySent && (earlySent === el || earlySent.contains(el) || el.contains(earlySent))) { earlySent = null; return; }   // recorded at the press
      earlySent = null;
      // the pressed element left the page before the click arrived: the click it was is the one that was pressed, not the element the browser fell back to
      // (the browser reports a click on the nearest element that holds where the press and the release were, so a press on something that then went, or moved
      // out from under the pointer, arrives as a click on an element around it)
      if (down && Date.now() - down.at < 2000 && e.detail > 0 && el !== down.el) {
        var gone = down; down = null;
        send({ action: e.detail === 2 ? 'dblclick' : 'click', name: 'Click ' + gone.name, targets: gone.targets });
        return;
      }
      down = null;
      if (e.detail === 0 && Date.now() - enterAt < 150) return;
      var act = focused(); if (act && act !== el && textual(act)) flush(act);   // typed text is recorded before the click that follows it
      var m = core.meaningful(el);
      // a click on a label makes the browser click its box too: the label is what was clicked
      if (!(clicked && Date.now() - clicked.at < 100 && (clicked.el.control === m || clicked.el.contains(m)))) clicked = { el: m, raw: el.closest('svg') || el, at: Date.now() };
      if (isField(m) && !/^(button|submit|reset|image)$/i.test(m.type || '') ) return;   // focusing a field is not a step; its change is
      if (m.tagName === 'LABEL' && (m.control || m.querySelector('input,select,textarea'))) return;   // the control's own change records it
      send({ action: e.detail === 2 ? 'dblclick' : 'click', name: 'Click ' + core.describe(m), targets: targets(m) });
    }, true);

    // the browser's own drag and drop: what was picked up, and where it was let go
    var dragSrc = null;
    document.addEventListener('dragstart', function (e) {
      var t = tgt(e); if (!e.isTrusted || !t) return;
      var m = core.meaningful(t); dragSrc = { targets: targets(m), name: core.describe(m) };
    }, true);
    document.addEventListener('drop', function (e) {
      var t = tgt(e); if (!e.isTrusted || !dragSrc || !t) return;
      var to = core.meaningful(t), from = dragSrc; dragSrc = null; dragSeen = true;
      send({ action: 'dragTo', name: 'Drag ' + from.name + ' to ' + core.describe(to), targets: from.targets, to: targets(to) });
    }, true);

    document.addEventListener('change', function (e) {
      var el = tgt(e); if (!el || !isField(el) || !e.isTrusted) return;
      // a file chosen: the step names it, to be put in the tests folder (under files/) before the test runs
      if (el.type === 'file') {
        var names = [].map.call(el.files || [], function (f) { return f.name; });
        if (names.length) send({ action: 'upload', name: 'Upload ' + names.join(', '), targets: core.candidates(el, { state: true }), value: names.map(function (n) { return 'files/' + n; }).join(', ') });
        return;
      }
      if (el.tagName === 'SELECT' && el.multiple) {
        // a list that allows more than one: every option chosen now, one per line
        var picked = [].filter.call(el.options, function (x) { return x.selected; }).map(function (x) { return x.label || x.text || x.value; });
        send({ action: 'select', name: 'Choose in ' + core.describe(el), targets: targets(el), value: picked.join('\n') });
      }
      else if (el.tagName === 'SELECT') { var o = el.options[el.selectedIndex]; send({ action: 'select', name: 'Choose in ' + core.describe(el), targets: targets(el), value: o ? (o.label || o.text || o.value) : el.value }); }
      else if (el.type === 'checkbox' || el.type === 'radio') {
        // the box is read by what it is; when a different thing was clicked (a styled box beside a hidden input, a label) that goes along as the control to click
        var via = clicked && Date.now() - clicked.at < 800 && clicked.el !== el && !el.contains(clicked.el) ? core.candidates(clicked.raw, { literal: true }).concat(targets(clicked.el)).filter(function (t, i, all) { return all.indexOf(t) === i; }).slice(0, 5) : null;
        var on = el.type === 'radio' || el.checked;
        var step = { action: on ? 'check' : 'uncheck', name: (el.type === 'radio' ? 'Choose ' : on ? 'Tick ' : 'Untick ') + core.describe(el), targets: core.candidates(el, { state: true }) };
        if (via && via.length) step.via = via;
        send(step);
      }
      else flush(el);
    }, true);

    document.addEventListener('keydown', function (e) {
      if (!e.isTrusted) return;
      var el = tgt(e);
      if (e.key === 'Enter' && textual(el)) { enterAt = Date.now(); flush(el); send({ action: 'press', name: 'Press Enter', targets: targets(el), value: 'Enter' }); }
      else if (e.key === 'Escape' || (e.key === 'Tab' && false)) send({ action: 'press', name: 'Press ' + e.key, value: e.key });
    }, true);

    // typed text is recorded when the person moves on, and also after a pause: someone who types and then finishes (or stops the recording) never leaves the field,
    // and the last thing they typed would otherwise be lost
    var pause = new WeakMap();
    document.addEventListener('input', function (e) {
      var el = tgt(e); if (!e.isTrusted || !el || !textual(el)) return;
      userVal.set(el, core.valueFor(el));
      if (pending.indexOf(el) < 0) pending.push(el);
      clearTimeout(pause.get(el)); pause.set(el, setTimeout(function () { flush(el); }, 1000));
    }, true);

    window.addEventListener('pagehide', function () { var a = focused(); if (a && textual(a)) flush(a); });

    // right-click: remember what was under the pointer, for the "check this is visible" menu item
    var ctxEl = null;
    document.addEventListener('contextmenu', function (e) { ctxEl = tgt(e); }, true);

    return {
      /** What a person looks at to choose something on this page: the things that can be clicked, typed in or read, each with the name a step would give it, the first target a step would use, and where it is. */
      outline: function (max) {
        var seen = [], list = [];
        [].forEach.call(document.querySelectorAll('a[href],button,input,select,textarea,summary,[role],[onclick],[data-testid],[data-test],h1,h2,h3,h4,label,img[alt],th'), function (el) {
          if (list.length >= (max || 150) || el.closest('[hidden]') || !core.isVisible(el)) return;
          var m = core.meaningful(el);
          if (seen.indexOf(m) >= 0) return;
          seen.push(m);
          var r = m.getBoundingClientRect();
          if (r.bottom < 0 || r.right < 0) return;
          var t = targets(m);
          list.push({
            tag: m.tagName.toLowerCase(),
            role: core.roleOf ? String(core.roleOf(m) || '') : '',
            name: core.describe(m),
            target: t[0] || '',
            box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          });
        });
        return list;
      },
      /** What a person pointing at this element would want to know: what it is called, how a step would find it, and what state it is in. A password's value is never read. */
      describeAt: function (el) {
        var m = core.meaningful(el), r = m.getBoundingClientRect(), attrs = {};
        ['id', 'name', 'type', 'href', 'placeholder', 'aria-label', 'title', 'alt', 'data-testid', 'data-test', 'data-cy'].forEach(function (k) {
          var v = m.getAttribute(k);
          if (v !== null && v !== '') attrs[k] = String(v).slice(0, 200);
        });
        var field = /^(input|textarea|select)$/i.test(m.tagName);
        return {
          tag: m.tagName.toLowerCase(),
          role: core.roleOf ? String(core.roleOf(m) || '') : '',
          name: core.describe(m),
          text: field ? '' : String(m.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          targets: targets(m).slice(0, 5),
          attrs: attrs,
          visible: core.isVisible(m),
          enabled: !m.disabled,
          checked: typeof m.checked === 'boolean' ? m.checked : null,
          box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        };
      },
      /** The element at a point on the page, looking through open shadow roots. */
      at: overAt,
      /** Record what is typed in the field being typed in now, without waiting for the person to leave it. */
      flush: function () {
        // everything typed that has not been recorded yet, the focused field first
        var a = focused(); if (a && textual(a)) flush(a);
        pending.slice().forEach(function (el) { flush(el); });
      },
      /** Treat what is in the fields now as already recorded: the page was changed by something other than the person (a step being tried), and that is not theirs to record. */
      sync: function () {
        [].forEach.call(document.querySelectorAll('input,textarea'), function (el) { if (textual(el)) typed.set(el, core.valueFor(el)); });
        last = '';
        clicked = null;
      },
      /** Use the element last pointed at (right-click, or a click in "check" mode) as something that must be on the page. */
      assertVisible: function (el) { el = el || ctxEl; if (el) send({ action: 'assertVisible', name: 'Check ' + core.describe(el) + ' is visible', targets: targets(el) }); },
      /** The pointer rests on this element: the content that shows only while it does (a menu, a tooltip) is then there to act on. */
      hover: function (el) { el = el || ctxEl; if (el) { el = core.meaningful(el); send({ action: 'hover', name: 'Hover over ' + core.describe(el), targets: targets(el) }); } },
      /** Use the selected text (or the text of the element pointed at) as text that must appear. */
      assertText: function (el) {
        el = el || ctxEl;
        var sel = (getSelection() || '').toString().replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!sel && el) sel = String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (sel) send({ action: 'assertText', name: 'Check text', targets: el ? targets(el) : ['css=body'], value: sel });
      },
      /** Pick an option of a <select> by its label, as a person would from its list, and record it. Used where the list cannot be shown. */
      choose: function (select, label) {
        var i = -1;
        for (var k = 0; k < select.options.length; k++) { var o = select.options[k]; if ((o.label || o.text) === label) { i = k; break; } }
        if (i < 0) return;
        select.selectedIndex = i;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
        send({ action: 'select', name: 'Choose in ' + core.describe(select), targets: targets(select), value: label });
      },
      /**
       * A state an element must be in: enabled, disabled, ticked, not ticked, a value, a selected option, data in it (table or list) or a loaded
       * value. Text and visibility are assertText and assertVisible.
       */
      assertState: function (kind, el) {
        el = el || ctxEl; if (!el) return;
        if (kind === 'url') { send({ action: 'assertUrl', name: 'Check the address', value: location.pathname + location.search }); return; }
        // that a table, list or panel has data in it, and that a value that loads has arrived: neither names the data, which is what changes
        if (kind === 'populated') {
          var box = (el.closest && el.closest('table,[role=table],[role=grid],[role=treegrid],[role=list],[role=listbox],[role=tree],ul,ol')) || el;
          var bt = core.candidates(box, { literal: true, noText: true });
          if (bt.length) send({ action: 'assertPopulated', name: 'Check ' + core.describe(box) + ' has data', targets: bt });
          return;
        }
        if (kind === 'loaded') {
          var vt = core.candidates(el, { literal: true, noText: true, noName: true });
          if (vt.length) send({ action: 'assertLoaded', name: 'Check ' + core.describe(el) + ' shows a value', targets: vt });
          return;
        }
        var control = /^(input|select|textarea|button)$/i.test(el.tagName) ? el : (el.control || el.querySelector('input,select,textarea,button') || core.meaningful(el));
        var t = core.describe(control), step;
        if (kind === 'enabled') step = { action: 'assertEnabled', name: 'Check ' + t + ' is enabled', targets: targets(control) };
        else if (kind === 'disabled') step = { action: 'assertDisabled', name: 'Check ' + t + ' is disabled', targets: targets(control) };
        else if (kind === 'checked' || kind === 'unchecked') step = { action: kind === 'checked' ? 'assertChecked' : 'assertUnchecked', name: 'Check ' + t + (kind === 'checked' ? ' is ticked' : ' is not ticked'), targets: core.candidates(control, { state: true }) };
        else if (kind === 'value') { if ((control.getAttribute('type') || '').toLowerCase() === 'password') return; step = { action: 'assertValue', name: 'Check the value of ' + t, targets: targets(control), value: control.value }; }
        else if (kind === 'selected') { if (control.tagName !== 'SELECT') return; var o = control.options[control.selectedIndex]; step = { action: 'assertSelected', name: 'Check the choice in ' + t, targets: targets(control), value: o ? (o.label || o.text || o.value) : '' }; }
        if (step && step.targets && step.targets.length) send(step);
      },
      /** A new recording starts: forget what the last one saw. */
      reset: function () { last = null; },
    };
  }
  root.__vantageprobeWatch = watch;
})(typeof self !== 'undefined' ? self : this);
