import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Two menu entries with the same icon cannot be told apart at a glance.
describe('the menu', () => {
  it('gives every entry of the full menu its own icon', () => {
    const src = readFileSync(path.resolve(__dirname, '..', '..', 'src', 'views.ts'), 'utf8');
    // the full menu is the later of the two lists in navGroups; the first is the reduced one for people limited to some groups
    const full = src.slice(
      src.lastIndexOf("['/', 'Overview', 'overview']"),
      src.indexOf('export function layout'),
    );
    const icons = new Map<string, string[]>();
    for (const m of full.matchAll(/\['(\/[^']*|section:[a-z]+)', '([^']+)', '([a-z]+)'/g))
      icons.set(m[3], [...(icons.get(m[3]) ?? []), m[2]]);
    const shared = [...icons].filter(([, labels]) => labels.length > 1);
    assert.deepEqual(shared, [], 'these entries share an icon');
    assert.ok(icons.size > 12, 'the full menu was found');
  });
});
