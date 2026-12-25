/**
 * Reading a run's timings. `duration_ms` is the run's own time; steps are parts of it and are only summed when they follow one another.
 * Older HTTP runs stored marks on one clock (`dns`, `connect`, `tls` inside `ttfb`, which is inside `total`); they are converted to the
 * phases newer runs carry (`dns`, `connect`, `tls`, `wait`, `download`), which sum to the total.
 */
export interface StepLike {
  step: string;
  ms: number;
}

/** What a request goes through, and the other stages checks report, in the order they happen. Other names follow, A to Z. */
const ORDER = [
  'find the registry',
  'ask the registry',
  'lookup',
  'trace',
  'dns',
  'connect',
  'proxy',
  'handshake',
  'tls',
  'banner',
  'ehlo',
  'starttls',
  'upgrade',
  'auth',
  'log in',
  'login',
  'data_connect',
  'first_byte',
  'hello',
  'redirects',
  'wait',
  'call',
  'query',
  'command',
  'ping',
  'message',
  'transfer',
  'download',
  'upload',
  'avg',
  'max',
  'rtt',
  'jitter',
  'options',
  'ripestat',
  'interfaces',
];
/** Stage names checks report themselves (never a browser test's own step names): safe to use as a label, the set cannot grow. */
export const KNOWN_STAGES: ReadonlySet<string> = new Set(ORDER);
const rank = (s: string) => {
  const i = ORDER.indexOf(s);
  return i < 0 ? ORDER.length : i;
};

/** The kinds of check whose steps follow one another, so that together they make up the run. */
export const SEQUENTIAL_TYPES = new Set([
  'http',
  'api',
  'ssl',
  'smtp',
  'ftp',
  'ssh',
  'websocket',
  'grpc',
  'postgres',
  'mysql',
  'redis',
  'mongodb',
  'domain',
]);

/** Marks on one clock (older HTTP runs) turned into phases that add up. Anything else is returned as it is. */
export function normalizeSteps<T extends StepLike>(rows: T[]): StepLike[] {
  const get = (n: string) => rows.find((r) => r.step === n)?.ms;
  const ttfb = get('ttfb');
  const total = get('total');
  if (ttfb === undefined || total === undefined) return rows;
  const dns = get('dns');
  const connect = get('connect');
  const tls = get('tls');
  const handshakes = (dns ?? 0) + (connect ?? 0) + (tls ?? 0);
  const out: StepLike[] = [];
  if (dns !== undefined) out.push({ step: 'dns', ms: dns });
  if (connect !== undefined) out.push({ step: 'connect', ms: connect });
  if (tls !== undefined) out.push({ step: 'tls', ms: tls });
  out.push({ step: 'wait', ms: Math.max(0, ttfb - handshakes) });
  out.push({ step: 'download', ms: Math.max(0, total - Math.max(ttfb, handshakes)) });
  const marks = new Set(['dns', 'connect', 'tls', 'ttfb', 'total']);
  const rest = rows.filter((r) => !marks.has(r.step));
  const sent = new Set(rest.map((r) => r.step)); // a phase the run sent itself is not worked out a second time
  return [...out.filter((r) => !sent.has(r.step)), ...rest];
}

/** Steps in the order they happen: the known stages first, then the rest A to Z, and the run's TOTAL last. */
export function arrangeSteps<T extends StepLike>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const ta = a.step === 'TOTAL' ? 1 : 0;
    const tb = b.step === 'TOTAL' ? 1 : 0;
    return ta - tb || rank(a.step) - rank(b.step) || a.step.localeCompare(b.step);
  });
}

/** What a run's steps page shows: old marks turned into phases, in order, with a TOTAL row (the run's own time) when the steps follow one another. */
export function stepsOfRun<T extends StepLike>(
  rows: T[],
  type: string | null | undefined,
  durationMs: number | null | undefined,
): StepLike[] {
  const phases = arrangeSteps(normalizeSteps(rows));
  const hasTotal = phases.some((r) => r.step === 'TOTAL');
  return !hasTotal &&
    type &&
    SEQUENTIAL_TYPES.has(type) &&
    durationMs !== null &&
    durationMs !== undefined &&
    phases.length
    ? [...phases, { step: 'TOTAL', ms: Number(durationMs) }]
    : phases;
}

/** The steps of many runs, each run read on its own. */
export function normalizeHistory<T extends StepLike & { uid: string }>(rows: T[]): T[] {
  const byRun = new Map<string, T[]>();
  for (const r of rows) byRun.set(r.uid, [...(byRun.get(r.uid) ?? []), r]);
  const out: T[] = [];
  for (const group of byRun.values()) {
    const first = group[0];
    for (const s of normalizeSteps(group)) out.push({ ...first, step: s.step, ms: s.ms });
  }
  return out;
}

/** What each stage is called on a page, so every kind of check reads the same way. A browser test's own step names are never touched. */
export const STEP_NAMES: Record<string, string> = {
  dns: 'DNS lookup',
  lookup: 'Lookup',
  connect: 'Connect',
  proxy: 'Proxy tunnel',
  handshake: 'Handshake',
  tls: 'TLS handshake',
  banner: 'Banner',
  ehlo: 'EHLO',
  starttls: 'STARTTLS',
  upgrade: 'Upgrade',
  auth: 'Authentication',
  'log in': 'Log in',
  login: 'Log in',
  data_connect: 'Data connection',
  first_byte: 'First byte',
  hello: 'Hello',
  redirects: 'Redirects',
  wait: 'Wait for the server',
  call: 'Call',
  query: 'Query',
  command: 'Command',
  ping: 'Ping',
  message: 'Message',
  transfer: 'Transfer',
  download: 'Download',
  upload: 'Upload',
  rcpt: 'Recipient check',
  avg: 'Average',
  max: 'Slowest',
  rtt: 'Round trip',
  jitter: 'Jitter',
  options: 'OPTIONS request',
  ripestat: 'RIPEstat query',
  trace: 'Trace',
  interfaces: 'Interfaces',
  'find the registry': 'Find the registry',
  'ask the registry': 'Ask the registry',
};

/** A step's name for a page: the check's own wording for a browser test, one wording for everything else. */
/** A step's name without the number its author put first to keep the steps in order ("0080 Review cart" is "Review cart"). */
export const stepDisplay = (step: string): string => step.replace(/^\d{2,6}[\s._-]+(?=\S)/, '');

export function stepLabel(step: string, suite: string | null | undefined): string {
  if (step === 'TOTAL') return 'Total';
  if (suite === 'browser') return stepDisplay(step);
  return (
    STEP_NAMES[step] ??
    (step === step.toLowerCase() ? step.charAt(0).toUpperCase() + step.slice(1) : step)
  );
}

/** "Steps" for a run whose parts follow one another; "Timings" for one whose figures are measurements of the same thing (average and slowest). */
export const stepsHeading = (suite: string | null | undefined) =>
  suite === 'http'
    ? 'Timing breakdown'
    : suite === 'browser' || (suite && SEQUENTIAL_TYPES.has(suite))
      ? 'Steps'
      : 'Timings';

/** One colour for each phase of a request wherever it is drawn: the bar of a run and the lines of the history. Other steps take the next colour in turn. */
export const PHASE_COLOR: Record<string, string> = {
  dns: 'var(--s1)',
  connect: 'var(--s2)',
  proxy: 'color-mix(in srgb, var(--s2) 50%, var(--s3))',
  tls: 'var(--s3)',
  redirects: 'var(--s4)',
  wait: 'var(--s5)',
  download: 'var(--s6)',
};
