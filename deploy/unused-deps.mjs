#!/usr/bin/env node
// Lists dependencies that nothing uses. A dependency is used when some source file imports it, or, for a development tool, when a script in
// package.json or a configuration file next to it names the package or one of its commands. Needs `npm ci` first and nothing else.
//
//   node deploy/unused-deps.mjs controlplane tests deploy/docs-site
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, extname } from 'node:path';

// Workflows run commands too: `npx tsc` in a job is a use of typescript even when no package script says so.
const WORKFLOWS = join(import.meta.dirname, '..', '.github', 'workflows');
const workflowText = () =>
  existsSync(WORKFLOWS)
    ? readdirSync(WORKFLOWS)
        .map((f) => readFileSync(join(WORKFLOWS, f), 'utf8'))
        .join('\n')
    : '';

const SOURCE = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.mts', '.cts']);
const SKIP = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', 'site']);

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) yield* walk(path);
    else yield path;
  }
}

/** The package an import specifier names: `a/b` is `a`, `@s/a/b` is `@s/a`, `node:fs/promises` is `fs`, and a relative path is nothing. */
export function packageOf(specifier) {
  if (specifier.startsWith('node:')) return specifier.slice(5).split('/')[0]; // a built-in, named without its prefix
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Every package the text of a source file imports, requires or references. */
export function importsIn(text) {
  const found = new Set();
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g, // import x from 'a', export * from 'a'
    /\bimport\s*['"]([^'"]+)['"]/g, // import 'a'
    /\bimport\s*\(\s*['"]([^'"]+)['"]/g, // import('a')
    /\brequire\s*\(\s*['"]([^'"]+)['"]/g, // require('a')
    /\/\/\/\s*<reference\s+types=["']([^"']+)["']/g,
  ];
  for (const re of patterns)
    for (const m of text.matchAll(re)) {
      const name = packageOf(m[1]);
      if (name) found.add(name);
    }
  return found;
}

/** The commands a package installs, so a script that runs `tsc` counts as using `typescript`. */
function commandsOf(dir, name) {
  const manifest = join(dir, 'node_modules', name, 'package.json');
  if (!existsSync(manifest)) return [];
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!bin) return [];
  return typeof bin === 'string' ? [name.split('/').pop()] : Object.keys(bin);
}

const mentions = (text, word) =>
  new RegExp(
    `(^|[^A-Za-z0-9_@/-])${word.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}($|[^A-Za-z0-9_-])`,
  ).test(text);

/** Finds the unused dependencies of one package. `allow` names packages that are used in a way this cannot see. */
export function unusedIn(dir, allow = []) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const used = new Set();
  for (const file of walk(dir))
    if (SOURCE.has(extname(file)))
      for (const name of importsIn(readFileSync(file, 'utf8'))) used.add(name);
  // what the scripts and the configuration files next to package.json say
  const text = [JSON.stringify(manifest.scripts ?? {})];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (
      statSync(path).isFile() &&
      name !== 'package.json' &&
      name !== 'package-lock.json' &&
      statSync(path).size < 200_000
    )
      text.push(readFileSync(path, 'utf8'));
  }
  const configured = [...text, workflowText()].join('\n');
  const unused = [];
  for (const [kind, deps] of [
    ['dependencies', manifest.dependencies ?? {}],
    ['devDependencies', manifest.devDependencies ?? {}],
    ['optionalDependencies', manifest.optionalDependencies ?? {}],
  ])
    for (const name of Object.keys(deps)) {
      if (allow.includes(name) || used.has(name)) continue;
      if (name.startsWith('@types/') && used.has(name.slice(7).replace('__', '/'))) continue; // the types of a package that is used
      // the types of the runtime itself: used by any code that imports a built-in module
      if (name === '@types/node' && [...used].some((u) => builtinModules.includes(u))) continue;
      if (
        kind !== 'dependencies' &&
        (mentions(configured, name) || commandsOf(dir, name).some((c) => mentions(configured, c)))
      )
        continue;
      unused.push({ kind, name });
    }
  return unused;
}

// A package that is used in a way nothing here can see, by directory: add it with the reason beside it.
const ALLOW = {};

if (import.meta.url === `file://${process.argv[1]}`) {
  const dirs = process.argv.slice(2);
  let failed = false;
  for (const dir of dirs) {
    const unused = unusedIn(dir, ALLOW[dir.split('/').pop()] ?? []);
    for (const u of unused) console.error(`${dir}: ${u.name} (${u.kind}) is not used`);
    if (unused.length) failed = true;
    else console.log(`${dir}: every dependency is used`);
  }
  process.exit(failed ? 1 : 0);
}
