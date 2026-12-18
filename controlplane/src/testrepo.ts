// The tests repo: Playwright specs edited in the UI, versioned with git, served to agents.
// Drafts live in the working tree; Deploy commits them. Agents only ever receive committed code.
import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export class RepoError extends Error {}

const SAFE = /^[A-Za-z0-9_\-./]+$/;
const EDITABLE = /\.(ts|js|json|md)$/;
/** The files every test depends on: they are kept up to date by VantageProbe and are not deleted from the interface. */
export const RUNTIME_FILES = new Set([
  'vantageprobe-steps.ts',
  'monitor-fixture.ts',
  'quality.ts',
  'playwright.config.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
]);

/** What a test is made of: a no-code test is its spec and its steps file, which go together; anything else stands alone. */
export function filesOfTest(rel: string, existing: string[]): string[] {
  const steps = /^(.*)\.steps\.json$/.exec(rel);
  const spec = /^(.*)\.spec\.(ts|js)$/.exec(rel);
  const base = steps?.[1] ?? spec?.[1];
  if (base === undefined) return [rel];
  return [rel, `${base}.steps.json`, `${base}.spec.ts`, `${base}.spec.js`].filter(
    (f, i, all) => all.indexOf(f) === i && (f === rel || existing.includes(f)),
  );
}

const HIDDEN = new Set(['node_modules', '.git', 'test-results', 'playwright-report']);

export const STARTER = `import { test, expect } from './monitor-fixture';

// Each \`timed\` block becomes a step in VantageProbe: its duration is charted over time.
test('home page loads', async ({ page, monitor }) => {
  const { timed, shot } = monitor;
  await timed('0010 Open home page', async () => {
    await page.goto(process.env.MONITOR_BASE_URL ?? 'https://example.com');
    await expect(page).toHaveTitle(/./);
  });
  await shot('home');
});
`;

export interface LogEntry {
  commit: string;
  author: string;
  ago: string;
  /** ISO time, for the tooltip */
  at: string;
  message: string;
  files: { file: string; change: string }[];
}

export interface Change {
  file: string;
  status: 'new' | 'modified' | 'deleted';
  diff: string;
  /** A no-code test's steps before and after, to be read as steps rather than as JSON lines. */
  before: string;
  after: string;
}

/** The message a deploy gets when the person did not write one: what was changed, so history reads without opening it. */
export function describeChanges(dirty: Record<string, string>): string {
  const names = (want: string) =>
    Object.entries(dirty)
      .filter(([, st]) => st === want)
      .map(([f]) => f)
      .filter((f) => !RUNTIME_FILES.has(f.split('/').pop() ?? ''));
  const parts = [
    ['Add', names('new')],
    ['Update', names('modified')],
    ['Delete', names('deleted')],
  ]
    .filter(([, l]) => l.length)
    .map(
      ([verb, l]) =>
        `${verb} ${(l as string[]).slice(0, 3).join(', ')}${(l as string[]).length > 3 ? ` and ${(l as string[]).length - 3} more` : ''}`,
    );
  return parts.join('; ').slice(0, 200) || 'Update tests';
}

const committed = new Set<(dir: string) => void>();
/** Hears every commit made here (a deploy, a rollback): agents are told their tests changed. Returns the way to stop. */
export function onCommit(fn: (dir: string) => void): () => void {
  committed.add(fn);
  return () => committed.delete(fn);
}

export class TestRepo {
  constructor(public dir: string) {}

  private headMemo: { at: number; commit: string } | null = null;

  /** The deployed commit, remembered for a few seconds (every lease asks) and forgotten the moment this process commits. */
  async deployedHead(): Promise<string> {
    if (!this.headMemo || Date.now() - this.headMemo.at > 5000)
      this.headMemo = { at: Date.now(), commit: await this.head() };
    return this.headMemo.commit;
  }

