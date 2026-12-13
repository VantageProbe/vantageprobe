import type { Db } from '../db';

/** The demo's real-user site and the apps people use, by name, so they can be taken out again. */
export const DEMO_RUM_SITE = 'Shop (demo)';
export const DEMO_APP_LABEL = '(demo)';

/**
 * Three days of visits to the demo shop (the host its storefront and checkout checks watch), with a slower evening on mobile and a few
 * script errors, and a day of the demo laptops' traffic to the shop and the sign-in page. That puts something on the Real users page, the
 * Apps page and the "Beyond your agents" section of those checks.
 */
export async function seedRealUsers(db: Db): Promise<void> {
  const org = (await db.query('SELECT id FROM orgs ORDER BY created_at LIMIT 1')).rows[0]?.id;
  if (!org) return;
  const site = (
    await db.query(
      `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, $2, 'demo-rum-shop-0000000000', '{shop.example.com}')
       ON CONFLICT DO NOTHING RETURNING id`,
      [org, DEMO_RUM_SITE],
    )
  ).rows[0]?.id;
  if (site) {
    // one visit every 40 seconds or so for three days, busier by day; mobile is slower, and slower still between 18:00 and 21:00
    await db.query(
      `INSERT INTO rum_views (site_id, org_id, ts, page, device, nav, conn, browser, os, lcp_ms, fcp_ms, ttfb_ms, inp_ms, cls, load_ms, errors)
       SELECT $1, $2, ts, page, device, CASE WHEN r1 < 0.08 THEN 'reload' WHEN r1 < 0.15 THEN 'back_forward' ELSE 'navigate' END,
              CASE WHEN device = 'mobile' AND r2 < 0.25 THEN '3g' ELSE '4g' END,
              CASE WHEN r2 < 0.55 THEN 'Chrome' WHEN r2 < 0.8 THEN 'Safari' WHEN r2 < 0.92 THEN 'Edge' ELSE 'Firefox' END,
              CASE WHEN device = 'mobile' THEN CASE WHEN r2 < 0.55 THEN 'Android' ELSE 'iOS' END WHEN r2 < 0.7 THEN 'Windows' ELSE 'macOS' END,
              (base * slow)::int, (base * slow * 0.55)::int, (180 + r3 * 220 * slow)::int, (60 + r1 * 180 * slow)::int,
              round((r3 * 0.12 * CASE WHEN page = '/en/store' THEN 1.6 ELSE 1 END)::numeric, 3), (base * slow * 1.4)::int,
              (r1 < 0.015)::int
         FROM (SELECT ts, random() AS r1, random() AS r2, random() AS r3,
                      (ARRAY['/', '/en/store', '/en/store', '/product/:id', '/product/:id', '/cart', '/checkout'])[1 + floor(random() * 7)::int] AS page,
                      CASE WHEN random() < 0.48 THEN 'mobile' WHEN random() < 0.9 THEN 'desktop' ELSE 'tablet' END AS device
                 FROM generate_series(now() - interval '72 hours', now(), interval '40 seconds') ts
                WHERE random() < 0.35 + 0.6 * (extract(hour FROM ts) BETWEEN 8 AND 22)::int) v,
              LATERAL (SELECT 1300 + v.r3 * 1500 AS base,
                              CASE WHEN v.device = 'mobile' THEN 1.35 ELSE 1 END
                              * CASE WHEN v.device = 'mobile' AND extract(hour FROM v.ts) BETWEEN 18 AND 20 THEN 1.5 ELSE 1 END AS slow) k`,
      [site, org],
    );
    await db.query(
      `INSERT INTO rum_errors (site_id, org_id, ts, page, browser, message)
       SELECT $1, $2, ts, page, browser, message
         FROM (SELECT now() - random() * interval '72 hours' AS ts, g FROM generate_series(1, 60) g) s,
              LATERAL (SELECT (ARRAY['/cart', '/checkout', '/product/:id'])[1 + g % 3] AS page, (ARRAY['Safari', 'Chrome'])[1 + g % 2] AS browser,
                              (ARRAY['TypeError: Cannot read properties of undefined (reading ''price'')', 'ResizeObserver loop limit exceeded',
                                     'Failed to fetch'])[1 + g % 3] AS message) m`,
      [site, org],
    );
  }
  await db.query(
    `INSERT INTO endpoint_apps (org_id, domain, label, created_by) VALUES ($1, 'shop.example.com', 'Shop ${DEMO_APP_LABEL}', 'demo'),
       ($1, 'login.example.com', 'Sign-in ${DEMO_APP_LABEL}', 'demo') ON CONFLICT DO NOTHING`,
    [org],
  );
  // the demo laptops used both during the working day; the first one's rough Wi-Fi patch shows as slow answers
  await db.query(
    `INSERT INTO endpoint_app_minutes (endpoint_id, org_id, domain, ts, requests, errors, pages, ttfb_p50, ttfb_p95, total_p50, total_p95, bytes)
     SELECT e.id, e.org_id, d.domain, m, 3 + (random() * 9)::int, (random() < 0.02)::int, 1, t * 0.35, t * 0.8, t, t * 2.1, 40000 + (random() * 90000)::int
       FROM endpoints e
       CROSS JOIN (VALUES ('shop.example.com', 520), ('login.example.com', 340)) d(domain, base)
       CROSS JOIN generate_series(date_trunc('minute', now()) - interval '24 hours', date_trunc('minute', now()), interval '3 minutes') m
       CROSS JOIN LATERAL (SELECT d.base * (0.8 + random() * 0.5)
                                  * CASE WHEN e.hostname = 'demo-laptop-fin-014' AND m > now() - interval '60 minutes' AND m < now() - interval '40 minutes' THEN 4 ELSE 1 END AS t) x
      WHERE e.org_id = $1 AND e.hostname LIKE 'demo-%' AND random() < 0.6
      ON CONFLICT DO NOTHING`,
    [org],
  );
}

/** Takes out what seedRealUsers added (visits and errors go with the site; app minutes go with the demo laptops). */
export async function removeRealUsers(db: Pick<Db, 'query'>): Promise<void> {
  await db.query(`DELETE FROM rum_sites WHERE name = $1 AND key = 'demo-rum-shop-0000000000'`, [
    DEMO_RUM_SITE,
  ]);
  await db.query(`DELETE FROM endpoint_apps WHERE created_by = 'demo' AND label LIKE '%' || $1`, [
    DEMO_APP_LABEL,
  ]);
}
