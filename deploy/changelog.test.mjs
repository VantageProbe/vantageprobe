import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, needs, problemsWith, PRODUCT } from './changelog.mjs';

const frag = (file, text) => ({ file, kind: file.split('.').at(-2), text });
const CHANGELOG = `# Changelog

Intro.

## [Unreleased]

### Changed
- Existing change.

### Fixed
- Existing fix.

## [0.9.0] - 2026-01-01

### Added
- Old thing.
`;

test('an entry joins the list under its heading', () => {
  const out = fold(CHANGELOG, [frag('b.fixed.md', 'A new fix.')], '1.0.0', '2026-12-01');
  assert.match(out, /### Fixed\n- Existing fix\.\n- A new fix\.\n/);
});

test('a heading that is not there is created, in the order of Keep a Changelog', () => {
  const out = fold(
    CHANGELOG,
    [frag('a.added.md', 'Something new.'), frag('s.security.md', 'A hole closed.')],
    '1.0.0',
    '2026-12-01',
  );
  const headings = [...out.matchAll(/^### (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings.slice(0, 4), ['Added', 'Changed', 'Fixed', 'Security']);
});

test('what was unreleased becomes the version, under a new empty Unreleased, and older versions stay as they were', () => {
  const out = fold(CHANGELOG, [frag('a.added.md', 'Something new.')], '1.0.0', '2026-12-01');
  const lines = out.split('\n');
  assert.equal(lines.indexOf('## [Unreleased]') < lines.indexOf('## [1.0.0] - 2026-12-01'), true);
  assert.ok(out.includes('## [1.0.0] - 2026-12-01\n\n### Added\n- Something new.'));
  assert.equal(
    out.slice(out.indexOf('## [Unreleased]'), out.indexOf('## [1.0.0]')).trim(),
    '## [Unreleased]',
  );
  assert.ok(out.endsWith('## [0.9.0] - 2026-01-01\n\n### Added\n- Old thing.\n'));
});

test('a paragraph written over several lines is one entry', () => {
  const out = fold(
    CHANGELOG,
    [frag('a.added.md', 'First line\n  and the second.\n')],
    '1.0.0',
    '2026-12-01',
  );
  assert.ok(out.includes('- First line and the second.\n'));
});

test('a release with no fragments still dates what was unreleased', () => {
  const out = fold(CHANGELOG, [], '1.0.0', '2026-12-01');
  assert.ok(out.includes('## [1.0.0] - 2026-12-01\n\n### Changed\n- Existing change.'));
});

test('a heading that appears more than once in Unreleased keeps every entry', () => {
  const repeated = CHANGELOG.replace(
    '## [0.9.0]',
    '### Fixed\n- Second fix.\n\n### Changed\n- Second change.\n\n## [0.9.0]',
  );
  const out = fold(repeated, [frag('a.fixed.md', 'Third fix.')], '1.0.0', '2026-12-01');
  for (const entry of [
    'Existing change.',
    'Second change.',
    'Existing fix.',
    'Second fix.',
    'Third fix.',
  ])
    assert.ok(out.includes(`- ${entry}`), entry);
  assert.equal(
    [...out.matchAll(/^### Fixed$/gm)].length,
    1,
    'the repeated heading became one list',
  );
});

test('folding never loses a line of the changelog: every entry before is there after', () => {
  const entries = (text) =>
    text
      .split('\n')
      .filter((l) => l.startsWith('- '))
      .sort();
  const out = fold(CHANGELOG, [frag('a.added.md', 'New.')], '1.0.0', '2026-12-01');
  assert.deepEqual(entries(out), [...entries(CHANGELOG), '- New.'].sort());
});

test('a changelog with no Unreleased section is refused', () => {
  assert.throws(() => fold('# Changelog\n', [], '1.0.0', '2026-12-01'), /Unreleased/);
});

test('says what is wrong with a fragment', () => {
  assert.deepEqual(problemsWith('check-grpc.added.md', 'A gRPC check.'), []);
  assert.match(problemsWith('Check.added.md', 'x')[0], /name must be/);
  assert.match(problemsWith('x.invented.md', 'x')[0], /name must be/);
  assert.match(problemsWith('x.added.md', '   \n')[0], /empty/);
  assert.match(problemsWith('x.added.md', '- a list item')[0], /list marker/);
  assert.match(problemsWith('x.added.md', '### Heading\ntext')[0], /headings/);
  assert.match(problemsWith('x.added.md', 'a'.repeat(1300))[0], /characters/);
  assert.match(problemsWith('x.added.md', 'one\n\ntwo')[0], /no blank lines/);
});

test('a change to the product needs an entry', () => {
  const base = { added: [], fragments: [] };
  assert.equal(needs({ ...base, changed: ['controlplane/src/checkform.ts'] }).length, 1);
  assert.equal(needs({ ...base, changed: ['agent/grpc.go'] }).length, 1);
  assert.equal(needs({ ...base, changed: ['controlplane/migrations/058_x.sql'] }).length, 1);
  assert.equal(
    needs({ ...base, changed: ['deploy/helm/vantageprobe/templates/ingress.yaml'] }).length,
    1,
  );
  assert.equal(
    needs({
      ...base,
      changed: ['controlplane/src/a.ts'],
      added: ['changelog.d/a.fixed.md'],
      fragments: [frag('a.fixed.md', 'x')],
    }).length,
    0,
  );
  assert.equal(
    needs({ ...base, changed: ['controlplane/src/a.ts'], changelogEdited: true }).length,
    0,
  );
});

test('tests, documentation and the repository tooling do not need one', () => {
  const base = { added: [], fragments: [] };
  for (const path of [
    'controlplane/test/a.test.ts',
    'agent/grpc_test.go',
    'docs/agents.md',
    'README.md',
    '.github/workflows/ci.yml',
    'deploy/check-licenses.mjs',
    'deploy/helm/test_chart.py',
    'terraform-provider/internal/provider/check_test.go',
  ])
    assert.deepEqual(needs({ ...base, changed: [path] }), [], path);
});

test('a malformed fragment is reported even when nothing else changed', () => {
  assert.equal(needs({ changed: [], added: [], fragments: [frag('Bad.added.md', 'x')] }).length, 1);
});

test('the paths that count as the product are only those', () => {
  assert.equal(
    PRODUCT.some((re) => re.test('changelog.d/a.fixed.md')),
    false,
  );
});
