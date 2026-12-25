import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { bulkInsert, type RowOf } from './bulk';
import type { Deps } from './ingest';
import { RateLimiter } from './ratelimit';

/**
 * Real-user monitoring ingest: the public side. A browser that loaded the snippet reports its
 * page's Core Web Vitals here. The endpoint is open to
 * the internet by design, so it is strict: a report needs the site's public key and must come from
 * one of the site's allowed origins, it is small, it is
 * rate limited per address and per site, every number is bounded, and the page is reduced to a path
 * with no query, no fragment and no identifiers.
 * Nothing that identifies a person is stored. Failures are answered with 204 so the endpoint tells
 * a prober nothing about which keys exist.
 */
export interface Beacon {
  page: string;
  device: 'mobile' | 'tablet' | 'desktop';
  nav: string | null;
  conn: string | null;
  lcp_ms: number | null;
  fcp_ms: number | null;
  ttfb_ms: number | null;
  inp_ms: number | null;
  cls: number | null;
  load_ms: number | null;
  browser: string;
  os: string;
  /** How many JavaScript errors the visit hit, and up to three distinct messages from them. */
  errors: number;
  messages: string[];
}

export const BROWSERS = ['Chrome', 'Safari', 'Firefox', 'Edge', 'Samsung Internet', 'Opera'];
export const SYSTEMS = ['Windows', 'macOS', 'iOS', 'Android', 'Linux', 'ChromeOS'];
const family = (v: unknown, known: string[]) =>
  typeof v === 'string' && known.includes(v) ? v : 'Other';

/**
 * An error message with what could identify a person or a record taken out: addresses, anything after a query
 * string, long numbers and long hexadecimal ids. Short and bounded, so one careless script cannot flood the table.
 */
export function cleanMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = raw
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, ':email')
    .replace(/\?[^\s"')]*/g, '')
    .replace(/\b[0-9a-f]{12,}\b/gi, ':id')
    .replace(/\d{4,}/g, ':n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return m.length >= 3 ? m : null;
}

const NAV = new Set(['navigate', 'reload', 'back_forward', 'prerender']);
const CONN = new Set(['slow-2g', '2g', '3g', '4g']);
export const MAX_BEACON_BYTES = 2048;
export const MAX_PAGES_PER_SITE = 200;

const bounded = (v: unknown, hi: number): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 && n <= hi
    ? n
    : null;
};

/**
 * The page as a stable, low-cardinality path: no query, no fragment, numeric, UUID and long
 * hexadecimal segments become ":id" (an identifier in a URL
 * is often a person's), at most eight segments, at most 120 characters. Anything that is not a path
 * gives null.
 */
export function cleanPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 2000) return null;
  let p = raw;
  if (!p.startsWith('/')) {
    try {
      const u = new URL(p);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      p = u.pathname;
    } catch {
      return null;
    }
  }
  p = p.split(/[?#]/)[0];
  const segs = p
    .split('/')
    .filter(Boolean)
    .slice(0, 8)
    .map((s) => {
      let d = s;
      try {
        d = decodeURIComponent(s);
      } catch {
        /* keep as is */
      }
      return /^\d+$/.test(d) ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(d) ||
        /^[0-9a-f]{12,}$/i.test(d)
        ? ':id'
        : s;
    });
  const out = '/' + segs.join('/');
  if (out.length > 120 || !/^\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/]*$/.test(out)) return null;
  return out;
}

/** The report as stored, or null when it carries no usable measurement or is malformed. */
export function parseBeacon(body: unknown): Beacon | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const page = cleanPath(b.u);
  if (!page) return null;
  const r1 = (v: number | null) => (v === null ? null : Math.round(v));
  const cls = bounded(b.cls, 20);
  const messages = [
    ...new Set(
      (Array.isArray(b.e) ? b.e.slice(0, 3) : [])
        .map(cleanMessage)
        .filter((x): x is string => x !== null),
    ),
  ];
  const errors = Math.min(99, Math.round(bounded(b.ec, 1000) ?? messages.length));
  const out: Beacon = {
    page,
    device: b.d === 'mobile' || b.d === 'tablet' ? b.d : 'desktop',
    nav: typeof b.nav === 'string' && NAV.has(b.nav) ? b.nav : null,
    conn: typeof b.c === 'string' && CONN.has(b.c) ? b.c : null,
    lcp_ms: r1(bounded(b.lcp, 120_000)),
    fcp_ms: r1(bounded(b.fcp, 120_000)),
    ttfb_ms: r1(bounded(b.ttfb, 120_000)),
    inp_ms: r1(bounded(b.inp, 60_000)),
    cls: cls === null ? null : Math.round(cls * 10000) / 10000,
    load_ms: r1(bounded(b.ld, 300_000)),
    browser: family(b.br, BROWSERS),
    os: family(b.os, SYSTEMS),
    errors,
    messages,
  };
  return out.lcp_ms === null &&
    out.fcp_ms === null &&
    out.ttfb_ms === null &&
    out.inp_ms === null &&
    out.cls === null &&
    out.load_ms === null &&
    out.errors === 0
    ? null
    : out;
}