  private git(args: string[], user?: string, raw = false): Promise<string> {
    if (args[0] === 'commit') this.headMemo = null;
    const who = (user || 'vantageprobe').replace(/[^\w.-]/g, '_');
    return new Promise((resolve, reject) => {
      execFile(
        'git',
        args,
        {
          cwd: this.dir,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            GIT_AUTHOR_NAME: who,
            GIT_AUTHOR_EMAIL: `${who}@vantageprobe.local`,
            GIT_COMMITTER_NAME: who,
            GIT_COMMITTER_EMAIL: `${who}@vantageprobe.local`,
          },
          maxBuffer: 64 * 1024 * 1024,
          encoding: 'buffer',
        },
        (err, stdout, stderr) => {
          if (err)
            return reject(
              new RepoError(
                `git ${args[0]}: ${String(stderr).trim().split('\n')[0] || err.message}`,
              ),
            );
          if (args[0] === 'commit') for (const fn of [...committed]) fn(this.dir);
          resolve(raw ? String(stdout) : String(stdout).trim());
        },
      );
    });
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    try {
      await fsp.stat(path.join(this.dir, '.git'));
      return;
    } catch {
      /* fresh */
    }
    await this.git(['init', '-q', '-b', 'main']);
    await this.git(['config', 'core.autocrlf', 'false']);
    await fsp.writeFile(
      path.join(this.dir, '.gitignore'),
      'node_modules\ntest-results\nplaywright-report\n',
    );
    await this.seed(process.env.TESTS_SEED_DIR);
    await this.git(['add', '-A']);
    await this.git(['commit', '-q', '--allow-empty', '-m', 'Create tests repo']);
  }

  /** First start only: copy the bundled example tests (support files, fixture, sample spec) into the new repo. */
  private async seed(from?: string): Promise<void> {
    if (!from) return;
    try {
      await fsp.stat(from);
    } catch {
      return;
    }
    await fsp.cp(from, this.dir, {
      recursive: true,
      // quality.test.ts checks VantageProbe's own calculations; it is no use in a team's tests.
      filter: (src) =>
        !/(^|\/)(node_modules|test-results|playwright-report|\.git)(\/|$)|(^|\/)quality\.test\.ts$/.test(
          src,
        ),
    });
  }

  resolve(rel: string): string {
    if (
      !rel ||
      !SAFE.test(rel) ||
      rel.includes('..') ||
      rel.startsWith('/') ||
      rel.split('/').some((p) => p.startsWith('.')) ||
      !EDITABLE.test(rel)
    ) {
      throw new RepoError(
        'File name must be a relative .ts, .js, .json or .md path with letters, digits, - _ . /',
      );
    }
    return path.join(this.dir, rel);
  }

  async files(): Promise<{ path: string; spec: boolean }[]> {
    const out: { path: string; spec: boolean }[] = [];
    const walk = async (rel: string, depth: number) => {
      if (depth > 4) return;
      let entries: Dirent[];
      try {
        entries = await fsp.readdir(path.join(this.dir, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (HIDDEN.has(e.name) || e.name.startsWith('.')) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(r, depth + 1);
        else if (EDITABLE.test(e.name))
          out.push({ path: r, spec: /\.spec\.(ts|js)$/.test(e.name) });
      }
    };
    await walk('', 0);
    return out.sort((a, b) => Number(b.spec) - Number(a.spec) || a.path.localeCompare(b.path));
  }

  async read(rel: string): Promise<string> {
    return fsp.readFile(this.resolve(rel), 'utf8');
  }

  /** A file as the last deploy has it (what agents run), or null when that version has no such file. */
  async readDeployed(rel: string): Promise<string | null> {
    this.resolve(rel); // refuses a path that leaves the folder
    return this.git(['show', `HEAD:${rel}`], undefined, true).then(
      (t) => t,
      () => null,
    );
  }

  async write(rel: string, content: string): Promise<void> {
    const p = this.resolve(rel);
    if (content.length > 512 * 1024) throw new RepoError('File is larger than 512 KB.');
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, content.replace(/\r\n/g, '\n'));
  }

  async remove(rel: string): Promise<void> {
    await fsp.rm(this.resolve(rel), { force: true });
  }

  /** Files with uncommitted changes: path -> 'modified' | 'new' | 'deleted'. */
  async dirty(): Promise<Record<string, string>> {
    // not trimmed: a leading space is part of the first line (" D file"), and trimming it cut a character off that file's name
    const out = await this.git(['status', '--porcelain', '-uall'], undefined, true);
    const m: Record<string, string> = {};
    for (const line of out.split('\n').filter(Boolean)) {
      const code = line.slice(0, 2);
      m[line.slice(3)] =
        code.includes('?') || code.includes('A')
          ? 'new'
          : code.includes('D')
            ? 'deleted'
            : 'modified';
    }
    return m;
  }

  async head(): Promise<string> {
    return this.git(['rev-parse', '--short', 'HEAD']);
  }

  /** Deploys, newest first. Given a test's files, only the deploys that touched them, each with the files of the test it changed. */
  async log(n = 15, files?: string[]): Promise<LogEntry[]> {
    const out = await this.git(
      [
        'log',
        `-${n}`,
        '--name-status',
        '--pretty=format:%x01%h%x09%an%x09%ar%x09%aI%x09%s',
        ...(files?.length ? ['--', ...files] : []),
      ],
      undefined,
      true,
    );
    return out
      .split('\x01')
      .filter((c) => c.trim())
      .map((chunk) => {
        const [head, ...rest] = chunk.split('\n');
        const [commit, author, ago, at, ...m] = head.split('\t');
        const touched = rest
          .filter(Boolean)
          .map((l) => {
            const [code, ...f] = l.split('\t');
            return { file: f[f.length - 1], change: code[0] };
          })
          .filter((t) => t.file);
        return { commit, author, ago, at, message: m.join('\t'), files: touched };
      });
  }

  /** Every draft not yet deployed, with what changed in each. New files are shown too, which a plain diff leaves out. */
  async changes(): Promise<Change[]> {
    await this.git(['add', '-A', '-N']);
    const dirty = await this.dirty();
    const out: Change[] = [];
    for (const [file, status] of Object.entries(dirty).sort(([x], [y]) => x.localeCompare(y))) {
      let diff = '';
      let before = '';
      let after = '';
      try {
        diff = await this.git(['diff', 'HEAD', '--no-color', '--', file]);
      } catch {
        /* a file git cannot diff */
      }
      if (/\.steps\.json$/.test(file)) {
        before = await this.git(['show', `HEAD:${file}`]).catch(() => '');
        after = await fsp.readFile(path.join(this.dir, file), 'utf8').catch(() => '');
      }
      out.push({ file, status: status as Change['status'], diff, before, after });
    }
    return out;
  }

  async diff(rel?: string): Promise<string> {
    return this.git([
      'diff',
      'HEAD',
      '--no-color',
      ...(rel ? ['--', this.resolve(rel).slice(this.dir.length + 1)] : []),
    ]);
  }

  /** Commit all drafts and push when a remote is configured. */
  async deploy(
    message: string,
    user: string,
    remote?: string,
  ): Promise<{ commit: string; pushed: boolean; changed: boolean }> {
    const waiting = await this.dirty();
    await this.git(['add', '-A']);
    const dirty = await this.git(['status', '--porcelain']);
    if (!dirty) return { commit: await this.head(), pushed: false, changed: false };
    await this.git(
      ['commit', '-q', '-m', message.trim().slice(0, 200) || describeChanges(waiting)],
      user,
    );
    let pushed = false;
    if (remote) {
      await this.git(['push', remote, 'HEAD:main']);
      pushed = true;
    }
    return { commit: await this.head(), pushed, changed: true };
  }

  /** Commit these files only, leaving every other draft a draft (VantageProbe's own runtime files, brought up to date). */
  async commitOnly(
    files: string[],
    message: string,
    remote?: string,
  ): Promise<{ commit: string; pushed: boolean }> {
    const rels = files.map((f) => this.resolve(f).slice(this.dir.length + 1));
    await this.git(['add', '--', ...rels]);
    await this.git(['commit', '-q', '-m', message, '--', ...rels]);
    let pushed = false;
    if (remote) {
      await this.git(['push', remote, 'HEAD:main']);
      pushed = true;
    }
    return { commit: await this.head(), pushed };
  }

  async discard(): Promise<void> {
    await this.git(['reset', '-q', '--hard', 'HEAD']);
    await this.git(['clean', '-fdq']);
  }

  /** Put the files from an older commit back as a new commit, so history is never rewritten. */
  async rollback(commit: string, user: string): Promise<string> {
    if (!/^[0-9a-f]{4,40}$/.test(commit)) throw new RepoError('Bad commit id.');
    await this.git(['rm', '-rq', '--ignore-unmatch', '.']);
    await this.git(['checkout', commit, '--', '.']);
    await this.git(['add', '-A']);
    await this.git(['commit', '-q', '--allow-empty', '-m', `Roll back to ${commit}`], user);
    return this.head();
  }

  /** Put one test's files back as they were in an older commit, as a new commit that touches nothing else. Drafts of other tests stay drafts. */
  async rollbackTest(
    commit: string,
    rel: string,
    existing: string[],
    user: string,
  ): Promise<string> {
    if (!/^[0-9a-f]{4,40}$/.test(commit)) throw new RepoError('Bad commit id.');
    const base = /^(.*?)(\.steps\.json|\.spec\.(ts|js))?$/.exec(rel)?.[1] ?? rel;
    const candidates = [
      ...new Set([
        rel,
        ...filesOfTest(rel, existing),
        `${base}.steps.json`,
        `${base}.spec.ts`,
        `${base}.spec.js`,
      ]),
    ];
    const touched: string[] = [];
    for (const f of candidates) {
      const was = await this.git(['cat-file', '-e', `${commit}:${f}`]).then(
        () => true,
        () => false,
      );
      const now = existing.includes(f);
      if (was) {
        await this.git(['checkout', commit, '--', f]);
        touched.push(f);
      } else if (now) {
        await this.git(['rm', '-q', '-f', '--', f]);
        touched.push(f);
      }
    }
    if (!touched.length) throw new RepoError('That version has nothing for this test.');
    await this.git(['add', '-A', '--', ...touched]);
    const changed = await this.git(['diff', '--cached', '--name-only', '--', ...touched]);
    if (!changed) throw new RepoError('This test already matches that version.');
    const label = path.basename(base);
    await this.git(
      ['commit', '-q', '-m', `Roll back ${label} to ${commit}`, '--', ...touched],
      user,
    );
    return this.head();
  }

  /** Send the deployed version to the remote, when there is one. */
  async push(remote: string): Promise<void> {
    await this.git(['push', remote, 'HEAD:main']);
  }

  private built: { sha: string; tar: Promise<Buffer> } | null = null;

  /**
   * The committed tree as a gzip tarball (what agents download). Built once per commit and kept, so a hundred agents asking after a
   * deploy cost one `git archive`, not a hundred; asked of an exact commit, so a deploy landing between the question and the build
   * cannot give the answer for one commit under the name of another.
   */
  async archive(): Promise<Buffer> {
    const sha = await this.git(['rev-parse', 'HEAD']);
    if (this.built?.sha !== sha) {
      const tar = new Promise<Buffer>((resolve, reject) => {
        execFile(
          'git',
          ['archive', '--format=tar.gz', sha],
          { cwd: this.dir, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
          (err, out) => (err ? reject(new RepoError(err.message)) : resolve(out)),
        );
      });
      this.built = { sha, tar };
      tar.catch(() => {
        if (this.built?.tar === tar) this.built = null; // a failed build is tried again, not remembered
      });
    }
    return this.built.tar;
  }
}

const cache = new Map<string, Promise<TestRepo>>();
/** The main org keeps the original tests folder; every other org gets its own sibling folder, so teams never see each other's code. */
export const orgTestsDir = (testsDir: string, orgSlug: string) =>
  orgSlug === 'main' ? testsDir : `${testsDir.replace(/[\\/]+$/, '')}.orgs/${orgSlug}`;

export function forgetRepo(dir: string): void {
  cache.delete(dir);
}

export function getRepo(dir: string): Promise<TestRepo> {
  let r = cache.get(dir);
  if (!r) {
    const repo = new TestRepo(dir);
    r = repo.init().then(() => repo);
    cache.set(dir, r);
    r.catch(() => cache.delete(dir));
  }
  return r;
}
