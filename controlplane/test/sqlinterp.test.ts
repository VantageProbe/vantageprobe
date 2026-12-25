import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// SQL built from strings is where an injection would come from. Request values must go in as parameters ($1, $2); what is interpolated into
// the text must be code's own (a constant, a column from a fixed list, a clamped number, an id from the database). This test lists every
// interpolation in a query and fails on one nobody has reviewed: add it to sqlinterp.allow.txt only after reading where its value comes from.
const SRC = path.join(__dirname, '..', '..', 'src');
const ALLOW = path.join(__dirname, '..', '..', 'test', 'sqlinterp.allow.txt');

/** A query written as a template. What it returns can be typed in between, with types inside types: query<Omit<Row, 'id'>>(`…`). */
const QUERY = /\.query(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?\(\s*`([^`]*)`/g;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : [];
  });
}

export function interpolations(): string[] {
  const found = new Set<string>();
  for (const f of files(SRC)) {
    const s = fs.readFileSync(f, 'utf8');
    for (const m of s.matchAll(QUERY))
      for (const e of m[1].matchAll(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g))
        found.add(`src/${path.relative(SRC, f).split(path.sep).join('/')}::${e[1].trim()}`);
  }
  return [...found].sort();
}

describe('SQL built from strings', () => {
  it('interpolates only what has been reviewed', () => {
    const allowed = new Set(
      fs
        .readFileSync(ALLOW, 'utf8')
        .split('\n')
        .filter((l) => l && !l.startsWith('#')),
    );
    const fresh = interpolations().filter((k) => !allowed.has(k));
    assert.deepEqual(
      fresh,
      [],
      "a query now interpolates something new. Pass request values as $1, $2 parameters; if the value is code's own, add the line to test/sqlinterp.allow.txt",
    );
  });
});
