import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertHas, assertLacks, assertNoText, assertText, select, visibleText } from './dom';

// The helpers every page test leans on must themselves tell a page that has something from one that does not.
const PAGE = `<!doctype html><html><head><title>Checks</title><style>.x{color:red}</style><script>var hidden = 'secret text';</script></head>
<body><h1>Mesh</h1>
<table><tr><td class="mono">/cart</td><td class="n">25</td></tr></table>
<p>from <b>fra</b> → <b>sin</b></p>
<a href="/window?from=1&amp;to=2" class="on big" aria-current="page">Window</a>
<input type="checkbox" name="cfg_x" checked><input type="checkbox" name="cfg_y">
<template id="t"><p>inside a template</p></template>
<div hidden-test>Done</div></body></html>`;

describe('the page helpers', () => {
  it('read a page as a person does: no scripts, styles or templates, and cells kept apart', () => {
    const text = visibleText(PAGE);
    assert.match(text, /Mesh/);
    assert.doesNotMatch(text, /secret text|color:red|inside a template/);
    assert.match(text, /\/cart 25/, 'neighbouring cells do not run together');
    assert.match(text, /from fra → sin/, 'inline tags do not split a sentence');
  });

  it('find elements by selector, text and attribute, with entities decoded', () => {
    assertHas(PAGE, 'h1', 'Mesh');
    assertHas(PAGE, 'td.n', /^25$/);
    assertHas(PAGE, 'a.on.big[aria-current="page"]', 'Window');
    assertHas(PAGE, 'a[href^="/window?from="][href*="&to="]');
    assertHas(PAGE, 'input[name="cfg_x"][checked]');
    assert.equal(select(PAGE, 'td').length, 2);
  });

  it('fail when the element, its text or its attribute is missing', () => {
    assert.throws(() => assertHas(PAGE, 'h2'));
    assert.throws(() => assertHas(PAGE, 'h1', 'Matrix'));
    assert.throws(() => assertHas(PAGE, 'td.n', /^26$/));
    assert.throws(() => assertHas(PAGE, 'input[name="cfg_y"][checked]'));
    assert.throws(() => assertText(PAGE, 'secret text'), 'text inside a script is not shown');
    assert.throws(() => assertText(PAGE, 'inside a template'));
  });

  it('assert absence, and fail when the thing is there', () => {
    assertLacks(PAGE, 'h2');
    assertLacks(PAGE, 'h1', 'Matrix');
    assertNoText(PAGE, 'secret text');
    assert.throws(() => assertLacks(PAGE, 'h1'));
    assert.throws(() => assertNoText(PAGE, 'Mesh'));
  });

  it('do not care how the markup is written', () => {
    const tidy = '<h1>Mesh</h1><a class="on"   href="/x"   aria-current="page">Go</a>';
    const messy =
      '<h1 >\n  Mesh\n</h1>\n<a aria-current="page"\n href="/x"\n class="on">  Go  </a>';
    for (const html of [tidy, messy]) {
      assertHas(html, 'h1', 'Mesh');
      assertHas(html, 'a.on[href="/x"][aria-current="page"]', 'Go');
    }
  });
});
