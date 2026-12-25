import fsp from 'node:fs/promises';
import path from 'node:path';
import { mapLimit } from './coalesce';
import { MIN_PACK_BYTES, PACKED, packable, safeRel } from './evidence';
import type { S3 } from './s3';

/**
 * Evidence that goes from the agent straight to the object store. The control plane decides what may be uploaded and where (it hands out one
 * link per file), and afterwards checks that all of it arrived; it never carries the bytes. Text files are compressed by the agent, to the
 * same names the control plane would give them (`.pz`), so the store looks the same whichever way the evidence came.
 */

export interface PlannedFile {
  name: string;
  size: number;
}

export class PlanError extends Error {
  constructor(
    msg: string,
    public status = 400,
  ) {
    super(msg);
  }
}

const MAX_FILES = 5000;

/** The files an agent says it will send, checked: usable names, no repeats, and within the size limit. */
export function readPlan(body: unknown, maxBytes: number): PlannedFile[] {
  const list = (body as { files?: unknown } | null)?.files;
  if (!Array.isArray(list) || list.length === 0) throw new PlanError('no files listed');
  if (list.length > MAX_FILES) throw new PlanError(`more than ${MAX_FILES} files`, 413);
  const seen = new Set<string>();
  let total = 0;
  const out: PlannedFile[] = [];
  for (const f of list as { name?: unknown; size?: unknown }[]) {
    const given = typeof f?.name === 'string' ? f.name : '';
    const name = safeRel(given) === given ? given : null;
    const size = Number(f?.size);
    if (!name || name.split('/').some((p) => p.startsWith('.')))
      throw new PlanError(`not a usable file name: ${String(f?.name).slice(0, 80)}`);
    if (!Number.isInteger(size) || size < 0) throw new PlanError(`no size for ${name}`);
    if (seen.has(name)) throw new PlanError(`${name} is listed twice`);
    seen.add(name);
    total += size;
    out.push({ name, size });
  }
  if (total > maxBytes) throw new PlanError('the evidence is larger than the limit', 413);
  return out;
}

/** Whether the agent compresses this file, and the name it is stored under. */
export const storedAs = (f: PlannedFile) => {
  const gzip = packable(f.name) && f.size >= MIN_PACK_BYTES;
  return { gzip, key: gzip ? f.name + PACKED : f.name };
};

/** The links, one per file, replacing whatever an earlier attempt left for this run. */
export async function issueLinks(s3: S3, uid: string, files: PlannedFile[]) {
  await s3.removePrefix(`${uid}/`);
  return files.map((f) => {
    const { gzip, key } = storedAs(f);
    return { name: f.name, gzip, url: s3.presignPut(`${uid}/${key}`) };
  });
}

/** The names of the planned files that are not in the store (or, for a file stored as it was, are there with another size). */
export async function missingFiles(s3: S3, uid: string, files: PlannedFile[]): Promise<string[]> {
  const have = new Map(
    (await s3.list(`${uid}/`)).map((o) => [o.key.slice(uid.length + 1), o.size]),
  );
  return files
    .filter((f) => {
      const { gzip, key } = storedAs(f);
      const size = have.get(key);
      return size === undefined || (!gzip && size !== f.size);
    })
    .map((f) => f.name);
}

/** Copies the pictures a run took into a folder, where the visual comparison can read them. */
export async function fetchPictures(
  s3: S3,
  uid: string,
  files: PlannedFile[],
  dir: string,
  maxEach: number,
): Promise<void> {
  const pics = files.filter(
    (f) =>
      /^test-results\/.*\.png$/i.test(f.name) &&
      f.size <= maxEach &&
      !/\/attachments\//.test(f.name),
  );
  await mapLimit(pics, 6, async (f) => {
    const r = await s3.get(`${uid}/${f.name}`);
    if (!r) return;
    const dest = path.join(dir, f.name);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const chunks: Buffer[] = [];
    for await (const c of r.body) chunks.push(c as Buffer);
    await fsp.writeFile(dest, Buffer.concat(chunks));
  });
}
