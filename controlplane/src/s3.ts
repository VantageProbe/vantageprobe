import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

/** A small S3 client (AWS Signature V4, path-style) for evidence files. It works with any S3-compatible store, such as SeaweedFS, Ceph or Garage that you host yourself. No SDK. */
export interface S3Config {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
  prefix: string;
  /** The address agents use to reach the store when it is not the one the control plane uses (a different name inside and outside a network). */
  publicEndpoint?: string;
}

/** Runs `fn` over `items`, at most `limit` at a time, and stops at the first failure. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && next < items.length) {
      const i = next++;
      try {
        await fn(items[i]);
      } catch (e) {
        failed ??= e ?? new Error('failed');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed !== null) throw failed;
}

const sha256 = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');
const hmac = (k: string | Buffer, d: string) => createHmac('sha256', k).update(d).digest();
const enc = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
const encPath = (p: string) => p.split('/').map(enc).join('/');

export interface SignInput {
  method: string;
  host: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  payloadHash: string;
  accessKey: string;
  secretKey: string;
  region: string;
  service?: string;
  now?: Date;
}

/** Returns the headers to send (including Authorization). `path` must already be the URI path as sent. */
export function signRequest(i: SignInput): Record<string, string> {
  const now = i.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(i.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    host: i.host,
    'x-amz-content-sha256': i.payloadHash,
    'x-amz-date': amzDate,
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${String(headers[n]).trim().replace(/\s+/g, ' ')}\n`)
    .join('');
  const signed = names.join(';');
  const q = Object.entries(i.query ?? {})
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [i.method, i.path, q, canonicalHeaders, signed, i.payloadHash].join('\n');
  const scope = `${day}/${i.region}/${i.service ?? 's3'}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(
    hmac(hmac(hmac('AWS4' + i.secretKey, day), i.region), i.service ?? 's3'),
    'aws4_request',
  );
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${i.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${createHmac('sha256', key).update(toSign).digest('hex')}`;
  return headers;
}

export interface PresignInput {
  method: string;
  host: string;
  /** The URI path exactly as it will be sent (already encoded). */
  path: string;
  accessKey: string;
  secretKey: string;
  region: string;
  expiresSeconds: number;
  now?: Date;
  service?: string;
}

/** The query string (without the leading "?") that lets whoever holds the URL make this one request, until it expires. The body is not signed, so any content can be sent. */
export function presignQuery(i: PresignInput): string {
  const now = i.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const service = i.service ?? 's3';
  const scope = `${day}/${i.region}/${service}/aws4_request`;
  const q: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${i.accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(i.expiresSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  const canonicalQuery = q
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [
    i.method,
    i.path,
    canonicalQuery,
    `host:${i.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac('AWS4' + i.secretKey, day), i.region), service), 'aws4_request');
  return `${canonicalQuery}&X-Amz-Signature=${createHmac('sha256', key).update(toSign).digest('hex')}`;
}

export interface S3Object {
  key: string;
  size: number;
  modified: Date;
}
export interface S3Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Readable;
}

export class S3Error extends Error {
  constructor(
    msg: string,
    public status = 0,
  ) {
    super(msg);
  }
}

export class S3 {
  private url: URL;
  constructor(private c: S3Config) {
    this.url = new URL(c.endpoint);
  }

  private keyPath(key: string) {
    return `/${enc(this.c.bucket)}/${encPath(this.c.prefix + key)}`;
  }