/** Whether a page at this origin may report for a site whose allowed hosts are `patterns` (exact host, host:port, or *.suffix). */
export function originAllowed(origin: string | undefined, patterns: string[]): boolean {
  if (!origin) return false;
  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const bare = host.replace(/:\d+$/, '');
  return patterns.some((p) => {
    const x = p.toLowerCase();
    if (x.startsWith('*.')) return bare.endsWith(x.slice(1)) && bare.length > x.length - 1;
    return (
      x === host ||
      (!/:\d+$/.test(x) && x === bare && /^(:443|:80)?$/.test(host.slice(bare.length)))
    );
  });
}

/** What an administrator typed for the allowed origins, as host patterns. Throws a readable message for anything else. */
export function parseOrigins(text: string): string[] {
  const out: string[] = [];
  for (const line of text
    .split(/[\n,]+/)
    .map((l) => l.trim())
    .filter(Boolean)) {
    const wild = line.startsWith('*.');
    const host = (wild ? line.slice(2) : line)
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .toLowerCase();
    if (
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/.test(host) ||
      host.length > 253
    )
      throw new Error(`"${line}" is not a host name`);
    if (wild && (!host.includes('.') || /:\d+$/.test(host)))
      throw new Error(`"${line}": a wildcard needs a domain (*.example.com) and no port`);
    out.push(wild ? `*.${host}` : host);
  }
  if (!out.length)
    throw new Error('List at least one site that may report, such as shop.example.com');
  if (out.length > 20) throw new Error('At most 20 origins');
  return [...new Set(out)];
}

const VIEWS = {
  site_id: 'uuid',
  org_id: 'uuid',
  page: 'text',
  device: 'text',
  nav: 'text',
  conn: 'text',
  lcp_ms: 'int4',
  fcp_ms: 'int4',
  ttfb_ms: 'int4',
  inp_ms: 'int4',
  cls: 'float4',
  load_ms: 'int4',
  browser: 'text',
  os: 'text',
  errors: 'int2',
} as const;
const ERRORS = {
  site_id: 'uuid',
  org_id: 'uuid',
  page: 'text',
  browser: 'text',
  message: 'text',
} as const;

interface SiteRow {
  id: string;
  org_id: string;
  origins: string[];
  enabled: boolean;
}

