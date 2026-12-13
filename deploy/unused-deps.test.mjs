import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importsIn, packageOf, unusedIn } from './unused-deps.mjs';

function project(files, manifest) {
  const dir = mkdtempSync(join(tmpdir(), 'deps-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const names = (list) => list.map((u) => u.name).sort();

test('names the package an import specifier means', () => {
  assert.equal(packageOf('fastify'), 'fastify');
  assert.equal(packageOf('fastify/lib/x'), 'fastify');
  assert.equal(packageOf('@fastify/static'), '@fastify/static');
  assert.equal(packageOf('@fastify/static/dist/a'), '@fastify/static');
  assert.equal(packageOf('node:fs/promises'), 'fs');
  assert.equal(packageOf('./local'), null);
  assert.equal(packageOf('../up'), null);
});

test('finds every way a source file can import a package', () => {
  const found = importsIn(`
    import a from 'one';
    import { b } from "two/sub";
    import 'three';
    export * from 'four';
    const c = require('five');
    const d = await import('@six/seven');
    /// <reference types="eight" />
    import local from './local';`);
  assert.deepEqual([...found].sort(), [
    '@six/seven',
    'eight',
    'five',
    'four',
    'one',
    'three',
    'two',
  ]);
});

test('reports a dependency that nothing imports', () => {
  const dir = project(
    { 'src/a.ts': "import x from 'used';" },
    { dependencies: { used: '1', forgotten: '1' }, devDependencies: { alsoForgotten: '1' } },
  );
  assert.deepEqual(names(unusedIn(dir)), ['alsoForgotten', 'forgotten']);
  assert.deepEqual(unusedIn(dir).find((u) => u.name === 'forgotten').kind, 'dependencies');
});

test('a development tool counts as used when a script or a configuration file names it', () => {
  const dir = project(
    { 'tool.config.json': '{"plugins": ["configured-plugin"]}' },
    {
      scripts: { lint: 'script-tool src' },
      devDependencies: { 'configured-plugin': '1', 'script-tool': '1', 'never-named-anywhere': '1' },
    },
  );
  assert.deepEqual(names(unusedIn(dir)), ['never-named-anywhere']);
});

test('a similar name is not a use: only the whole name counts', () => {
  const dir = project(
    {},
    { scripts: { lint: 'prettier-plugin-extra src' }, devDependencies: { prettier: '1' } },
  );
  assert.deepEqual(names(unusedIn(dir)), ['prettier']);
});

test('a production dependency is not excused by a script or a configuration file', () => {
  const dir = project(
    { 'notes.md': 'we use mention-only somewhere' },
    { scripts: { start: 'mention-only' }, dependencies: { 'mention-only': '1' } },
  );
  assert.deepEqual(names(unusedIn(dir)), ['mention-only']);
});

test('the types of a package that is used are used', () => {
  const dir = project(
    { 'src/a.ts': "import pg from 'pg'; import fs from 'node:fs';" },
    {
      dependencies: { pg: '1' },
      devDependencies: { '@types/pg': '1', '@types/node': '1', '@types/forgotten': '1' },
    },
  );
  assert.deepEqual(names(unusedIn(dir)), ['@types/forgotten']);
});

test('ignores node_modules and build output', () => {
  const dir = project(
    {
      'node_modules/x/index.js': "require('only-in-modules')",
      'dist/a.js': "require('only-in-dist')",
    },
    { dependencies: { 'only-in-modules': '1', 'only-in-dist': '1' } },
  );
  assert.deepEqual(names(unusedIn(dir)), ['only-in-dist', 'only-in-modules']);
});

test('an allowed package is not reported', () => {
  const dir = project({}, { dependencies: { loaded: '1' } });
  assert.deepEqual(unusedIn(dir, ['loaded']), []);
});
