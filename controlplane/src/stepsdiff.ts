import { LABEL, type Action, type Step } from './builder';

// What changed between two versions of a no-code test, said in steps rather than as lines of JSON.

export interface StepChange {
  kind: 'added' | 'removed' | 'changed';
  /** The step's place in the new list (or the old one, for a removed step). */
  n: number;
  text: string;
  /** For a changed step, what about it changed. */
  what?: string[];
}

const read = (json: string): Step[] => {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? (v as Step[]) : [];
  } catch {
    return [];
  }
};

/** One step as a person reads it: what it does and to what. */
export function stepText(s: Step): string {
  const what = s.name || s.targets?.[0] || s.value || '';
  return `${LABEL[s.action as Action] ?? s.action}${what ? ` · ${what}` : ''}`;
}

const FIELDS: [keyof Step, string][] = [
  ['action', 'what it does'],
  ['name', 'name'],
  ['targets', 'targets'],
  ['value', 'value'],
  ['via', 'visual control'],
  ['to', 'drop target'],
  ['timeout', 'time limit'],
  ['retries', 'retries'],
  ['optional', 'optional'],
  ['shot', 'screenshot'],
  ['group', 'group'],
];

const same = (a: Step, b: Step) => JSON.stringify(a) === JSON.stringify(b);

/** Steps added, removed and changed, in order. Steps that moved are told apart from steps that changed by matching what stayed the same first. */
export function stepChanges(before: string, after: string): StepChange[] {
  const a = read(before);
  const b = read(after);
  // longest common run of identical steps, so an insertion does not make every later step look changed
  const l: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      l[i][j] = same(a[i], b[j]) ? l[i + 1][j + 1] + 1 : Math.max(l[i + 1][j], l[i][j + 1]);
  const out: StepChange[] = [];
  let i = 0;
  let j = 0;
  const flush = (gone: number[], came: number[]) => {
    const pairs = Math.min(gone.length, came.length);
    for (let k = 0; k < pairs; k++) {
      const x = a[gone[k]];
      const y = b[came[k]];
      const what = FIELDS.filter(
        ([f]) => JSON.stringify(x[f] ?? null) !== JSON.stringify(y[f] ?? null),
      ).map(([, label]) => label);
      out.push({ kind: 'changed', n: came[k] + 1, text: stepText(y), what });
    }
    for (const g of gone.slice(pairs))
      out.push({ kind: 'removed', n: g + 1, text: stepText(a[g]) });
    for (const c of came.slice(pairs)) out.push({ kind: 'added', n: c + 1, text: stepText(b[c]) });
  };
  let gone: number[] = [];
  let came: number[] = [];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && same(a[i], b[j])) {
      flush(gone, came);
      gone = [];
      came = [];
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && l[i + 1][j] >= l[i][j + 1])) gone.push(i++);
    else came.push(j++);
  }
  flush(gone, came);
  return out;
}
