/*
 * Turns a clicked element into an ordered list of ways to find it, best first, in the targets syntax the VantageProbe no-code editor
 * understands (testid=, role=, label=, placeholder=, text=, css=). Pure functions of the DOM: no extension APIs, so it can be loaded into any page.
 */
(function (root) {
  'use strict';
  var TESTID_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa'];
  var q = function (s) { return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; };
  var clean = function (s) { return String(s || '').replace(/\s+/g, ' ').trim(); };
  // ids that look generated (react-aria-1234, :r1:, ember456, long hex) change between visits
  var dynamicId = function (id) { return !id || /\d{3,}/.test(id) || /^[:_]/.test(id) || /^(ember|react|radix|headlessui|mui)-?/i.test(id) || /[0-9a-f]{8,}/i.test(id); };

  function roleOf(el) {
    var explicit = el.getAttribute('role'); if (explicit) return explicit;
    var t = el.tagName.toLowerCase();
    if (t === 'button') return 'button';
    if (t === 'a' && el.hasAttribute('href')) return 'link';
    if (t === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';   // a list shown open, or one that allows several, is a listbox
    if (t === 'textarea') return 'textbox';
    if (t === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].indexOf(type) >= 0) return 'button';
      if (type === 'checkbox') return 'checkbox'; if (type === 'radio') return 'radio';
      if (['text', 'email', 'tel', 'url', 'password', 'search', 'number'].indexOf(type) >= 0) return type === 'search' ? 'searchbox' : 'textbox';
    }
    if (/^h[1-6]$/.test(t)) return 'heading';
    return '';
  }

  /** The text of a node as a name is made from it: what is hidden from assistive technology (an aria-hidden asterisk marking a required field) is left out. */
  function nameText(node) {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1 || node.getAttribute('aria-hidden') === 'true') return '';
    var out = ''; for (var k = node.firstChild; k; k = k.nextSibling) out += nameText(k) + (k.nodeType === 1 ? ' ' : '');
    return out;
  }

  function labelOf(el, plain) {
    var aria = clean(el.getAttribute('aria-label')); if (aria) return aria;
    var by = el.getAttribute('aria-labelledby');
    var text = plain ? function (n) { return n.textContent; } : nameText;
    if (by) { var txt = by.split(/\s+/).map(function (id) { var n = (el.getRootNode && el.getRootNode().getElementById ? el.getRootNode() : el.ownerDocument).getElementById(id); return n ? text(n) : ''; }).join(' '); if (clean(txt)) return clean(txt); }
    if (el.labels && el.labels.length) { var l = clean(text(el.labels[0])); if (l) return l; }
    return '';
  }

  function nameOf(el) {
    var t = el.tagName.toLowerCase();
    var l = labelOf(el); if (l) return l;
    if (t === 'input' && ['button', 'submit', 'reset'].indexOf((el.getAttribute('type') || '').toLowerCase()) >= 0) return clean(el.value);
    if (t === 'input' && el.getAttribute('type') === 'image') return clean(el.getAttribute('alt'));
    return clean(el.textContent).slice(0, 80);
  }

  var esc = function (s) { return root.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&'); };

  // ---- shadow DOM: an element inside an open shadow root is reached through its host. The runner's css reads straight through ("my-card button"), so a path is a
  // host's path followed by a path inside the shadow root; the pieces are remembered, to check that the whole finds exactly one element.
  var chains = {};
  /** querySelectorAll that also looks inside open shadow roots. */
  function dq(scope, sel) {
    var out = [].slice.call(scope.querySelectorAll(sel)), all = scope.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) if (all[i].shadowRoot) out = out.concat(dq(all[i].shadowRoot, sel));
    return out;
  }
  function resolveChain(chain, doc) {
    var scope = doc;
    for (var i = 0; i < chain.length; i++) {
      var m;
      try { m = scope.querySelectorAll(chain[i]); } catch (e) { return []; }
      if (i === chain.length - 1) return [].slice.call(m);
      if (m.length !== 1 || !m[0].shadowRoot) return [];
      scope = m[0].shadowRoot;
    }
    return [];
  }
  /** What a css target finds on the page: the whole path, through shadow roots where it goes through them. */
  function cssFind(doc, sel) { return chains[sel] ? resolveChain(chains[sel], doc) : dq(doc, sel); }

  /** A short css path to an element within its own tree (the document or one shadow root). */
  function cssWithin(el, scope) {
    var top = scope.documentElement || null;
    if (el.id && !dynamicId(el.id) && scope.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    var nm = el.getAttribute('name');
    if (nm && !dynamicId(nm)) { var sel = esc(el.tagName.toLowerCase()) + '[name=' + q(nm) + ']'; if (scope.querySelectorAll(sel).length === 1) return sel; }
    // a short structural path, anchored at the nearest stable ancestor
    var parts = [], node = el;
    while (node && node.nodeType === 1 && node !== top && parts.length < 5) {
      var tag = esc(node.tagName.toLowerCase());
      if (node.id && !dynamicId(node.id)) { parts.unshift('#' + esc(node.id)); break; }
      var idx = 1, sib = node; while ((sib = sib.previousElementSibling)) if (sib.tagName === node.tagName) idx++;
      var same = node.parentElement ? [].filter.call(node.parentElement.children, function (c) { return c.tagName === node.tagName; }).length : 1;
      parts.unshift(same > 1 ? tag + ':nth-of-type(' + idx + ')' : tag);
      node = node.parentElement;
    }
    var short = parts.join(' > ') || esc(el.tagName.toLowerCase());
    try { if (scope.querySelectorAll(short).length === 1) return short; } catch (e) { /* fall through to the full path */ }
    return fullWithin(el, top);
  }
  /** The whole path from the top of its tree, by position, which is always unique. */
  function fullWithin(el, top) {
    var full = [], n = el;
    while (n && n.nodeType === 1 && n !== top) {
      var k = 1, sb = n; while ((sb = sb.previousElementSibling)) k++;
      full.unshift(esc(n.tagName.toLowerCase()) + ':nth-child(' + k + ')');
      n = n.parentElement;
    }
    return full.join(' > ');
  }
  function cssOf(el) {
    var rootNode = el.getRootNode && el.getRootNode();
    if (rootNode && rootNode.host) {
      var host = cssOf(rootNode.host), inner = cssWithin(el, rootNode), whole = host + ' ' + inner;
      chains[whole] = (chains[host] || [host]).concat([inner]);
      return whole;
    }
    return cssWithin(el, el.ownerDocument);
  }

  /** A css path that parses and finds this element, or the plain path of positions, which always does. */
  function cssFor(el) {
    var doc = el.ownerDocument, path = cssOf(el);
    try { if (cssFind(doc, path).indexOf(el) >= 0) return path; } catch (e) { /* not a selector: use the positions */ }
    var rootNode = el.getRootNode && el.getRootNode();
    if (rootNode && rootNode.host) {
      var host = cssFor(rootNode.host), inner = fullWithin(el, null), whole = host + ' ' + inner;
      chains[whole] = (chains[host] || [host]).concat([inner]);
      return whole;
    }
    return fullWithin(el, doc.documentElement);
  }

  function isVisible(el) { var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && el.ownerDocument.defaultView.getComputedStyle(el).visibility !== 'hidden'; }

  /**
   * What a target finds on this page, read the way the test runner reads it: whole text, exactly, only elements that can be seen. A target that finds
   * more than the one element clicked ("Name" also being "Last name" once matched loosely, or two identical buttons) is the one that sends a later run to
   * the wrong place, so candidates() keeps only targets that find exactly this element. Returns null for a target it cannot read.
   */
  function find(doc, cand, anyState) {
    var m = /^(role|text|label|placeholder|testid|css)=([\s\S]*)$/.exec(cand); if (!m) return null;
    var kind = m[1], rest = m[2], pool;
    try {
      if (kind === 'css') pool = cssFind(doc, rest);
      else if (kind === 'testid') pool = [].filter.call(dq(doc, TESTID_ATTRS.map(function (a) { return '[' + a + ']'; }).join(',')), function (e) { return TESTID_ATTRS.some(function (a) { return e.getAttribute(a) === rest; }); });
      else if (kind === 'placeholder') pool = [].filter.call(dq(doc, '[placeholder]'), function (e) { return clean(e.getAttribute('placeholder')) === rest; });
      else if (kind === 'label') pool = [].filter.call(dq(doc, 'input,select,textarea'), function (e) { return labelOf(e, true) === rest; });
      else if (kind === 'role') {
        var r = /^([a-z]+)(?:\[name="((?:[^"\\]|\\.)*)"\])?$/.exec(rest); if (!r) return null;
        var nm = r[2] === undefined ? undefined : r[2].replace(/\\(.)/g, '$1');
        pool = [].filter.call(dq(doc, '*'), function (e) { return roleOf(e) === r[1] && (nm === undefined || nameOf(e) === nm); });
      } else pool = [].filter.call(dq(doc.body || doc, '*'), function (e) {
        if (clean(e.textContent) !== rest) return false;
        return ![].some.call(e.children, function (c) { return clean(c.textContent) === rest; });   // the innermost element that has this text
      });
    } catch (e) { return null; }
    return anyState ? pool : pool.filter(isVisible);
  }

  /** The element a person meant: the nearest button/link/field around what was clicked (an icon inside a button is not the target). */
  function meaningful(el) {
    var n = el;
    while (n && n.nodeType === 1) {
      var t = n.tagName.toLowerCase();
      if (['button', 'a', 'select', 'textarea', 'summary', 'label'].indexOf(t) >= 0 || (t === 'input') || n.hasAttribute('role') || TESTID_ATTRS.some(function (a) { return n.hasAttribute(a); })) return n;
      n = n.parentElement;
    }
    return el;
  }

  /** Ways to find an element, best first. `opts.state`: the element's state is what is read (a checkbox), so it may be one a custom control hides. */
  function byCssCount(list) { return list.filter(function (c) { return /^css=/.test(c); }).length; }
  function candidates(el, opts) {
    var state = !!(opts && opts.state);
    // literal: the very element given, not the button or label around it (the control a person clicked to set a hidden box)
    el = state || (opts && opts.literal) ? el : meaningful(el);
    var doc = el.ownerDocument, out = [], push = function (c) { if (c && out.indexOf(c) < 0) out.push(c); };
    var count = function (sel) { try { return doc.querySelectorAll(sel).length; } catch (e) { return 99; } };
    for (var i = 0; i < TESTID_ATTRS.length; i++) { var v = el.getAttribute(TESTID_ATTRS[i]); if (v) { push('testid=' + v); break; } }
    // opts.noName / opts.noText: for a value that is not there yet (a figure that loads, a table that fills), what the element is called must not be what it shows
    var role = roleOf(el), name = nameOf(el);
    if (role && name && name.length <= 60 && !(opts && opts.noName)) push('role=' + role + '[name=' + q(name) + ']');
    var label = labelOf(el, true); if (label && /^(input|select|textarea)$/i.test(el.tagName)) push('label=' + label);
    var ph = clean(el.getAttribute('placeholder')); if (ph) push('placeholder=' + ph);
    var t = el.tagName.toLowerCase();
    if (!(opts && opts.noText) && /^(button|a|summary|label|h[1-6]|li|span|p|div)$/.test(t)) { var tx = clean(el.textContent); if (tx && tx.length <= 40 && (t === 'label' || !el.querySelector('input,select,textarea'))) push('text=' + tx); }
    push('css=' + cssFor(el));
    // targets that find only this element come first; a role/label/text that several elements share keeps its meaning and says which of them, by position
    // (the runner counts visible matches in page order), before falling back to a structural css path
    var only = [], byPosition = [];
    out.forEach(function (c) {
      var f = find(doc, c, state);
      if (f === null) return;   // a target that cannot be read (not a valid selector) is never saved: it could only ever fail
      if (f.length === 1 && f[0] === el) { only.push(c); return; }
      var i = f.indexOf(el);
      if (i >= 0 && f.length > 1 && /^(role|label|text|placeholder|testid|css)=/.test(c)) byPosition.push(c + ' >> nth=' + i);
    });
    var css = only.filter(function (c) { return /^css=/.test(c); }), semantic = only.filter(function (c) { return !/^css=/.test(c); });
    // a long structural path adds fragility, not resilience, when a name, label or test id already finds the element: it is kept only when it is short
    if (semantic.length + byPosition.length - byCssCount(byPosition)) css = css.filter(function (c) { return c.length <= 72; });
    var byRole = byPosition.filter(function (c) { return !/^css=/.test(c); }), byCss = byPosition.filter(function (c) { return /^css=/.test(c); });
    var best = semantic.concat(byRole, byCss, css);
    return (best.length ? best : out.slice(-1)).slice(0, 5);
  }

  function describe(el) { el = meaningful(el); var n = nameOf(el) || clean(el.getAttribute('placeholder')) || el.getAttribute('name') || el.tagName.toLowerCase(); return n.slice(0, 40); }

  /** Typed text is stored as typed, except passwords and anything that looks like a secret: those become a placeholder to fill in as a team secret. */
  function valueFor(el) {
    var type = (el.getAttribute('type') || '').toLowerCase();
    var hint = (el.getAttribute('name') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('autocomplete') || '');
    if (type === 'password' || /current-password|new-password|one-time-code|\b(otp|token|secret|api[-_ ]?key|cvv|cvc)\b/i.test(hint)) {
      var nm = (el.getAttribute('name') || el.getAttribute('id') || 'PASSWORD').replace(/[^A-Za-z0-9_]/g, '_').toUpperCase().slice(0, 40) || 'PASSWORD';
      return '{{secret.' + (type === 'password' && !/pass/i.test(nm) ? 'PASSWORD' : nm) + '}}';
    }
    return el.value;
  }

  var core = { find: find, isVisible: isVisible, candidates: candidates, describe: describe, valueFor: valueFor, meaningful: meaningful, roleOf: roleOf };
  root.__vantageprobeCore = core;
  if (typeof module !== 'undefined' && module.exports) module.exports = core;
})(typeof self !== 'undefined' ? self : this);
