import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Values reach SQL as parameters ($1, $2 ...). A query written as a template with `${...}` in it builds SQL from text, which is only safe
 * when what is put in is a constant, a typed choice or a number that was clamped. The ones that exist were read one by one; this keeps the
 * number from growing without somebody reading the new one: add the query with parameters, or if the piece really is a fixed fragment,
 * raise the file's count in sql-interpolation-baseline.json in the same change and say why in the review.
 */
const SRC = path.join(__dirname, '..', '..', 'src');
const BASELINE = path.join(__dirname, '..', '..', 'test', 'sql-interpolation-baseline.json');

/** A query written as a template. What it returns can be typed in between, with types inside types: query<Omit<Row, 'id'>>(`…`). */
const QUERY = /\.query(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?\(\s*`([^`]*)`/g;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}

describe('queries built from text', () => {
  it('has no more interpolated pieces than the ones that were reviewed', () => {
    const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as Record<string, number>;
    const now: Record<string, number> = {};
    for (const f of files(SRC)) {
      const text = fs.readFileSync(f, 'utf8');
      let n = 0;
      for (const m of text.matchAll(QUERY)) n += (m[1].match(/\$\{/g) ?? []).length;
      if (n) now[path.relative(path.join(SRC, '..'), f).split(path.sep).join('/')] = n;
    }
    const grew = Object.entries(now).filter(([f, n]) => n > (baseline[f] ?? 0));
    assert.deepEqual(
      grew.map(([f, n]) => `${f}: ${n} interpolated pieces, ${baseline[f] ?? 0} reviewed`),
      [],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: it names what to look for
      'a query was written with ${...} in it: pass the value as a parameter, or review it and raise the count in test/sql-interpolation-baseline.json',
    );
  });
});