export function registerRum(app: FastifyInstance, deps: Deps): void {
  const { db, cfg } = deps;
  const ipLimit = new RateLimiter(cfg.rumRatePerMin);
  const siteLimit = new RateLimiter(cfg.rumSiteRatePerMin);
  const known = new Map<string, { site: SiteRow | null; at: number }>(); // a minute's memory of keys, including the ones that do not exist
  const pages = new Map<string, Set<string>>();
  const queue: RowOf<typeof VIEWS>[] = [];
  const errQueue: RowOf<typeof ERRORS>[] = [];
  const MAX_QUEUE = 5000;
  let flushing = false;
  const script = () => fs.readFileSync(path.resolve(__dirname, '..', '..', 'public', 'rum.js'));
  let js: Buffer | null = null;

  /**
   * Writes what is waiting in one queue. A site can be deleted while its reports wait (this replica knows a key for up to a minute): those
   * are left out, so they cannot fail the write for every other site. When the write itself fails, as in a database blip, the reports are
   * kept for the next one, within the queue's bound.
   */
  const write = async <R extends { site_id: unknown }>(
    waiting: R[],
    insert: (rows: R[]) => Promise<void>,
  ) => {
    const rows = waiting.splice(0, waiting.length);
    if (!rows.length) return;
    try {
      const sites = await db.query<{ id: string }>(
        'SELECT id FROM rum_sites WHERE id = ANY($1::uuid[])',
        [[...new Set(rows.map((r) => r.site_id))]],
      );
      const exists = new Set<unknown>(sites.rows.map((r) => r.id));
      await insert(rows.filter((r) => exists.has(r.site_id)));
    } catch (e) {
      console.error('real-user write failed:', (e as Error).message);
      waiting.unshift(...rows.slice(0, Math.max(0, MAX_QUEUE - waiting.length)));
    }
  };
  const flush = async () => {
    if (flushing) return;
    flushing = true;
    try {
      await write(queue, (rows) => bulkInsert(db, 'rum_views', VIEWS, rows));
      await write(errQueue, (rows) => bulkInsert(db, 'rum_errors', ERRORS, rows));
    } finally {
      flushing = false;
    }
  };
  const timer = setInterval(() => {
    void flush();
  }, 1000);
  timer.unref();
  // The distinct pages a site may report are counted per day, so a site whose pages change over time is not stuck on "(other)" forever
  const pageReset = setInterval(() => pages.clear(), 86400_000);
  pageReset.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    clearInterval(pageReset);
    await flush();
  });

  const siteFor = async (key: string): Promise<SiteRow | null> => {
    const hit = known.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.site;
    const site =
      ((await db.query('SELECT id, org_id, origins, enabled FROM rum_sites WHERE key = $1', [key]))
        .rows[0] as SiteRow | undefined) ?? null;
    if (known.size > 5000) known.clear();
    known.set(key, { site, at: Date.now() });
    return site;
  };
  /** Forgets what is known about keys, so a change made in the interface takes effect at once on this replica. */
  (app as unknown as { rumForget?: () => void }).rumForget = () => known.clear();

  const cors = (reply: FastifyReply, origin: string | undefined) => {
    if (origin) reply.header('access-control-allow-origin', origin).header('vary', 'origin');
    return reply;
  };

  app.get('/rum.js', async (_req, reply) => {
    js ??= script();
    return reply
      .type('text/javascript; charset=utf-8')
      .header('cache-control', 'public, max-age=3600')
      .header('x-content-type-options', 'nosniff')
      .send(js);
  });

  app.register(async (r) => {
    r.removeAllContentTypeParsers();
    // sendBeacon posts text/plain so that no preflight is needed; fetch fallbacks send the same
    r.addContentTypeParser(
      ['text/plain', 'application/json'],
      { parseAs: 'string', bodyLimit: MAX_BEACON_BYTES },
      (_req, body, done) => {
        try {
          done(null, JSON.parse(body as string));
        } catch {
          done(null, null);
        }
      },
    );
    r.addContentTypeParser(
      '*',
      { parseAs: 'string', bodyLimit: MAX_BEACON_BYTES },
      (_req, _body, done) => done(null, null),
    );

    r.options('/rum/v1', async (req, reply) =>
      cors(reply, req.headers.origin as string | undefined)
        .header('access-control-allow-methods', 'POST')
        .header('access-control-allow-headers', 'content-type')
        .header('access-control-max-age', '600')
        .code(204)
        .send(),
    );

    r.post('/rum/v1', { bodyLimit: MAX_BEACON_BYTES }, async (req, reply) => {
      const origin = req.headers.origin as string | undefined;
      const done = () => cors(reply, origin).code(204).send();
      const ip = ipLimit.take(`rum:${req.ip}`);
      if (!ip.ok) return reply.code(429).header('retry-after', String(ip.retryAfter)).send();
      const body = req.body as Record<string, unknown> | null;
      if (!body || typeof body.k !== 'string' || body.k.length > 64 || !origin) return done();
      const site = await siteFor(body.k);
      if (!site?.enabled || !originAllowed(origin, site.origins)) return done();
      if (!siteLimit.take(`site:${site.id}`).ok) return done();
      const beacon = parseBeacon(body);
      if (!beacon) return done();
      // a site reports a bounded number of distinct pages, so a hostile or careless snippet cannot
      // create unlimited ones
      const set = pages.get(site.id) ?? new Set<string>();
      pages.set(site.id, set);
      if (!set.has(beacon.page)) {
        if (set.size >= MAX_PAGES_PER_SITE) beacon.page = '(other)';
        else set.add(beacon.page);
      }
      if (queue.length < MAX_QUEUE)
        queue.push({
          site_id: site.id,
          org_id: site.org_id,
          page: beacon.page,
          device: beacon.device,
          nav: beacon.nav,
          conn: beacon.conn,
          lcp_ms: beacon.lcp_ms,
          fcp_ms: beacon.fcp_ms,
          ttfb_ms: beacon.ttfb_ms,
          inp_ms: beacon.inp_ms,
          cls: beacon.cls,
          load_ms: beacon.load_ms,
          browser: beacon.browser,
          os: beacon.os,
          errors: beacon.errors,
        });
      for (const message of beacon.messages)
        if (errQueue.length < MAX_QUEUE)
          errQueue.push({
            site_id: site.id,
            org_id: site.org_id,
            page: beacon.page,
            browser: beacon.browser,
            message,
          });
      return done();
    });
  });
}
