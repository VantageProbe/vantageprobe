import type { Db } from './db';
import { OFFLINE_AFTER_FACTOR, REPORT_EVERY_SQL } from './endpoints';
import { HOPS, JITTER, LOSS, PROXY_JITTER, PROXY_LATENCY, PROXY_LOSS } from './netnumbers';
import { METRIC_BOUNDS_MS, cumulative } from './promhist';

/**
 * The rest of the Prometheus endpoint: run counters and time histograms, the network and page measures of each check's latest
 * run, what real users and employee devices see, and info series that carry the descriptive labels (tags, region, provider) so
 * the measured series keep a small, fixed label set and can still be grouped by them with a join:
 *
 *   sum by (tags) (rate(vantageprobe_check_runs_total[5m]) * on (team, check) group_left (tags) vantageprobe_check_info)
 *
 * Every measured series about a check carries the same labels: team, check, type, group, agent, site.
 */

type Out = {
  family: (name: string, help: string, type: 'gauge' | 'counter' | 'histogram') => void;
  push: (name: string, labels: Record<string, string>, value: number) => void;
};

const sec = (ms: unknown) => Number(ms) / 1000;
const num = (v: unknown): number | null =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);

/** What a run measured of the network, by the name each number has in the queries below. */
const NETWORK = Object.entries({
  loss: LOSS,
  jitter: JITTER,
  hops: HOPS,
  proxy_loss: PROXY_LOSS,
  proxy_latency: PROXY_LATENCY,
  proxy_jitter: PROXY_JITTER,
});

