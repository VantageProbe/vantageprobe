import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FIELDS, lint, render, SAMPLE, TemplateError, type Mode } from '../src/templating';
import { compare, MATCH_MS, pick, safeMatch } from '../src/workflows';

/**
 * Fuzzing the template language behind alert messages, webhook bodies, email and SMS. Templates are written by team members
 * and field values come from the outside world (an error message, a page title, a hostname), so: whatever the template,
 * render either works or says what is wrong with a TemplateError; it is quick on hostile input; and whatever the values,
 * they cannot break out of the place they are put (a JSON string, an HTML element, a form field).
 *
 * The generator is seeded: a failure prints its seed, and FUZZ_SEED=<n> replays it. FUZZ_RUNS raises the count locally.
 */

// String.prototype.toWellFormed (ES2024; Node 20+): lone surrogates become U+FFFD.
const wellFormed = (s: string): string =>
  (s as unknown as { toWellFormed(): string }).toWellFormed();

const RUNS = Number(process.env.FUZZ_RUNS) || 3000;
const SEED = Number(process.env.FUZZ_SEED) || 0x5eed;

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(a: readonly T[]): T => a[int(a.length)];
  return { next, int, pick };
}
type R = ReturnType<typeof rng>;

const NAMES = [...FIELDS.map((f) => f.name).slice(0, 8), 'nope', 'x'];
// Names that are not fields but are keys of every object: they must not reach Object.prototype.
const PROTO = ['constructor', 'tostring', 'valueof', 'hasownproperty', '__proto__', 'prototype'];
const FILTERS = [
  'raw',
  'json',
  'upper',
  'lower',
  'trim',
  'truncate:3',
  'truncate:0',
  'truncate:9999',
  'default:none',
  'urlencode',
  'html',
  'truncate',
  'truncate:x',
  'bogus',
  '',
];
const NASTY = [
  '"',
  '\\',
  '\n',
  '\r\n',
  ' ',
  '<script>alert(1)</script>',
  "'><img src=x onerror=1>",
  '&amp;',
  '}}',
  '{{',
  '{{check}}',
  '{{secret.KEY}}',
  '%',
  '&a=b',
  '😀',
  '\u0000',
  '\ud83d', // a lone surrogate from the outside
  'ä',
  ' ',
  '',
  'false',
  '0',
];

function value(r: R): string {
  let s = '';
  for (let i = r.int(6); i > 0; i--) s += r.next() < 0.6 ? r.pick(NASTY) : String(r.int(1e6));
  return s;
}

function fields(r: R): Record<string, string> {
  const f: Record<string, string> = {};
  for (const n of NAMES) if (r.next() < 0.7) f[n] = value(r);
  return f;
}

/** A template from the grammar, with some of it broken on purpose. */
function template(r: R, depth = 0): string {
  let out = '';
  for (let i = r.int(6); i > 0; i--) {
    const k = r.int(14);
    const name = r.next() < 0.1 ? r.pick(PROTO) : r.pick(NAMES);
    if (k < 3) out += r.pick(['text ', '{', '}', '{"a":', ' }} ', '{{', '\n', '{{ }}', '{{{x}}}']);
    else if (k < 7) {
      const fs = Array.from({ length: r.int(3) }, () => r.pick(FILTERS));
      out += `{{${r.next() < 0.3 ? ' ' : ''}${name}${fs.map((f) => `|${f}`).join('')}}}`;
    } else if (k < 10 && depth < 4) {
      const neg = r.next() < 0.3;
      const cond =
        r.next() < 0.5 ? name : `${name} ${r.pick(['==', '!='])} "${r.pick(['firing', 'ok', ''])}"`;
      const els = r.next() < 0.4 ? `{{else}}${template(r, depth + 1)}` : '';
      const close =
        r.next() < 0.95
          ? neg
            ? '{{/unless}}'
            : '{{/if}}'
          : r.pick(['', '{{/if}}', '{{/unless}}']);
      out += `{{#${neg ? 'unless' : 'if'} ${cond}}}${template(r, depth + 1)}${els}${close}`;
    } else if (k < 11) out += `{{secret.${r.pick(['KEY', 'key', 'Other', '1bad'])}}}`;
    else if (k < 12) out += r.pick(['{{else}}', '{{/if}}', '{{#if}}', '{{#each x}}', '{{#if X}}']);
    else out += r.pick(NASTY);
  }
  return out;
}

