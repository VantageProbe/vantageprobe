import type { Config } from './config';
import { getRepo, orgTestsDir } from './testrepo';

/**
 * The secrets a browser test uses are the ones it names. A no-code step says `{{secret.NAME}}`; a hand-written test reads
 * `process.env.VANTAGEPROBE_SECRET_NAME`. Reading them from the deployed test means a secret is added once in the Library and named in the
 * test, and nothing else: the check no longer needs its own list. (A test that builds a name in code can still list it on the check.)
 */
const REF = /\{\{\s*secret\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;
const ENV = /VANTAGEPROBE_SECRET_([A-Za-z][A-Za-z0-9_]*)/g;

/** Secret names a piece of test text refers to, upper-cased the way they are stored. */
export function secretNamesIn(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(REF)) out.add(m[1].toUpperCase());
  for (const m of text.matchAll(ENV)) out.add(m[1].toUpperCase());
  return out;
}

/** The file of steps a generated test was made from, when it has one. */
export const stepsFileOf = (spec: string): string | null =>
  /\.spec\.(ts|js)$/.test(spec) ? spec.replace(/\.spec\.(ts|js)$/, '.steps.json') : null;

/** What the test file and its steps (as the working copy has them, drafts included) refer to. */
export async function secretsInTest(
  read: (p: string) => Promise<string | null>,
  spec: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const f of [spec, stepsFileOf(spec)])
    if (f) for (const n of secretNamesIn((await read(f)) ?? '')) out.add(n);
  return out;
}

const refCache = new Map<string, Set<string>>();

/**
 * The same for the version agents run (the deployed commit). Looked up per lease, so what a commit's test refers to is remembered.
 */
export async function deployedSecretRefs(
  cfg: Config,
  orgSlug: string,
  spec: string,
): Promise<Set<string>> {
  try {
    const dir = orgTestsDir(cfg.testsDir, orgSlug);
    const repo = await getRepo(dir);
    const head = await repo.deployedHead();
    const key = `${dir}\0${head}\0${spec}`;
    const hit = refCache.get(key);
    if (hit) return hit;
    const refs = await secretsInTest((p) => repo.readDeployed(p), spec);
    if (refCache.size > 500) refCache.clear();
    refCache.set(key, refs);
    return refs;
  } catch {
    return new Set();
  }
}