export async function moreMetrics(db: Db, o: string | null, out: Out): Promise<void> {
  const [hist, latest, checks, agents, rum, devices, apps, devTests] = await Promise.all([
    db.query(
      `SELECT og.slug AS team, c.slug AS check, c.type, COALESCE(c.group_name, '') AS grp, a.name AS agent, COALESCE(a.site, '') AS site,
              h.measure, h.buckets, h.n::float8 AS n, h.sum_ms, h.failed::float8 AS failed
         FROM metric_hist h JOIN checks c ON c.id = h.check_id JOIN agents a ON a.id = h.agent_uuid JOIN orgs og ON og.id = h.org_id
        WHERE ($1::uuid IS NULL OR h.org_id = $1) ORDER BY 1, 2, 5, 7`,
      [o],
    ),
    // The latest run's network and page measures. run_latest points at the run; its (uid, ts) is the runs table's key. While the network path of
    // that run is still to come, the run before it says how the network is.
    db.query(
      `SELECT og.slug AS team, c.slug AS check, c.type, COALESCE(c.group_name, '') AS grp, a.name AS agent, COALESCE(a.site, '') AS site,
              ${NETWORK.map(([name, sql]) => `COALESCE(${sql}, before.${name}) AS ${name}`).join(', ')},
              v.lcp, v.fcp, v.ttfb, v.inp, v.cls
         FROM run_latest l JOIN runs r ON r.uid = l.uid AND r.ts = l.ts
         JOIN checks c ON c.id = l.check_id JOIN agents a ON a.id = l.agent_uuid AND a.enabled JOIN orgs og ON og.id = l.org_id
         LEFT JOIN LATERAL (SELECT ${NETWORK.map(([name, sql]) => `${sql} AS ${name}`).join(', ')} FROM runs r
                             WHERE l.path_pending AND r.check_id = l.check_id AND r.agent_uuid = l.agent_uuid AND r.ts < l.ts AND r.ts > l.ts - interval '1 day'
                               AND r.path_pending IS NOT TRUE AND NOT r.manual ORDER BY r.ts DESC LIMIT 1) before ON true
         LEFT JOIN LATERAL (SELECT max(p.lcp_ms) AS lcp, max(p.fcp_ms) AS fcp, max(p.ttfb_ms) AS ttfb, max(p.inp_ms) AS inp, max(p.cls)::float8 AS cls
                              FROM page_perf p WHERE p.run_uid = l.uid) v ON c.type = 'browser'
        WHERE c.enabled AND ($1::uuid IS NULL OR l.org_id = $1) ORDER BY 1, 2, 5`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, c.slug AS check, c.name, c.type, COALESCE(c.group_name, '') AS grp, array_to_string(COALESCE(c.tags, '{}'), ',') AS tags,
              COALESCE(e.name, '') AS env
         FROM checks c JOIN orgs og ON og.id = c.org_id LEFT JOIN environments e ON e.id = c.environment_id
        WHERE ($1::uuid IS NULL OR c.org_id = $1) ORDER BY 1, 2`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, a.name AS agent, COALESCE(a.site, '') AS site, COALESCE(a.provider, '') AS provider, COALESCE(a.region, '') AS region,
              COALESCE(a.location_label, '') AS location, COALESCE(a.version, '') AS version, a.lat, a.lon
         FROM agents a JOIN orgs og ON og.id = a.org_id WHERE NOT a.system AND ($1::uuid IS NULL OR a.org_id = $1) ORDER BY 1, 2`,
      [o],
    ),
    // Real users over the last hour, per site and kind of device: the 75th percentile, as Core Web Vitals are judged.
    db.query(
      `SELECT og.slug AS team, s.name AS site, COALESCE(v.device, 'unknown') AS device, count(*)::float8 AS views, COALESCE(sum(v.errors), 0)::float8 AS errors,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY v.lcp_ms) AS lcp, percentile_cont(0.75) WITHIN GROUP (ORDER BY v.inp_ms) AS inp,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY v.cls) AS cls, percentile_cont(0.75) WITHIN GROUP (ORDER BY v.ttfb_ms) AS ttfb,
              percentile_cont(0.75) WITHIN GROUP (ORDER BY v.fcp_ms) AS fcp, percentile_cont(0.75) WITHIN GROUP (ORDER BY v.load_ms) AS load
         FROM rum_views v JOIN rum_sites s ON s.id = v.site_id JOIN orgs og ON og.id = v.org_id
        WHERE v.ts > now() - interval '1 hour' AND ($1::uuid IS NULL OR v.org_id = $1) GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, e.hostname AS device, COALESCE(e.group_name, '') AS grp, COALESCE(e.os, '') AS os, COALESCE(e.net_type, '') AS net,
              COALESCE(e.isp, '') AS isp, COALESCE(e.version, '') AS version,
              (e.enabled AND e.last_seen > now() - make_interval(secs => ${OFFLINE_AFTER_FACTOR} * ${REPORT_EVERY_SQL})) AS up,
              s.signal_pct, s.rssi, s.gateway_ms, s.gateway_loss, s.dns_ms, s.vpn, s.cpu, s.mem, s.vpn_gateway_ms, s.vpn_gateway_loss
         FROM endpoints e JOIN orgs og ON og.id = e.org_id
         LEFT JOIN LATERAL (SELECT * FROM endpoint_samples x WHERE x.endpoint_id = e.id AND x.ts > now() - interval '1 hour' ORDER BY x.ts DESC LIMIT 1) s ON true
        WHERE ($1::uuid IS NULL OR e.org_id = $1) ORDER BY 1, 2`,
      [o],
    ),
    // What employees' browsers saw of each app in the last hour, across every device.
    db.query(
      `SELECT og.slug AS team, m.domain, sum(m.requests)::float8 AS requests, sum(m.errors)::float8 AS errors, count(DISTINCT m.endpoint_id)::float8 AS devices,
              sum(m.total_p50 * m.requests) / NULLIF(sum(m.requests) FILTER (WHERE m.total_p50 IS NOT NULL), 0) AS total_p50,
              sum(m.ttfb_p50 * m.requests) / NULLIF(sum(m.requests) FILTER (WHERE m.ttfb_p50 IS NOT NULL), 0) AS ttfb_p50
         FROM endpoint_app_minutes m JOIN orgs og ON og.id = m.org_id
        WHERE m.ts > now() - interval '1 hour' AND ($1::uuid IS NULL OR m.org_id = $1) GROUP BY 1, 2 ORDER BY 1, 2`,
      [o],
    ),
    db.query(
      `SELECT og.slug AS team, e.hostname AS device, t.name AS test, r.status, r.duration_ms
         FROM endpoint_tests t JOIN orgs og ON og.id = t.org_id
         JOIN LATERAL (SELECT DISTINCT ON (x.endpoint_id) x.endpoint_id, x.status, x.duration_ms FROM endpoint_results x
                        WHERE x.test_id = t.id AND x.ts > now() - interval '1 hour' ORDER BY x.endpoint_id, x.ts DESC) r ON true
         JOIN endpoints e ON e.id = r.endpoint_id
        WHERE t.enabled AND ($1::uuid IS NULL OR t.org_id = $1) ORDER BY 1, 2, 3`,
      [o],
    ),
  ]);

  const lab = (r: Record<string, unknown>) => ({
    team: String(r.team),
    check: String(r.check),
    type: String(r.type),
    group: String(r.grp ?? ''),
    agent: String(r.agent),
    site: String(r.site ?? ''),
  });

  // Counters and histograms
  const totals = hist.rows.filter((r) => r.measure === 'total');
  const phases = hist.rows.filter((r) => r.measure !== 'total');
  out.family(
    'vantageprobe_check_runs_total',
    'Runs of the check from this agent (on-demand runs and runs in maintenance are not counted).',
    'counter',
  );
  for (const r of totals) out.push('vantageprobe_check_runs_total', lab(r), r.n);
  out.family(
    'vantageprobe_check_failures_total',
    'Runs of the check from this agent that failed (on-demand runs and runs in maintenance are not counted).',
    'counter',
  );
  for (const r of totals) out.push('vantageprobe_check_failures_total', lab(r), r.failed);
  const histogram = (
    name: string,
    rows: typeof hist.rows,
    extra: (r: (typeof rows)[number]) => Record<string, string>,
  ) => {
    for (const r of rows) {
      const l = { ...lab(r), ...extra(r) };
      const cum = cumulative(r.buckets, r.n);
      METRIC_BOUNDS_MS.forEach((b, i) => {
        out.push(`${name}_bucket`, { ...l, le: String(b / 1000) }, cum[i]);
      });
      out.push(`${name}_bucket`, { ...l, le: '+Inf' }, r.n);
      out.push(`${name}_sum`, l, sec(r.sum_ms));
      out.push(`${name}_count`, l, r.n);
    }
  };
  out.family(
    'vantageprobe_check_run_duration_seconds',
    'How long runs of the check from this agent took. Use histogram_quantile() for percentiles over any window.',
    'histogram',
  );
  histogram('vantageprobe_check_run_duration_seconds', totals, () => ({}));
  out.family(
    'vantageprobe_check_phase_duration_seconds',
    'How long each phase of a run took (dns, connect, tls, wait, download, and the stages other kinds of check report).',
    'histogram',
  );
  histogram('vantageprobe_check_phase_duration_seconds', phases, (r) => ({
    phase: String(r.measure),
  }));

  // The latest run's network and page measures
  const gauge = (
    name: string,
    help: string,
    rows: typeof latest.rows,
    get: (r: (typeof rows)[number]) => number | null,
  ) => {
    const pts = rows.map((r) => [r, get(r)] as const).filter(([, v]) => v !== null);
    if (!pts.length) return;
    out.family(name, help, 'gauge');
    for (const [r, v] of pts) out.push(name, lab(r), v as number);
  };
  const L = latest.rows;
  gauge(
    'vantageprobe_check_packet_loss_ratio',
    'Packet loss to the destination in the latest run, 0 to 1.',
    L,
    (r) => (num(r.loss) === null ? null : Number(r.loss) / 100),
  );
  gauge(
    'vantageprobe_check_path_jitter_seconds',
    'Jitter on the network path in the latest run.',
    L,
    (r) => (num(r.jitter) === null ? null : sec(r.jitter)),
  );
  gauge('vantageprobe_check_path_hops', 'Hops to the destination in the latest run.', L, (r) =>
    num(r.hops),
  );
  gauge(
    'vantageprobe_check_proxy_loss_ratio',
    'Packet loss to the proxy in the latest run, 0 to 1.',
    L,
    (r) => (num(r.proxy_loss) === null ? null : Number(r.proxy_loss) / 100),
  );
  gauge(
    'vantageprobe_check_proxy_latency_seconds',
    'Latency to the proxy in the latest run.',
    L,
    (r) => (num(r.proxy_latency) === null ? null : sec(r.proxy_latency)),
  );
  gauge(
    'vantageprobe_check_proxy_jitter_seconds',
    'Jitter to the proxy in the latest run.',
    L,
    (r) => (num(r.proxy_jitter) === null ? null : sec(r.proxy_jitter)),
  );
  const vital = (key: 'lcp' | 'fcp' | 'ttfb' | 'inp', name: string, what: string) =>
    gauge(name, `${what} of the slowest page in the latest run of a browser check.`, L, (r) =>
      num(r[key]) === null ? null : sec(r[key]),
    );
  vital('lcp', 'vantageprobe_check_lcp_seconds', 'Largest Contentful Paint');
  vital('fcp', 'vantageprobe_check_fcp_seconds', 'First Contentful Paint');
  vital('ttfb', 'vantageprobe_check_page_ttfb_seconds', 'Time to first byte');
  vital('inp', 'vantageprobe_check_inp_seconds', 'Interaction to Next Paint');
  gauge(
    'vantageprobe_check_cls',
    'Cumulative Layout Shift of the worst page in the latest run of a browser check.',
    L,
    (r) => num(r.cls),
  );

  // Descriptions, for joins
  out.family(
    'vantageprobe_check_info',
    '1 for every check, labelled with what describes it: its name, group, tags (comma-separated) and environment.',
    'gauge',
  );
  for (const r of checks.rows)
    out.push(
      'vantageprobe_check_info',
      {
        team: r.team,
        check: r.check,
        name: r.name,
        type: r.type,
        group: r.grp,
        tags: r.tags,
        environment: r.env,
      },
      1,
    );
  out.family(
    'vantageprobe_agent_info',
    '1 for every agent, labelled with where it runs: site, cloud provider and region, location and version.',
    'gauge',
  );
  for (const r of agents.rows)
    out.push(
      'vantageprobe_agent_info',
      {
        team: r.team,
        agent: r.agent,
        site: r.site,
        provider: r.provider,
        region: r.region,
        location: r.location,
        version: r.version,
        latitude: r.lat === null ? '' : String(r.lat),
        longitude: r.lon === null ? '' : String(r.lon),
      },
      1,
    );

  // Real users
  if (rum.rows.length) {
    const rl = (r: Record<string, unknown>) => ({
      team: String(r.team),
      site: String(r.site),
      device: String(r.device),
    });
    out.family(
      'vantageprobe_rum_page_views',
      'Page views real users made in the last hour.',
      'gauge',
    );
    for (const r of rum.rows)
      out.push('vantageprobe_rum_page_views', { ...rl(r), window: '1h' }, r.views);
    out.family(
      'vantageprobe_rum_errors',
      'JavaScript errors real users met in the last hour.',
      'gauge',
    );
    for (const r of rum.rows)
      out.push('vantageprobe_rum_errors', { ...rl(r), window: '1h' }, r.errors);
    const p75 = (key: string, name: string, what: string, scale: (v: number) => number) => {
      const pts = rum.rows.filter((r) => num(r[key]) !== null);
      if (!pts.length) return;
      out.family(name, `${what} real users saw in the last hour, 75th percentile.`, 'gauge');
      for (const r of pts)
        out.push(name, { ...rl(r), quantile: '0.75', window: '1h' }, scale(Number(r[key])));
    };
    p75('lcp', 'vantageprobe_rum_lcp_seconds', 'Largest Contentful Paint', sec);
    p75('inp', 'vantageprobe_rum_inp_seconds', 'Interaction to Next Paint', sec);
    p75('ttfb', 'vantageprobe_rum_ttfb_seconds', 'Time to first byte', sec);
    p75('fcp', 'vantageprobe_rum_fcp_seconds', 'First Contentful Paint', sec);
    p75('load', 'vantageprobe_rum_load_seconds', 'Page load time', sec);
    p75('cls', 'vantageprobe_rum_cls', 'Cumulative Layout Shift', (v) => v);
  }

  // Employee devices
  if (devices.rows.length) {
    const dl = (r: Record<string, unknown>) => ({
      team: String(r.team),
      device: String(r.device),
      group: String(r.grp),
    });
    out.family(
      'vantageprobe_device_up',
      '1 if the device checked in within three of its intervals.',
      'gauge',
    );
    for (const r of devices.rows) out.push('vantageprobe_device_up', dl(r), r.up ? 1 : 0);
    out.family(
      'vantageprobe_device_info',
      '1 for every device, labelled with its system, connection and network provider.',
      'gauge',
    );
    for (const r of devices.rows)
      out.push(
        'vantageprobe_device_info',
        { ...dl(r), os: r.os, connection: r.net, isp: r.isp, version: r.version },
        1,
      );
    const dg = (
      name: string,
      help: string,
      get: (r: (typeof devices.rows)[number]) => number | null,
    ) => {
      const pts = devices.rows.map((r) => [r, get(r)] as const).filter(([, v]) => v !== null);
      if (!pts.length) return;
      out.family(name, help, 'gauge');
      for (const [r, v] of pts) out.push(name, dl(r), v as number);
    };
    dg('vantageprobe_device_wifi_signal_ratio', 'Wi-Fi signal quality, 0 to 1.', (r) =>
      num(r.signal_pct) === null ? null : Number(r.signal_pct) / 100,
    );
    dg('vantageprobe_device_wifi_rssi_dbm', 'Wi-Fi signal strength.', (r) => num(r.rssi));
    dg(
      'vantageprobe_device_gateway_latency_seconds',
      'Round trip to the local gateway (router).',
      (r) => (num(r.gateway_ms) === null ? null : sec(r.gateway_ms)),
    );
    dg(
      'vantageprobe_device_gateway_loss_ratio',
      'Packet loss to the local gateway, 0 to 1.',
      (r) => (num(r.gateway_loss) === null ? null : Number(r.gateway_loss) / 100),
    );
    dg(
      'vantageprobe_device_vpn_gateway_latency_seconds',
      'Round trip to the VPN gateway, when on VPN.',
      (r) => (num(r.vpn_gateway_ms) === null ? null : sec(r.vpn_gateway_ms)),
    );
    dg(
      'vantageprobe_device_vpn_gateway_loss_ratio',
      'Packet loss to the VPN gateway, 0 to 1.',
      (r) => (num(r.vpn_gateway_loss) === null ? null : Number(r.vpn_gateway_loss) / 100),
    );
    dg('vantageprobe_device_dns_seconds', 'How long a DNS lookup took.', (r) =>
      num(r.dns_ms) === null ? null : sec(r.dns_ms),
    );
    dg('vantageprobe_device_vpn', '1 when the device is on VPN.', (r) =>
      r.vpn === null ? null : r.vpn ? 1 : 0,
    );
    dg('vantageprobe_device_cpu_ratio', 'CPU in use, 0 to 1.', (r) =>
      num(r.cpu) === null ? null : Number(r.cpu) / 100,
    );
    dg('vantageprobe_device_memory_ratio', 'Memory in use, 0 to 1.', (r) =>
      num(r.mem) === null ? null : Number(r.mem) / 100,
    );
  }
  if (devTests.rows.length) {
    out.family(
      'vantageprobe_device_test_up',
      '1 if the latest run of the endpoint test on the device (last hour) passed.',
      'gauge',
    );
    for (const r of devTests.rows)
      out.push(
        'vantageprobe_device_test_up',
        { team: r.team, device: r.device, test: r.test },
        r.status === 'passed' ? 1 : 0,
      );
  }
  if (apps.rows.length) {
    const al = (r: Record<string, unknown>) => ({
      team: String(r.team),
      app: String(r.domain),
      window: '1h',
    });
    out.family(
      'vantageprobe_app_requests',
      "Requests employees' browsers made to the app in the last hour.",
      'gauge',
    );
    for (const r of apps.rows) out.push('vantageprobe_app_requests', al(r), r.requests);
    out.family('vantageprobe_app_errors', 'Of those, the ones that failed.', 'gauge');
    for (const r of apps.rows) out.push('vantageprobe_app_errors', al(r), r.errors);
    out.family('vantageprobe_app_devices', 'Devices that used the app in the last hour.', 'gauge');
    for (const r of apps.rows) out.push('vantageprobe_app_devices', al(r), r.devices);
    const ag = (key: string, name: string, help: string) => {
      const pts = apps.rows.filter((r) => num(r[key]) !== null);
      if (!pts.length) return;
      out.family(name, help, 'gauge');
      for (const r of pts) out.push(name, al(r), sec(r[key]));
    };
    ag(
      'total_p50',
      'vantageprobe_app_response_seconds',
      "Typical time employees waited for the app's requests: each minute's median, weighted by requests.",
    );
    ag(
      'ttfb_p50',
      'vantageprobe_app_ttfb_seconds',
      "Typical time to first byte of the app's requests: each minute's median, weighted by requests.",
    );
  }
}
