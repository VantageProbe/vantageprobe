import { createHash } from 'node:crypto';
import type { Db } from '../db';

/**
 * Three demo laptops with a day of telemetry (one minute apart, binned to two), a rough patch of
 * Wi-Fi about 50 minutes ago on the first, two app
 * tests and a traced route to one of them, so the device page has a path, a timeline and an
 * experience score to show.
 */
export async function seedEndpoints(db: Db): Promise<void> {
  const org = (await db.query('SELECT id FROM orgs ORDER BY created_at LIMIT 1')).rows[0]?.id;
  if (!org) return;
  const mk = async (host: string, user: string, os: string, isp: string, asn: number, ip: string) =>
    (
      await db.query(
        `INSERT INTO endpoints (org_id, hostname, username, os, arch, version, token_hash, last_seen, isp, asn, public_ip, net_type, ssid)
     VALUES ($1,$2,$3,$4,'x86_64','0.3.0',$5,now(),$6,$7,$8,'wifi','Office-5G') RETURNING id`,
        [
          org,
          host,
          user,
          os,
          createHash('sha256')
            .update('demo-ep-' + host)
            .digest('hex'),
          isp,
          asn,
          ip,
        ],
      )
    ).rows[0].id as string;
  const devices = [
    await mk(
      'demo-laptop-fin-014',
      'maria',
      'Windows 11',
      'Example Broadband',
      64500,
      '198.51.100.24',
    ),
    await mk(
      'demo-laptop-eng-231',
      'jonas',
      'macOS 14',
      'Example Broadband',
      64500,
      '198.51.100.77',
    ),
    await mk(
      'demo-laptop-ops-077',
      'priya',
      'Ubuntu 24.04',
      'Example Fibre',
      64501,
      '203.0.113.15',
    ),
  ];
  for (const [i, id] of devices.entries()) {
    const rough = i === 0; // only the first device has trouble
    await db.query(
      `INSERT INTO endpoint_samples (endpoint_id, org_id, ts, net_type, ssid, rssi, link_mbps, gateway_ms, gateway_loss, dns_ms, vpn, cpu, mem, battery, iface, gateway_ip, wifi_channel, wifi_band, vpn_iface, vpn_gateway_ip, vpn_gateway_ms, vpn_gateway_loss, domain, diagnosis)
      SELECT $1, $2, ts, CASE WHEN ts > now() - interval '3 hours' THEN 'wifi' ELSE 'ethernet' END, CASE WHEN ts > now() - interval '3 hours' THEN 'Office-5G' END,
        CASE WHEN ts > now() - interval '3 hours' THEN -57 - (random() * 6)::int - CASE WHEN bad THEN 24 ELSE 0 END END, CASE WHEN ts > now() - interval '3 hours' THEN 866 ELSE 1000 END,
        1.6 + random() * 1.5 + CASE WHEN bad THEN 95 + random() * 120 ELSE 0 END, CASE WHEN bad THEN 12 ELSE 0 END, 18 + random() * 10 + CASE WHEN bad THEN 170 ELSE 0 END,
        ts > now() - interval '5 hours', 20 + random() * 25, 50 + random() * 12, 90 - extract(epoch FROM (now() - ts)) / 3600,
        CASE WHEN ts > now() - interval '3 hours' THEN 'wlan0' ELSE 'eth0' END, '10.20.0.1', CASE WHEN ts > now() - interval '3 hours' THEN 44 END, CASE WHEN ts > now() - interval '3 hours' THEN '5 GHz' END,
        CASE WHEN ts > now() - interval '5 hours' THEN 'tun0' END, CASE WHEN ts > now() - interval '5 hours' THEN '10.8.0.1' END,
        CASE WHEN ts > now() - interval '5 hours' THEN 24 + random() * 8 END, CASE WHEN ts > now() - interval '5 hours' THEN 0 END,
        CASE WHEN bad THEN 'wifi' END, CASE WHEN bad THEN 'Wi-Fi signal is weak and the gateway is dropping packets' END
      FROM (SELECT ts, ($3::boolean AND ts > now() - interval '60 minutes' AND ts < now() - interval '40 minutes') AS bad FROM generate_series(now() - interval '24 hours', now(), interval '2 minutes') ts) s`,
      [id, org, rough],
    );
  }
  const intranet = (
    await db.query(
      `INSERT INTO endpoint_tests (org_id, name, type, target, interval_seconds) VALUES ($1,'Intranet','http','https://intranet.example.com/',300) RETURNING id`,
      [org],
    )
  ).rows[0].id;
  const expenses = (
    await db.query(
      `INSERT INTO endpoint_tests (org_id, name, type, target, interval_seconds) VALUES ($1,'Expense system','http','https://expenses.example.com/',300) RETURNING id`,
      [org],
    )
  ).rows[0].id;
  const hop = (n: number, ip: string | null, avg: number, o: Record<string, unknown> = {}) => ({
    hop: n,
    ip,
    loss_pct: ip ? 0 : 100,
    sent: 2,
    last_ms: avg,
    avg_ms: avg,
    best_ms: Math.max(0, avg - 1),
    worst_ms: avg + 2,
    stdev_ms: 0.8,
    jitter_ms: 0.6,
    jitter_max_ms: 1.2,
    asn: null,
    org: null,
    rdns: null,
    verdict: null,
    ...o,
  });
  const route = JSON.stringify([
    hop(1, '10.20.0.1', 1.8, { org: 'private', verdict: 'ok' }),
    hop(2, '198.51.100.1', 6.4, {
      asn: 64500,
      org: 'Example Broadband',
      rdns: 'edge1.broadband.example.net',
      verdict: 'ok',
    }),
    hop(3, '198.51.100.9', 9.1, {
      asn: 64500,
      org: 'Example Broadband',
      rdns: 'core2.broadband.example.net',
      verdict: 'ok',
    }),
    hop(4, null, 0),
    hop(5, '192.0.2.40', 24.5, {
      asn: 64502,
      org: 'Example Transit',
      rdns: 'xe-0.transit.example.net',
      verdict: 'ok',
    }),
    hop(6, '192.0.2.77', 27.2, {
      asn: 64503,
      org: 'Example Cloud',
      rdns: 'lb1.expenses.example.com',
      verdict: 'ok',
    }),
  ]);
  for (const id of devices) {
    for (const t of [intranet, expenses]) {
      await db.query(
        `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, duration_ms, error, steps, net_type, asn, isp)
        SELECT $1, $2, $3, ts, CASE WHEN $4::boolean AND $5::boolean AND ts > now() - interval '62 minutes' AND ts < now() - interval '40 minutes' THEN 'failed' ELSE 'passed' END,
          (260 + random() * 180 + CASE WHEN $5::boolean AND ts > now() - interval '70 minutes' AND ts < now() - interval '35 minutes' THEN 3200 ELSE 0 END)::int,
          CASE WHEN $4::boolean AND $5::boolean AND ts > now() - interval '62 minutes' AND ts < now() - interval '40 minutes' THEN 'timeout after 5000 ms' END,
          '{"dns":20,"connect":45,"tls":60,"ttfb":180,"total":320}'::jsonb, 'wifi', 64500, 'Example Broadband'
        FROM generate_series(now() - interval '24 hours', now(), interval '5 minutes') ts`,
        [id, t, org, t === expenses, id === devices[0]],
      );
    }
    await db.query(
      `UPDATE endpoint_results SET hops = $2::jsonb WHERE endpoint_id = $1 AND test_id = $3 AND ts = (SELECT max(ts) FROM endpoint_results WHERE endpoint_id = $1 AND test_id = $3)`,
      [id, route, expenses],
    );
  }
}
