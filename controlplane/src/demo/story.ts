// The context around the demo's incidents that lets the incident pages say why they happened: the deploy recorded
// before the pricing outage (and its rollback), and people's devices that test the same API and failed with it.
import type { Db } from '../db';

const H = 3600_000;

/** Records the changes and the device results the demo incidents are explained by. */
export async function seedStories(
  db: Db,
  checkIds: Map<string, string>,
  now: number,
): Promise<void> {
  const pricing = checkIds.get('pricing-api')!;
  const org = (
    await db.query<{ org_id: string }>('SELECT org_id FROM checks WHERE id = $1', [pricing])
  ).rows[0].org_id;
  // the pricing API fails everywhere from 40.2 to 39.9 hours ago (see history.ts): a deploy just before, a rollback after
  const at = (h: number, minutes = 0) => new Date(now - h * H + minutes * 60_000);
  for (const [ts, kind, title, detail] of [
    [
      at(40.2, -6),
      'deploy',
      'pricing-api v2.14.0 to production',
      'Moves price lookups to the new cache cluster.',
    ],
    [
      at(39.9, -2),
      'deploy',
      'pricing-api rolled back to v2.13.4',
      'Health check returned 503 after the cache move.',
    ],
  ] as const)
    await db.query(
      `INSERT INTO change_events (org_id, ts, kind, title, detail, url, check_id, created_by, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'demo', 'demo')`,
      [org, ts, kind, title, detail, 'https://git.example.com/pricing-api/releases', pricing],
    );

  // people's laptops also test the pricing API, and saw the same 503s from their own networks
  const devices = (
    await db.query<{ id: string; isp: string | null; asn: number | null }>(
      'SELECT id, isp, asn FROM endpoints WHERE org_id = $1 ORDER BY hostname',
      [org],
    )
  ).rows;
  if (!devices.length) return;
  const test = (
    await db.query<{ id: string }>(
      `INSERT INTO endpoint_tests (org_id, name, type, target, interval_seconds) VALUES ($1, 'Pricing API', 'http', 'https://api.pricing.example.com/v2/health', 300) RETURNING id`,
      [org],
    )
  ).rows[0].id;
  for (const d of devices)
    await db.query(
      `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, duration_ms, error, net_type, asn, isp)
       SELECT $1, $2, $3, ts, CASE WHEN ts >= $5 AND ts < $6 THEN 'failed' ELSE 'passed' END,
         CASE WHEN ts >= $5 AND ts < $6 THEN 2100 ELSE 180 + (random() * 90)::int END,
         CASE WHEN ts >= $5 AND ts < $6 THEN 'HTTP 503 from https://api.pricing.example.com/v2/health' END, 'wifi', $7, $8
       FROM generate_series($4::timestamptz, now(), interval '5 minutes') ts`,
      [d.id, test, org, at(48), at(40.2, 2), at(39.9), d.asn, d.isp],
    );
}
