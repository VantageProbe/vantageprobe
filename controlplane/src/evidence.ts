import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config';
import { Readable } from 'node:stream';
import { mapLimit } from './coalesce';
import { S3, type S3Response } from './s3';

/**
 * Where evidence (videos, traces, screenshots, HTML reports) lives. Either a folder per run in
 * ARTIFACT_DIR, or, when S3_ENDPOINT
 * is set, objects in an S3-compatible bucket you host. The rest of the app only talks to this
 * interface, so several control plane
 * replicas can share one bucket. Agents never see the store: they upload to the control plane,
 * which pushes to it.
 */
export interface EvidenceFile {
  name: string;
  size: number;
}
export interface EvidenceRun {
  uid: string;
  bytes: number;
  mtime: number;
}
export interface Opened {
  status: number;
  headers: Record<string, string>;
  body: NodeJS.ReadableStream;
}

export interface EvidenceStore {
  kind: 'fs' | 'object';
  /** Replaces everything stored for a run with the files in a local folder. The folder may be consumed. */
  put(uid: string, dir: string): Promise<void>;
  list(uid: string): Promise<EvidenceFile[]>;
  open(uid: string, rel: string, range?: string): Promise<Opened | null>;
  remove(uid: string): Promise<void>;
  /** Every run folder with its size and last change, for retention and the storage report. */
  usage(): Promise<EvidenceRun[]>;
  /** Calls back for every stored file (the name as served, the size as stored): the breakdown of what evidence is made of. */
  scanFiles(each: (f: { uid: string; name: string; size: number }) => void): Promise<void>;
  /** Scratch space for an upload in progress. */
  scratch(): Promise<string>;
  /** Writes, reads and deletes a small file: throws if the store cannot be used right now. */
  check(): Promise<void>;
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript',
  mjs: 'text/javascript',
  css: 'text/css',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  webm: 'video/webm',
  mp4: 'video/mp4',
  zip: 'application/zip',
  pcap: 'application/vnd.tcpdump.pcap',
  txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  woff: 'font/woff',
  map: 'application/json',
};
export const contentType = (name: string) =>
  TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
export const safeRel = (rel: string) => {
  const p = path.posix.normalize('/' + rel).slice(1);
  return p && !p.split('/').includes('..') ? p : null;
};

/**
 * Text evidence (a saved page, the Playwright report's data, logs, JSON) compresses to a fraction of its size; videos,
 * traces and pictures are already compressed, so they are stored as they are. A compressed file is stored as
 * `<name>.pz` and looked up under its real name, so URLs and callers never see the difference, and evidence stored
 * before this existed (no `.pz`) keeps working.
 */
export const PACKED = '.pz';
const COMPRESSIBLE = /\.(html?|json|jsonl|js|mjs|css|txt|log|svg|map|xml|csv|md|har|ndjson)$/i;
export const MIN_PACK_BYTES = 2048;
export const packable = (name: string) => COMPRESSIBLE.test(name);

/** Compresses the compressible files of a folder in place (gzip). Returns the bytes saved. */
export async function packDir(dir: string): Promise<number> {
  let saved = 0;
  for (const f of await walk(dir)) {
    if (!packable(f.name) || f.size < MIN_PACK_BYTES) continue;
    const src = path.join(dir, f.name);
    await pipeline(
      fs.createReadStream(src),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(src + PACKED),
    );
    const after = (await fsp.stat(src + PACKED)).size;
    if (after >= f.size)
      await fsp.rm(src + PACKED); // not smaller: keep it as it was
    else {
      await fsp.rm(src);
      saved += f.size - after;
    }
  }
  return saved;
}
const unpacked = (name: string) => (name.endsWith(PACKED) ? name.slice(0, -PACKED.length) : name);

function parseRange(
  h: string | undefined,
  size: number,
): { start: number; end: number } | 'bad' | null {
  if (!h) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(h.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'bad';
  let start: number, end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  return start > end || start >= size ? 'bad' : { start, end };
}

export async function walk(dir: string, base = ''): Promise<EvidenceFile[]> {
  const out: EvidenceFile[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walk(path.join(dir, e.name), rel)));
    else out.push({ name: rel, size: (await fsp.stat(path.join(dir, e.name))).size });
  }
  return out;
}

