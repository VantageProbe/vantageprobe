/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { isUuid } from './checkform';
import { parseOrigins } from './rum';
import { BREAKDOWNS, RANGES, rumListPage, rumSitePage, vitalsSelect } from './rumpages';
import type { Input } from './views';
import type { RumSiteRow } from './dbtypes';
import type { UiKit } from './uikit';
import { param, queryText } from './input';

export function registerRumRoutes(k: UiKit): void {
  const { ui, db, page, U, baseUrl } = k;
  const forget = () => (ui as unknown as { rumForget?: () => void }).rumForget?.();
  const newKey = () => randomBytes(18).toString('base64url');

  const list = async (
    req: FastifyRequest,
    reply: FastifyReply,
    o: { flash?: string; ok?: string; form?: Input } = {},
  ) => {
    const sites = (
      await db.query(
        `SELECT s.*, (SELECT count(*)::int FROM rum_views v WHERE v.site_id = s.id AND v.ts > now() - interval '24 hours') AS views,
              (SELECT percentile_cont(0.75) WITHIN GROUP (ORDER BY v.lcp_ms) FROM rum_views v WHERE v.site_id = s.id AND v.ts > now() - interval '24 hours' AND v.lcp_ms IS NOT NULL) AS lcp_ms_p75
       FROM rum_sites s WHERE s.org_id = $1 ORDER BY lower(s.name)`,
        [U(req).orgId],
      )
    ).rows;
    return page(reply.code(o.flash ? 400 : 200), rumListPage(U(req), { sites, ...o }));
  };
  ui.get('/real-users', async (req, reply) => list(req, reply, { ok: queryText(req, 'ok') }));

  ui.post('/real-users/new', async (req, reply) => {
    const b = req.body as Input;
    const name = String(b.name ?? '').trim();
    try {
      if (!name || name.length > 60)
        throw new Error('Give the site a name of up to 60 characters.');
      const origins = parseOrigins(String(b.origins ?? ''));
      const id = (
        await db.query(
          'INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1,$2,$3,$4) RETURNING id',
          [U(req).orgId, name, newKey(), origins],
        )
      ).rows[0].id;
      return reply.redirect(
        `/real-users/${id}?ok=${encodeURIComponent('Added. Put the snippet below in the pages to measure.')}`,
      );
    } catch (e) {
      const msg =
        (e as { code?: string }).code === '23505'
          ? 'A site with that name already exists.'
          : (e as Error).message;
      return list(req, reply, { flash: msg, form: b });
    }
  });

  const siteOf = async (req: FastifyRequest) => {
    const id = param(req, 'id');
    return isUuid(id)
      ? (
          await db.query<RumSiteRow>('SELECT * FROM rum_sites WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
  };

  ui.get('/real-users/:id', async (req, reply) => {
    const site = await siteOf(req);
    if (!site) return reply.code(404).send('Site not found');
    const q = req.query as Input;
    const range = RANGES[String(q.range)] ? String(q.range) : '24h';
    const iv = RANGES[range].sql;
    const by = BREAKDOWNS[String(q.by)] ? String(q.by) : 'page';
    const step = RANGES[range].bucket;
    const [total, rows, series, errors] = await Promise.all([
      db.query(
        `SELECT count(*)::int AS views, ${vitalsSelect()},
                percentile_cont(0.75) WITHIN GROUP (ORDER BY load_ms) FILTER (WHERE load_ms IS NOT NULL) AS load_ms_p75,
                count(*) FILTER (WHERE errors > 0)::int AS with_errors,
                count(*) FILTER (WHERE (lcp_ms IS NULL OR lcp_ms <= 2500) AND (inp_ms IS NULL OR inp_ms <= 200) AND (cls IS NULL OR cls <= 0.1)
                                  AND (lcp_ms IS NOT NULL OR inp_ms IS NOT NULL OR cls IS NOT NULL))::int AS good_visits,
                count(*) FILTER (WHERE lcp_ms IS NOT NULL OR inp_ms IS NOT NULL OR cls IS NOT NULL)::int AS rated_visits
           FROM rum_views WHERE site_id = $1 AND ts > now() - $2::interval`,
        [site.id, iv],
      ),
      db.query(
        `SELECT ${BREAKDOWNS[by].sql} AS label, count(*)::int AS views, ${vitalsSelect()},
                percentile_cont(0.75) WITHIN GROUP (ORDER BY load_ms) FILTER (WHERE load_ms IS NOT NULL) AS load_ms_p75,
                count(*) FILTER (WHERE errors > 0)::int AS with_errors
           FROM rum_views WHERE site_id = $1 AND ts > now() - $2::interval GROUP BY 1 ORDER BY views DESC, 1 LIMIT 25`,
        [site.id, iv],
      ),
      db.query(
        `SELECT extract(epoch FROM date_bin($3::interval, ts, TIMESTAMPTZ '2000-01-01'))::bigint * 1000 AS t, count(*)::int AS views,
                percentile_cont(0.75) WITHIN GROUP (ORDER BY lcp_ms) FILTER (WHERE lcp_ms IS NOT NULL) AS lcp_p75,
                count(*) FILTER (WHERE errors > 0)::int AS with_errors
           FROM rum_views WHERE site_id = $1 AND ts > now() - $2::interval GROUP BY 1 ORDER BY 1`,
        [site.id, iv, step],
      ),
      db.query(
        `SELECT message, count(*)::int AS n, max(ts) AS last, (array_agg(page ORDER BY ts DESC))[1] AS page, count(DISTINCT page)::int AS pages
           FROM rum_errors WHERE site_id = $1 AND ts > now() - $2::interval GROUP BY message ORDER BY n DESC, last DESC LIMIT 10`,
        [site.id, iv],
      ),
    ]);
    // what the browser checks of the same site measured over the same period (the worst of each
    // vital in a run, then the median of runs)
    const hosts = (site.origins as string[]).filter((o) => !o.startsWith('*.'));
    const synthetic = hosts.length
      ? (
          await db.query(
            `SELECT count(*)::int AS runs, ${['lcp_ms', 'fcp_ms', 'ttfb_ms', 'inp_ms', 'cls'].map((m) => `percentile_cont(0.5) WITHIN GROUP (ORDER BY (r.extra->'data'->'vitals'->>'${m}')::float) FILTER (WHERE r.extra->'data'->'vitals' ? '${m}') AS ${m}`).join(', ')}
       FROM runs r JOIN checks c ON c.id = r.check_id WHERE c.type = 'browser' AND r.org_id = $1 AND r.ts > now() - $2::interval AND NOT r.maintenance AND NOT r.manual
         AND lower(split_part(split_part(c.target, '://', 2), '/', 1)) = ANY($3) AND r.extra->'data' ? 'vitals'`,
            [U(req).orgId, iv, hosts],
          )
        ).rows[0]
      : null;
    const origins = (site.origins as string[]).map((o) => o.toLowerCase().replace(/:\d+$/, ''));
    const checks = origins.length
      ? (
          await db.query(
            `SELECT id, name, type FROM checks WHERE org_id = $1 AND type IN ('http', 'api', 'browser')
               AND EXISTS (SELECT 1 FROM unnest($2::text[]) o, LATERAL (SELECT lower(split_part(split_part(split_part(target, '://', 2), '/', 1), ':', 1)) AS h) t
                            WHERE t.h = o OR (o LIKE '*.%' AND (t.h = substr(o, 3) OR t.h LIKE '%' || substr(o, 2))))
             ORDER BY lower(name) LIMIT 20`,
            [U(req).orgId, origins],
          )
        ).rows
      : [];
    const base = baseUrl(req);
    return page(
      reply,
      rumSitePage(U(req), {
        site,
        range,
        total: total.rows[0],
        by,
        rows: rows.rows,
        series: series.rows,
        errors: errors.rows,
        synthetic: synthetic && Number(synthetic.runs) ? synthetic : null,
        checks,
        snippet: `<script async src="${base}/rum.js" data-key="${site.key}"></script>`,
        base,
        ok: q.ok as string | undefined,
      }),
    );
  });

  const act =
    (fn: (site: RumSiteRow, req: FastifyRequest) => Promise<string>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const site = await siteOf(req);
      if (!site) return reply.code(404).send('Site not found');
      try {
        const ok = await fn(site, req);
        forget();
        return reply.redirect(`/real-users/${site.id}?ok=${encodeURIComponent(ok)}`);
      } catch (e) {
        return reply.redirect(
          `/real-users/${site.id}?ok=${encodeURIComponent((e as Error).message)}`,
        );
      }
    };
  ui.post(
    '/real-users/:id/origins',
    act(async (s, req) => {
      await db.query('UPDATE rum_sites SET origins = $2 WHERE id = $1', [
        s.id,
        parseOrigins(String((req.body as Input).origins ?? '')),
      ]);
      return 'Saved. The change reaches every server within a minute.';
    }),
  );
  ui.post(
    '/real-users/:id/enable',
    act(async (s) => {
      await db.query('UPDATE rum_sites SET enabled = true WHERE id = $1', [s.id]);
      return 'Accepting reports again.';
    }),
  );
  ui.post(
    '/real-users/:id/disable',
    act(async (s) => {
      await db.query('UPDATE rum_sites SET enabled = false WHERE id = $1', [s.id]);
      return 'Reports are ignored until you accept them again.';
    }),
  );
  ui.post(
    '/real-users/:id/rotate',
    act(async (s) => {
      await db.query('UPDATE rum_sites SET key = $2 WHERE id = $1', [s.id, newKey()]);
      return 'New key made. Replace it in the snippet on your pages; the old one no longer works.';
    }),
  );
  ui.post('/real-users/:id/delete', async (req, reply) => {
    const site = await siteOf(req);
    if (!site) return reply.code(404).send('Site not found');
    await db.query('DELETE FROM rum_sites WHERE id = $1', [site.id]);
    forget();
    return reply.redirect(`/real-users?ok=${encodeURIComponent(`Deleted ${site.name}.`)}`);
  });
}