  private request(
    method: string,
    path: string,
    query: Record<string, string> = {},
    body?: Buffer,
    extra: Record<string, string> = {},
  ): Promise<S3Response> {
    const payloadHash = sha256(body ?? '');
    const headers = signRequest({
      method,
      host: this.url.host,
      path,
      query,
      headers: { ...extra, ...(body ? { 'content-length': String(body.length) } : {}) },
      payloadHash,
      accessKey: this.c.accessKey,
      secretKey: this.c.secretKey,
      region: this.c.region,
    });
    const qs = Object.entries(query)
      .map(([k, v]) => `${enc(k)}=${enc(v)}`)
      .sort()
      .join('&');
    const mod = this.url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          method,
          hostname: this.url.hostname,
          port: this.url.port || undefined,
          path: path + (qs ? `?${qs}` : ''),
          headers,
        },
        (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }),
      );
      req.setTimeout(30_000, () =>
        req.destroy(new S3Error('timed out talking to the object store')),
      );
      req.on('error', (e) => reject(new S3Error(`object store unreachable: ${e.message}`)));
      if (body) req.write(body);
      req.end();
    });
  }

  private async text(r: S3Response): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of r.body) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }
  private async fail(r: S3Response, what: string): Promise<never> {
    const t = (await this.text(r)).slice(0, 300);
    throw new S3Error(
      `${what}: HTTP ${r.status} ${/<Code>([^<]+)<\/Code>/.exec(t)?.[1] ?? ''}`.trim(),
      r.status,
    );
  }

  async put(key: string, body: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const r = await this.request('PUT', this.keyPath(key), {}, body, {
      'content-type': contentType,
    });
    if (r.status >= 300) await this.fail(r, `put ${key}`);
    else r.body.resume();
  }
  /** Streams an object; a range like "bytes=0-99" is passed through. null if it does not exist. */
  async get(key: string, range?: string): Promise<S3Response | null> {
    const r = await this.request('GET', this.keyPath(key), {}, undefined, range ? { range } : {});
    if (r.status === 404) {
      r.body.resume();
      return null;
    }
    if (r.status >= 300) await this.fail(r, `get ${key}`);
    return r;
  }
  async remove(key: string): Promise<void> {
    const r = await this.request('DELETE', this.keyPath(key));
    if (r.status >= 300 && r.status !== 404) await this.fail(r, `delete ${key}`);
    else r.body.resume();
  }
  /** All objects under a prefix (relative to the configured one). */
  async list(prefix = ''): Promise<S3Object[]> {
    const out: S3Object[] = [];
    let token = '';
    for (;;) {
      const q: Record<string, string> = {
        'list-type': '2',
        prefix: this.c.prefix + prefix,
        ...(token ? { 'continuation-token': token } : {}),
      };
      const r = await this.request('GET', `/${enc(this.c.bucket)}`, q);
      if (r.status >= 300) await this.fail(r, 'list');
      const xml = await this.text(r);
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1],
          size = /<Size>(\d+)<\/Size>/.exec(m[1])?.[1],
          mod = /<LastModified>([^<]+)<\/LastModified>/.exec(m[1])?.[1];
        if (key)
          out.push({
            key: unxml(key).slice(this.c.prefix.length),
            size: Number(size ?? 0),
            modified: new Date(mod ?? 0),
          });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? (/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '')
        : '';
      if (!token) return out;
    }
  }
  async removePrefix(prefix: string): Promise<number> {
    const items = await this.list(prefix);
    await mapLimit(items, 8, (o) => this.remove(o.key));
    return items.length;
  }
  /** A link an agent can PUT one file to, valid for `expiresSeconds`, for a key under the configured prefix. */
  presignPut(key: string, expiresSeconds = 900): string {
    const base = new URL(this.c.publicEndpoint || this.c.endpoint);
    const path = this.keyPath(key);
    const q = presignQuery({
      method: 'PUT',
      host: base.host,
      path,
      accessKey: this.c.accessKey,
      secretKey: this.c.secretKey,
      region: this.c.region,
      expiresSeconds,
    });
    return `${base.protocol}//${base.host}${path}?${q}`;
  }
  /** Creates the bucket if it is missing (a new store starts empty). Already existing is fine. */
  async ensureBucket(): Promise<boolean> {
    const r = await this.request('PUT', `/${enc(this.c.bucket)}`);
    r.body.resume();
    if (r.status < 300) return true;
    if (r.status === 409) return false;
    throw new S3Error(`create bucket ${this.c.bucket}: HTTP ${r.status}`, r.status);
  }
  /** A write, a read and a delete: used at startup so a wrong key or bucket is a clear message, not a mystery later. */
  async check(): Promise<void> {
    const k = `.vantageprobe-check-${Date.now()}`;
    await this.put(k, Buffer.from('ok'));
    const g = await this.get(k);
    if (!g) throw new S3Error('wrote an object but could not read it back');
    await this.text(g);
    await this.remove(k);
  }
}

const unxml = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
export { Readable };
