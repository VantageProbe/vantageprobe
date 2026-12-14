/**
 * What evidence is made of, by kind, and how much of it repeats from run to run. The Playwright report carries a copy of
 * its viewer app and trace viewer in every run, so on short runs most of the bytes are the same few files stored again
 * and again; this says so with numbers, so a decision about compressing or sharing them rests on a measurement.
 */
export type Kind = 'video' | 'trace' | 'screenshot' | 'viewer' | 'report' | 'other';

export const KINDS: { kind: Kind; label: string }[] = [
  { kind: 'video', label: 'Videos' },
  { kind: 'trace', label: 'Traces' },
  { kind: 'screenshot', label: 'Screenshots' },
  { kind: 'viewer', label: 'Report viewer app (the same files in every run)' },
  { kind: 'report', label: 'Report page and data' },
  { kind: 'other', label: 'Other' },
];

/** The kind of a stored file from its name inside a run's folder. The media extension decides first, so a video the report copied is still a video. */
export function kindOf(name: string): Kind {
  const n = name.toLowerCase();
  if (/\.(webm|mp4)$/.test(n)) return 'video';
  if (/\.zip$/.test(n)) return 'trace';
  if (/\.(png|jpe?g|webp)$/.test(n)) return 'screenshot';
  if (n.startsWith('html/trace/')) return 'viewer';
  if (n.startsWith('html/')) return 'report';
  return 'other';
}

export interface KindTotal {
  kind: Kind;
  bytes: number;
  files: number;
  /** Bytes of files whose name and size also occur in another run: stored again, not new. */
  dupBytes: number;
}

/**
 * Totals by kind, built up one file at a time so a large store is never held in memory. A file counts as repeated when
 * another run holds one with the same name and size (the viewer's files carry a content hash in their names, so name and
 * size is a good stand-in for identical content without reading it). The first run to hold a file is its original; every
 * other copy is repeated.
 */
export function kindCounter() {
  const out = new Map<Kind, KindTotal>(
    KINDS.map((k) => [k.kind, { kind: k.kind, bytes: 0, files: 0, dupBytes: 0 }]),
  );
  const seen = new Set<string>();
  return {
    add(f: { name: string; size: number }) {
      const t = out.get(kindOf(f.name))!;
      t.bytes += f.size;
      t.files++;
      if (f.size < 1024) return; // a handful of bytes repeats by chance and saves nothing
      const key = `${f.name}\0${f.size}`;
      if (seen.has(key)) t.dupBytes += f.size;
      else seen.add(key);
    },
    totals: () => [...out.values()],
  };
}

export function summarize(files: Iterable<{ name: string; size: number }>): KindTotal[] {
  const c = kindCounter();
  for (const f of files) c.add(f);
  return c.totals();
}
