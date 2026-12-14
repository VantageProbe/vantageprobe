#!/usr/bin/env node
// Changelog fragments. A change adds one small file to changelog.d/ instead of editing CHANGELOG.md, so two changes never conflict on the same
// lines, and a release folds the fragments into the changelog.
//
//   node deploy/changelog.mjs check [--base origin/main]   fragments are well formed, and a change to the product has one
//   node deploy/changelog.mjs release 1.2.3 [--date 2026-12-01]   folds the fragments into CHANGELOG.md and removes them
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The headings of Keep a Changelog, in the order they appear under a version.
export const KINDS = ['added', 'changed', 'deprecated', 'removed', 'fixed', 'security'];
const HEADING = Object.fromEntries(KINDS.map((k) => [k, k[0].toUpperCase() + k.slice(1)]));
const NAME = /^[a-z0-9][a-z0-9._-]*\.(added|changed|deprecated|removed|fixed|security)\.md$/;

/** Paths whose change is a change to the product, so it needs a changelog entry. Tests, documentation and the repository's own tooling do not. */
export const PRODUCT = [
  /^controlplane\/(src|migrations|public)\//,
  /^agent\/(?!.*_test\.go$).+\.go$/,
  /^cli\//,
  /^terraform-provider\/internal\/(?!.*_test\.go$)/,
  /^recorder\/(?!test\/)/,
  /^deploy\/helm\/vantageprobe\/(templates|values\.yaml|values\.schema\.json|Chart\.yaml)/,
  /^deploy\/endpoint\//,
];

/** What is wrong with a fragment, as a list of sentences; empty when it is fine. */
export function problemsWith(file, text) {
  const out = [];
  if (!NAME.test(file))
    out.push(
      `${file}: the name must be a short word-and-dash name, then one of ${KINDS.join(', ')}, then .md (for example check-grpc.added.md)`,
    );
  const body = text.trim();
  if (!body) out.push(`${file}: it is empty`);
  else {
    if (/^[-*]\s/.test(body))
      out.push(
        `${file}: write the entry as a paragraph, without the list marker; the changelog adds it`,
      );
    if (/^#/.test(body))
      out.push(`${file}: leave out headings; the file name says which one it goes under`);
    if (body.length > 1200)
      out.push(
        `${file}: it is ${body.length} characters; an entry says what changed and what to do about it, in a few sentences`,
      );
    if (body.split('\n').some((l) => l.length === 0) && body.includes('\n\n'))
      out.push(`${file}: one paragraph, no blank lines`);
  }
  return out;
}

/** Reads the fragments in a folder: name, kind and text. */
export function readFragments(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .sort()
    .map((file) => ({
      file,
      kind: file.split('.').at(-2),
      text: readFileSync(join(dir, file), 'utf8'),
    }));
}

/**
 * Folds fragments into the changelog text: each entry joins the list under its heading in [Unreleased] (creating the heading when it is not
 * there), then what was unreleased becomes the version, under a new empty [Unreleased].
 */
export function fold(changelog, fragments, version, date) {
  const lines = changelog.split('\n');
  const start = lines.findIndex((l) => /^## \[Unreleased\]/i.test(l));
  if (start < 0) throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  let end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end);
  // split the section into its headings
  const parts = new Map();
  let current = null;
  const intro = [];
  for (const l of section) {
    const h = /^### (.+?)\s*$/.exec(l);
    if (h) {
      current = h[1];
      if (!parts.has(current)) parts.set(current, []); // a heading repeated in one section is one list, not a replacement
    } else if (current) parts.get(current).push(l);
    else intro.push(l);
  }
  for (const f of fragments) {
    const heading = HEADING[f.kind];
    if (!parts.has(heading)) parts.set(heading, []);
    const body = parts.get(heading);
    while (body.length && body.at(-1).trim() === '') body.pop();
    body.push(`- ${f.text.trim().replace(/\s*\n\s*/g, ' ')}`);
  }
  const rank = (h) => {
    const i = KINDS.indexOf(h.toLowerCase());
    return i < 0 ? KINDS.length : i;
  };
  const ordered = [...parts.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
  const rendered = [];
  for (const [h, body] of ordered) {
    while (body.length && body.at(-1).trim() === '') body.pop();
    while (body.length && body[0].trim() === '') body.shift();
    if (!body.length) continue;
    rendered.push(`### ${h}`, ...body, '');
  }
  while (intro.length && intro.at(-1).trim() === '') intro.pop();
  const released = [
    `## [${version}] - ${date}`,
    ...(intro.length ? ['', ...intro.filter((l, i) => i > 0 || l.trim())] : []),
    '',
    ...rendered,
  ];
  return [...lines.slice(0, start), '## [Unreleased]', '', ...released, ...lines.slice(end)]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

const changedFiles = (base) =>
  execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
const addedFiles = (base) =>
  execFileSync('git', ['diff', '--name-only', '--diff-filter=A', `${base}...HEAD`], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);

/** What a change needs: its fragments are well formed, and when it changes the product it adds one. */
export function needs({ changed, added, fragments, changelogEdited = false }) {
  const problems = fragments.flatMap((f) => problemsWith(f.file, f.text));
  const touchesProduct = changed.some((p) => PRODUCT.some((re) => re.test(p)));
  const addsFragment = added.some((p) => /^changelog\.d\/(?!README\.md$).+\.md$/.test(p));
  if (touchesProduct && !addsFragment && !changelogEdited)
    problems.push(
      'this changes the product but adds no changelog entry: add a file to changelog.d/ (see changelog.d/README.md), or add the no-changelog label if nobody who uses VantageProbe would notice',
    );
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, ...rest] = process.argv.slice(2);
  const flag = (n) => {
    const i = rest.indexOf(`--${n}`);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const root = join(import.meta.dirname, '..');
  if (command === 'check') {
    const base = flag('base') ?? 'origin/main';
    const problems = needs({
      changed: changedFiles(base),
      added: addedFiles(base),
      fragments: readFragments(join(root, 'changelog.d')),
      changelogEdited: changedFiles(base).includes('CHANGELOG.md'),
    });
    for (const p of problems) console.error(p);
    if (problems.length) process.exit(1);
    console.log('changelog: fine');
  } else if (command === 'release') {
    const version = rest[0];
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? '')) {
      console.error('usage: changelog.mjs release 1.2.3 [--date YYYY-MM-DD]');
      process.exit(2);
    }
    const date = flag('date') ?? new Date().toISOString().slice(0, 10);
    const dir = join(root, 'changelog.d');
    const fragments = readFragments(dir);
    const bad = fragments.flatMap((f) => problemsWith(f.file, f.text));
    if (bad.length) {
      for (const p of bad) console.error(p);
      process.exit(1);
    }
    const path = join(root, 'CHANGELOG.md');
    writeFileSync(path, fold(readFileSync(path, 'utf8'), fragments, version, date));
    for (const f of fragments) unlinkSync(join(dir, f.file));
    console.log(`CHANGELOG.md: ${fragments.length} entries folded into ${version}`);
  } else {
    console.error(
      'usage: changelog.mjs check [--base origin/main] | release VERSION [--date YYYY-MM-DD]',
    );
    process.exit(2);
  }
}
