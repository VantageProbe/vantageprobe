import { asSystem } from './db';
import type { Db } from './db';

/**
 * A status page can answer on its own host name (status.example.com). You point DNS, and your
 * reverse proxy with its certificate, at this
 * server; the page whose custom domain matches the Host header is then served at the root, and
 * nothing else on that host is: every other
 * path (sign-in, settings, the API) answers 404 there, so a public status domain never exposes the
 * application.
 *
 * Fastify routes before any hook runs, so the host is mapped to a page in rewriteUrl, which needs
 * the table in memory. It is reloaded when
 * a status page is saved and every 30 seconds (another replica may have changed it).
 */
let hosts = new Map<string, string>();

export async function refreshDomains(db: Db): Promise<void> {
  const rows = (
    await asSystem(() =>
      db.query(
        `SELECT custom_domain, slug FROM status_pages WHERE published AND custom_domain IS NOT NULL`,
      ),
    )
  ).rows;
  hosts = new Map(rows.map((r) => [String(r.custom_domain), String(r.slug)]));
}

export function startDomainRefresh(db: Db): () => void {
  void refreshDomains(db).catch(() => undefined);
  const t = setInterval(() => void refreshDomains(db).catch(() => undefined), 30_000);
  t.unref();
  return () => clearInterval(t);
}

export const _setDomains = (m: Map<string, string>) => {
  hosts = m;
};

const SUB = /^\/(subscribe|feed\.atom|logo|confirm\/[^/]+|unsubscribe\/[^/]+)$/;
const PASS = /^\/(assets\/|favicon|healthz|readyz|site\.webmanifest|apple-touch-icon)/;

/** The URL to route a request to: unchanged unless its host is a status page's own domain. */
export function rewriteUrl(
  req: {
    url?: string;
    headers: Record<string, string | string[] | undefined>;
  },
  /** True when the request came from a proxy this server believes: only then is X-Forwarded-Host read. Anyone can send that header. */
  believeForwarded = false,
): string {
  const url = req.url ?? '/';
  if (!hosts.size) return url;
  const fwd = believeForwarded ? req.headers['x-forwarded-host'] : undefined;
  const raw = String((Array.isArray(fwd) ? fwd[0] : fwd) ?? req.headers.host ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
  const slug = hosts.get(raw);
  if (!slug) return url;
  const q = url.indexOf('?');
  const path = q < 0 ? url : url.slice(0, q),
    query = q < 0 ? '' : url.slice(q);
  if (path === '/' || path === '') return `/status/${slug}${query}`;
  if (PASS.test(path)) return url;
  if (path === `/status/${slug}` || path.startsWith(`/status/${slug}/`)) return url;
  if (SUB.test(path)) return `/status/${slug}${path}${query}`;
  return '/__not_found'; // nothing else is served on a status domain
}