class FsStore implements EvidenceStore {
  kind = 'fs' as const;
  constructor(private root: string) {}
  async scratch() {
    await fsp.mkdir(this.root, { recursive: true });
    return fsp.mkdtemp(path.join(this.root, '.incoming-'));
  }
  async check() {
    await fsp.mkdir(this.root, { recursive: true });
    const f = path.join(this.root, `.check-${process.pid}`);
    await fsp.writeFile(f, 'ok');
    if ((await fsp.readFile(f, 'utf8')) !== 'ok') throw new Error('read back a different value');
    await fsp.rm(f);
  }
  async put(uid: string, dir: string) {
    const dest = path.join(this.root, uid);
    await packDir(dir);
    await fsp.rm(dest, { recursive: true, force: true });
    await fsp.rename(dir, dest);
  }
  async list(uid: string) {
    return (await walk(path.join(this.root, uid))).map((f) => ({ ...f, name: unpacked(f.name) }));
  }
  async open(uid: string, rel: string, range?: string) {
    const r = safeRel(rel);
    if (!r || r.split('/').some((x) => x.startsWith('.'))) return null;
    const f = path.join(this.root, uid, r);
    const head = { 'content-type': contentType(r), 'cache-control': 'private, max-age=300' };
    try {
      if (packable(r)) {
        const z = await fsp.stat(f + PACKED).catch(() => null);
        if (z?.isFile())
          return {
            status: 200,
            headers: head,
            body: fs.createReadStream(f + PACKED).pipe(zlib.createGunzip()),
          };
      }
      const st = await fsp.stat(f);
      if (!st.isFile()) return null;
      const rg = parseRange(range, st.size);
      if (rg === 'bad')
        return {
          status: 416,
          headers: { ...head, 'content-range': `bytes */${st.size}` },
          body: Readable.from([]),
        };
      if (rg)
        return {
          status: 206,
          headers: {
            ...head,
            'accept-ranges': 'bytes',
            'content-range': `bytes ${rg.start}-${rg.end}/${st.size}`,
            'content-length': String(rg.end - rg.start + 1),
          },
          body: fs.createReadStream(f, { start: rg.start, end: rg.end }),
        };
      return {
        status: 200,
        headers: { ...head, 'accept-ranges': 'bytes', 'content-length': String(st.size) },
        body: fs.createReadStream(f),
      };
    } catch {
      return null;
    }
  }
  async remove(uid: string) {
    await fsp.rm(path.join(this.root, uid), { recursive: true, force: true });
  }
  async scanFiles(each: (f: { uid: string; name: string; size: number }) => void) {
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.root);
    } catch {
      return;
    }
    for (const uid of names) {
      if (uid.startsWith('.')) continue;
      for (const f of await walk(path.join(this.root, uid)))
        each({ uid, name: unpacked(f.name), size: f.size });
    }
  }
  async usage() {
    const out: EvidenceRun[] = [];
    let names: string[] = [];
    try {
      names = await fsp.readdir(this.root);
    } catch {
      return out;
    }
    for (const name of names) {
      const p = path.join(this.root, name);
      try {
        const st = await fsp.stat(p);
        if (st.isDirectory())
          out.push({
            uid: name,
            bytes: (await walk(p)).reduce((n, f) => n + f.size, 0),
            mtime: st.mtimeMs,
          });
      } catch {
        /* removed while listing */
      }
    }
    return out;
  }
}

class ObjectStore implements EvidenceStore {
  kind = 'object' as const;
  constructor(
    public s3: S3,
    private tmp: string,
  ) {}
  async scratch() {
    await fsp.mkdir(this.tmp, { recursive: true });
    return fsp.mkdtemp(path.join(this.tmp, '.incoming-'));
  }
  check() {
    return this.s3.check();
  }
  async put(uid: string, dir: string) {
    await packDir(dir);
    const files = await walk(dir);
    await this.s3.removePrefix(`${uid}/`); // a re-upload replaces, it does not merge
    // several files at once: each is a round trip to the store, and a report has dozens of them
    await mapLimit(files, 8, async (f) =>
      this.s3.put(
        `${uid}/${f.name}`,
        await fsp.readFile(path.join(dir, f.name)),
        contentType(unpacked(f.name)),
      ),
    );
    await fsp.rm(dir, { recursive: true, force: true });
  }
  async list(uid: string) {
    return (await this.s3.list(`${uid}/`)).map((o) => ({
      name: unpacked(o.key.slice(uid.length + 1)),
      size: o.size,
    }));
  }
  async open(uid: string, rel: string, range?: string) {
    const r = safeRel(rel);
    if (!r || r.split('/').some((x) => x.startsWith('.'))) return null;
    if (packable(r)) {
      const z = await this.s3.get(`${uid}/${r}${PACKED}`);
      if (z)
        return {
          status: 200,
          headers: { 'content-type': contentType(r), 'cache-control': 'private, max-age=300' },
          body: z.body.pipe(zlib.createGunzip()),
        };
    }
    const res: S3Response | null = await this.s3.get(`${uid}/${r}`, range);
    if (!res) return null;
    const h: Record<string, string> = {
      'content-type': contentType(r),
      'cache-control': 'private, max-age=300',
    };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) {
      const v = res.headers[k];
      if (typeof v === 'string') h[k] = v;
    }
    return { status: res.status, headers: h, body: res.body };
  }
  async remove(uid: string) {
    await this.s3.removePrefix(`${uid}/`);
  }
  async scanFiles(each: (f: { uid: string; name: string; size: number }) => void) {
    for (const o of await this.s3.list('')) {
      const i = o.key.indexOf('/');
      const uid = i < 0 ? '' : o.key.slice(0, i);
      if (!uid || uid.startsWith('.')) continue;
      each({ uid, name: unpacked(o.key.slice(i + 1)), size: o.size });
    }
  }
  async usage() {
    const by = new Map<string, EvidenceRun>();
    for (const o of await this.s3.list('')) {
      const uid = o.key.split('/')[0];
      if (!uid || uid.startsWith('.')) continue;
      const e = by.get(uid) ?? { uid, bytes: 0, mtime: 0 };
      e.bytes += o.size;
      e.mtime = Math.max(e.mtime, o.modified.getTime());
      by.set(uid, e);
    }
    return [...by.values()];
  }
}

const cache = new WeakMap<Config, EvidenceStore>();
export function evidenceFor(cfg: Config): EvidenceStore {
  let s = cache.get(cfg);
  if (!s) {
    s = cfg.s3Endpoint
      ? new ObjectStore(
          new S3({
            endpoint: cfg.s3Endpoint,
            bucket: cfg.s3Bucket,
            accessKey: cfg.s3AccessKey,
            secretKey: cfg.s3SecretKey,
            region: cfg.s3Region,
            prefix: cfg.s3Prefix.replace(/^\/+/, ''),
            publicEndpoint: cfg.s3PublicEndpoint || undefined,
          }),
          cfg.artifactDir,
        )
      : new FsStore(cfg.artifactDir);
    cache.set(cfg, s);
  }
  return s;
}
export const objectClient = (cfg: Config): S3 | null => {
  const s = evidenceFor(cfg);
  return s instanceof ObjectStore ? s.s3 : null;
};