const MODES: Mode[] = ['text', 'json', 'form', 'url', 'html', 'regex'];

function attempt(
  src: string,
  f: Record<string, string>,
  mode: Mode,
  secrets?: Map<string, string>,
) {
  try {
    return render(src, f, { mode, secrets });
  } catch (e) {
    if (e instanceof TemplateError) return null;
    throw new Error(`render threw ${(e as Error).name}: ${(e as Error).message}`);
  }
}

describe('template language under fuzzing', () => {
  it(`renders or explains, never crashes (${RUNS} random templates × every mode)`, () => {
    const r = rng(SEED);
    for (let i = 0; i < RUNS; i++) {
      const src = template(r);
      const f = fields(r);
      const secrets = new Map([
        ['KEY', value(r)],
        ['OTHER', '{{check}}'],
      ]);
      for (const mode of MODES) {
        let out: string | null;
        try {
          out = attempt(src, f, mode, r.next() < 0.5 ? secrets : undefined);
        } catch (e) {
          assert.fail(
            `seed ${SEED} run ${i} mode ${mode}: ${(e as Error).message}\n${JSON.stringify(src)}`,
          );
        }
        if (out === null) continue;
        assert.equal(typeof out, 'string');
        // Whatever reached the output came from the template or the fields, never from Object.prototype.
        assert.ok(
          !/\[native code\]|\[object Object\]/.test(out),
          `${JSON.stringify(src)} → ${out}`,
        );
      }
      // lint and render agree: a template lint accepts renders the sample without an error.
      if (lint(src) === null)
        for (const mode of MODES) assert.notEqual(attempt(src, SAMPLE.firing, mode), null, src);
    }
  });

  it('keys every object has are not fields', () => {
    for (const name of PROTO.filter((n) => /^[a-z][a-z0-9_]*$/.test(n))) {
      assert.equal(render(`[{{${name}}}]`, {}), `[{{${name}}}]`, name);
      assert.equal(render(`{{#if ${name}}}yes{{else}}no{{/if}}`, {}), 'no', name);
      assert.equal(render(`{{#unless ${name}}}none{{/unless}}`, {}), 'none', name);
    }
  });

  it('a value cannot break out of a JSON string, an HTML element or a form field', () => {
    const r = rng(SEED + 1);
    for (let i = 0; i < RUNS; i++) {
      const v = value(r);
      const f = { check: v, error: value(r) };
      const json = JSON.parse(
        render('{"check":"{{check}}","e":{{error|json}}}', f, { mode: 'json' }),
      );
      assert.equal(json.check, wellFormed(v));
      assert.equal(json.e, wellFormed(f.error));
      const html = render('<p title="{{check}}">{{error}}</p>', f, { mode: 'html' });
      assert.ok(!/<(?!p |\/p>)/.test(html), html);
      assert.equal((html.match(/"/g) ?? []).length, 2, html);
      const form = render('a={{check}}&b=1', f, { mode: 'form' });
      const parsed = new URLSearchParams(form);
      assert.deepEqual([...parsed.keys()], ['a', 'b'], form);
      assert.equal(parsed.get('a'), wellFormed(v));
    }
  });

  it('a secret is filled in once, escaped for its place, and never expands the template again', () => {
    const secrets = new Map([['KEY', '"}{{check}}<b>']]);
    assert.equal(
      render('{"k":"{{secret.KEY}}"}', { check: 'C' }, { mode: 'json', secrets }),
      '{"k":"\\"}{{check}}<b>"}',
    );
    assert.equal(
      render('<i>{{secret.key}}</i>', { check: 'C' }, { mode: 'html', secrets }),
      '<i>&quot;}{{check}}&lt;b&gt;</i>',
    );
  });

  it('output is always well-formed text, even when truncating through an emoji', () => {
    const r = rng(SEED + 2);
    for (let i = 0; i < RUNS; i++) {
      const v = value(r) + '😀'.repeat(r.int(4));
      for (const n of [1, 2, 3, 4, 5, 8]) {
        const out = render(`{{check|truncate:${n}}}`, { check: v });
        assert.ok(wellFormed(out) === out, JSON.stringify(out));
        assert.ok([...out].length <= Math.max(n, 1), `${n}: ${JSON.stringify(out)}`);
      }
    }
  });

  it('is quick on hostile input, and refuses nesting deeper than anyone writes', () => {
    const hostile = [
      '{{'.repeat(20000),
      `{{${' '.repeat(50000)}`,
      `{{${' '.repeat(50000)}x`,
      `{{x${'|'.repeat(20000)}`,
      `{{#if x}}${' '.repeat(50000)}`,
      `${'{{#if x}}'.repeat(5000)}x${'{{/if}}'.repeat(5000)}`,
      `${'{{#if x}}\n'.repeat(5000)}`,
      '{{x|truncate:9999999999}}',
      `{{x|default:${'a'.repeat(100000)}}}`,
    ];
    for (const src of hostile) {
      const t0 = performance.now();
      const out = attempt(src, { x: 'v' }, 'json');
      const ms = performance.now() - t0;
      assert.ok(ms < 500, `${ms.toFixed(0)} ms for ${JSON.stringify(src.slice(0, 40))}…`);
      void out;
    }
    assert.throws(
      () => render(`${'{{#if x}}'.repeat(200)}x${'{{/if}}'.repeat(200)}`, { x: '1' }),
      TemplateError,
    );
    assert.equal(
      render(`${'{{#if x}}'.repeat(20)}x${'{{/if}}'.repeat(20)}`, { x: '1' }),
      'x',
      'ordinary nesting still works',
    );
  });

  it('a workflow condition never crashes, whatever is compared', () => {
    const r = rng(SEED + 3);
    const ops = ['eq', 'ne', 'contains', 'matches', 'empty', 'notempty', 'gt', 'lt', 'bogus'];
    for (let i = 0; i < RUNS; i++) {
      const op = r.pick(ops);
      const out = compare(
        op,
        value(r),
        r.next() < 0.5 ? value(r) : r.pick(['(', '[a-', '*', '\\', '(?<x>a)', 'a{2,1}']),
      );
      assert.equal(typeof out, 'boolean');
    }
  });

  it('a value filled into a pattern is matched as written, so an alert field cannot rewrite the pattern', () => {
    const r = rng(SEED + 4);
    for (let i = 0; i < RUNS; i++) {
      const v = value(r) + r.pick(['.*', '(a+)+$', '|', '[', '\\', '^', '$', '{2}', '/']);
      const pattern = render('^{{x}}$', { x: v }, { mode: 'regex' });
      assert.equal(safeMatch(pattern, wellFormed(v)), true, `${JSON.stringify(v)} → ${pattern}`);
      assert.equal(safeMatch(pattern, `${wellFormed(v)}!`), false, pattern);
    }
  });

  it('a pattern that backtracks without end is stopped instead of stopping the server', () => {
    for (const [p, s] of [
      ['^(a+)+$', `${'a'.repeat(40)}!`],
      ['(x+x+)+y', 'x'.repeat(40)],
      ['^(\\w+\\s?)*$', `${'word '.repeat(30)}!`],
    ]) {
      const t0 = performance.now();
      assert.equal(safeMatch(p, s), null, p);
      assert.ok(performance.now() - t0 < MATCH_MS * 10, p);
      assert.equal(compare('matches', s, p), false);
    }
  });

  it('a JSON path in a workflow reads only the data, never what every object inherits', () => {
    const data = JSON.parse('{"a":{"b":[1,{"c":"d"}]},"__proto__":{"polluted":"yes"}}');
    assert.equal(pick(data, '$.a.b[1].c'), 'd');
    for (const p of [
      'constructor',
      'a.constructor',
      'toString',
      'a.b.constructor',
      'a.__proto__',
      'a.hasOwnProperty',
    ])
      assert.equal(pick(data, p), undefined, p);
    assert.deepEqual(
      pick(data, '__proto__'),
      { polluted: 'yes' },
      'an own key named __proto__ is still data',
    );
    assert.equal(({} as Record<string, unknown>).polluted, undefined, 'and nothing was polluted');
  });
});
