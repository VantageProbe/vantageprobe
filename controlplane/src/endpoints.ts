import { outboundFetch } from './destinations';
import { RateLimiter, limited } from './ratelimit';
import { parseUsage } from './agentusage';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db } from './db';
import { setScopeOrg } from './db';
import type { Deps } from './ingest';
import { HttpError, parseHops } from './ingest';
import { analyzePath } from './netpath';
import { enrichIps, isPrivate } from './ipinfo';

// The address a device is seen from, only when it really is a public one. A device on the same
// network as the control plane (or behind a proxy that hides the client) is seen from a loopback
// or private address, which says nothing about its internet connection.
function publicAddress(ip: string | undefined): string | null {
  if (!ip) return null;
  const v4 = ip.replace(/^::ffff:/i, '');
  return isPrivate(v4) ? null : v4;
}
import { sha256 } from './auth';
import type { Json } from './views';
import { chosenApps, cleanMinutes, saveMinutes } from './endpointapps';
import { deliver, type ChannelKind } from './notify';
import type { FetchLike } from './alerts';

/**
 * Endpoint agents: laptops and desktops. They enroll once with a team token, then check in over
 * HTTPS with samples (Wi-Fi, gateway,
 * DNS, VPN, load) and the results of the tests the team defined. Everything is pulled by the
 * device; nothing connects in.
 */
export const EP_TOKEN_PREFIX = 'ep_';
export const ENROLL_PREFIX = 'enr_';

/** An access point's address, or null when what was sent is not one: it is shown to people and compared, so nothing else is kept. */
export const bssid = (v: unknown): string | null =>
  typeof v === 'string' && /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(v.toLowerCase())
    ? v.toLowerCase()
    : null;

export interface Sample {
  ts?: string;
  net?: { iface?: string; type?: string };
  wifi?: {
    ssid?: string;
    rssi_dbm?: number;
    signal_pct?: number;
    link_mbps?: number;
    channel?: number;
    band?: string;
    bssid?: string;
  };
  gateway?: { ip?: string; probe?: string; rtt_ms?: number; loss_pct?: number };
  dns_ms?: number;
  dns_error?: string;
  vpn?: boolean;
  vpn_iface?: string;
  vpn_gateway?: { ip?: string; probe?: string; rtt_ms?: number; loss_pct?: number };
  cpu_pct?: number;
  mem_pct?: number;
  battery_pct?: number;
  uptime_s?: number;
  adapters?: unknown;
}

export type Domain = 'wifi' | 'local' | 'vpn' | 'dns' | 'device' | null;
export interface Diagnosis {
  domain: Domain;
  text: string | null;
}

/** Where is the problem? The first thing wrong on the way from the person to the internet. */
export function diagnoseSample(s: Sample): Diagnosis {
  const rssi = s.wifi?.rssi_dbm,
    sig = s.wifi?.signal_pct,
    link = s.wifi?.link_mbps;
  const gwLoss = s.gateway?.loss_pct,
    gwMs = s.gateway?.rtt_ms;
  if (s.net?.type === 'none')
    return {
      domain: 'local',
      text: 'No network connection: the device has no route to the internet',
    };
  const wifiWeak =
    s.net?.type === 'wifi' &&
    ((rssi !== undefined && rssi <= -75) || (rssi === undefined && sig !== undefined && sig < 30));
  // Total silence over a TCP probe only proves the gateway ignores TCP (many routers drop what they
  // do not serve), so it is not blamed.
  if (gwLoss !== undefined && gwLoss >= 100 && s.gateway?.probe !== 'tcp')
    return wifiWeak
      ? {
          domain: 'wifi',
          text: `The gateway does not answer and the Wi-Fi signal is weak (${rssi} dBm)`,
        }
      : { domain: 'local', text: 'The local gateway does not answer' };
  if (wifiWeak)
    return {
      domain: 'wifi',
      text: `Weak Wi-Fi signal (${rssi !== undefined ? `${rssi} dBm` : `${sig}%`}${s.wifi?.ssid ? ` on ${s.wifi.ssid}` : ''})`,
    };
  if (s.net?.type === 'wifi' && link !== undefined && link > 0 && link < 20)
    return { domain: 'wifi', text: `Slow Wi-Fi link (${link} Mbit/s)` };
  // A TCP probe that got nothing back cannot tell a dead gateway from one that ignores probes (the
  // virtual gateway on a cloud network does), so 100% over TCP is not blamed on the local network.
  const gwSilentOverTcp = gwLoss !== undefined && gwLoss >= 100 && s.gateway?.probe === 'tcp';
  if (
    (gwLoss !== undefined && gwLoss >= 5 && !gwSilentOverTcp) ||
    (gwMs !== undefined && gwMs >= 60)
  ) {
    return {
      domain: 'local',
      text: `Unstable local network: ${gwMs !== undefined ? `${Math.round(gwMs)} ms to the gateway` : 'gateway latency unknown'}${gwLoss ? `, ${Math.round(gwLoss)}% loss` : ''}`,
    };
  }
  // The tunnel comes before DNS and the apps: their traffic goes through it, so a bad tunnel
  // explains them.
  const vLoss = s.vpn_gateway?.loss_pct,
    vMs = s.vpn_gateway?.rtt_ms;
  if (
    s.vpn &&
    ((vLoss !== undefined && vLoss >= 100 && s.vpn_gateway?.probe !== 'tcp') ||
      (vLoss !== undefined && vLoss >= 5 && vLoss < 100) ||
      (vMs !== undefined && vMs >= 250))
  ) {
    return {
      domain: 'vpn',
      text:
        vLoss !== undefined && vLoss >= 100
          ? 'The VPN gateway does not answer'
          : `Unstable VPN: ${vMs !== undefined ? `${Math.round(vMs)} ms to the VPN gateway` : 'gateway latency unknown'}${vLoss ? `, ${Math.round(vLoss)}% loss` : ''}`,
    };
  }
  if (s.dns_error) return { domain: 'dns', text: 'DNS lookups are failing' };
  if (s.dns_ms !== undefined && s.dns_ms >= 300)
    return { domain: 'dns', text: `Slow DNS (${Math.round(s.dns_ms)} ms)` };
  if (
    (s.cpu_pct !== undefined && s.cpu_pct >= 90) ||
    (s.mem_pct !== undefined && s.mem_pct >= 95)
  ) {
    return {
      domain: 'device',
      text: `The device is under load (${s.cpu_pct !== undefined && s.cpu_pct >= 90 ? `CPU ${Math.round(s.cpu_pct)}%` : `memory ${Math.round(s.mem_pct ?? 0)}%`})`,
    };
  }
  return { domain: null, text: null };
}

/** A failed or slow test is blamed on the local side if the sample taken around it was unhealthy, otherwise it points past the building. */
export function diagnoseResult(status: string, sample: Sample | undefined): Diagnosis {
  if (!sample)
    return {
      domain: null,
      text: status === 'failed' ? 'No device telemetry to compare with' : null,
    };
  const d = diagnoseSample(sample);
  if (d.domain)
    return {
      domain: d.domain,
      text: status === 'failed' ? `Likely this device's own network: ${d.text}` : d.text,
    };
  return status === 'failed'
    ? {
        domain: null,
        text: 'The device and its network look healthy: the problem is the internet path or the service itself',
      }
    : { domain: null, text: null };
}

const num = (v: unknown, lo: number, hi: number): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null;
/** The adapters a device reports, cleaned: at most twelve, each with known fields of bounded size. */
export function cleanAdapters(v: unknown): Json[] | null {
  if (!Array.isArray(v) || !v.length) return null;
  const KINDS = ['wifi', 'ethernet', 'cellular', 'vpn', 'virtual', 'other'];
  return v.slice(0, 12).flatMap((a): Json[] => {
    if (!a || typeof a !== 'object') return [];
    const o = a as Record<string, unknown>;
    const name = str(o.name, 80);
    if (!name) return [];
    const kind = typeof o.kind === 'string' && KINDS.includes(o.kind) ? o.kind : 'other';
    return [
      {
        name,
        desc: str(o.desc, 160),
        kind,
        role: o.role === 'main' || o.role === 'tunnel' ? o.role : null,
        ipv4: (Array.isArray(o.ipv4) ? o.ipv4 : [])
          .slice(0, 4)
          .map((x) => str(x, 45))
          .filter((x): x is string => !!x),
        gateway: str(o.gateway, 45),
        ssid: str(o.ssid, 60),
        signal_pct: num(o.signal_pct, 0, 100),
      },
    ];
  });
}

/** The facts about the machine a device reports: only these, each bounded, nothing that identifies the machine beyond what the person sees on it. */
export function cleanHardware(v: unknown): Json | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: Json = {
    manufacturer: str(o.manufacturer, 60),
    model: str(o.model, 80),
    cpu_model: str(o.cpu_model, 100),
    cpu_cores: num(o.cpu_cores, 1, 1024),
    mem_total_mb: num(o.mem_total_mb, 1, 100_000_000),
    disk_total_gb: num(o.disk_total_gb, 0, 10_000_000),
    disk_free_gb: num(o.disk_free_gb, 0, 10_000_000),
    os_name: str(o.os_name, 80),
    os_build: str(o.os_build, 60),
    domain: str(o.domain, 100),
    joined:
      o.joined === 'domain' || o.joined === 'workgroup' || o.joined === 'cloud' ? o.joined : null,
  };
  return Object.values(out).some((x) => x !== null) ? out : null;
}

const str = (v: unknown, n: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null;

function clampTs(v: unknown): Date {
  const d = typeof v === 'string' ? new Date(v) : new Date();
  const now = Date.now();
  return Number.isNaN(d.getTime()) ||
    d.getTime() < now - 3 * 3600_000 ||
    d.getTime() > now + 300_000
    ? new Date(now)
    : d;
}

const lastFleetEval = new Map<string, number>();

/** When enough devices fail a test at once, tell the channel. Throttled to once a minute per team. */
export async function evaluateFleet(
  db: Db,
  deps: Pick<Deps, 'cfg' | 'fetch' | 'mail'>,
  orgId: string,
  force = false,
): Promise<number> {
  const last = lastFleetEval.get(orgId) ?? 0;
  if (!force && Date.now() - last < 60_000) return 0;
  lastFleetEval.set(orgId, Date.now());
  const tests = (
    await db.query(
      `SELECT t.id, t.name, t.alert_pct, ch.kind, ch.url, ch.sign_secret, ch.org_id AS ch_org FROM endpoint_tests t LEFT JOIN alert_channels ch ON ch.id = t.channel_id AND ch.enabled WHERE t.org_id = $1 AND t.enabled`,
      [orgId],
    )
  ).rows;
  let changed = 0;
  for (const t of tests) {
    const r = (
      await db.query(
        `WITH latest AS (SELECT DISTINCT ON (endpoint_id) endpoint_id, status, domain FROM endpoint_results WHERE test_id = $1 AND ts > now() - interval '15 minutes' ORDER BY endpoint_id, ts DESC)
       SELECT count(*)::int AS devices, count(*) FILTER (WHERE status <> 'passed')::int AS failing,
              (SELECT domain FROM (SELECT domain, count(*) AS c FROM latest WHERE status <> 'passed' AND domain IS NOT NULL GROUP BY domain ORDER BY c DESC LIMIT 1) d) AS top_domain
       FROM latest`,
        [t.id],
      )
    ).rows[0] ?? { devices: 0, failing: 0 };
    if (r.devices < 2) continue;
    const pct = (100 * r.failing) / r.devices;
    const prev =
      (await db.query('SELECT state FROM endpoint_alert_state WHERE test_id = $1', [t.id])).rows[0]
        ?.state ?? 'ok';
    const next =
      prev === 'firing'
        ? pct < t.alert_pct / 2
          ? 'ok'
          : 'firing'
        : pct >= t.alert_pct
          ? 'firing'
          : 'ok';
    if (next === prev) continue;
    await db.query(
      `INSERT INTO endpoint_alert_state (test_id, state) VALUES ($1,$2) ON CONFLICT (test_id) DO UPDATE SET state = $2, since = now()`,
      [t.id, next],
    );
    const where = r.top_domain
      ? ` Most failures point at ${({ wifi: 'Wi-Fi', local: 'the local network', vpn: 'the VPN', dns: 'DNS', device: 'the devices themselves' } as Record<string, string>)[r.top_domain as string]}.`
      : ' The devices and their networks look healthy: this points at the service or the internet path.';
    const message =
      next === 'firing'
        ? `[FIRING] Endpoint test ${t.name}: ${r.failing} of ${r.devices} devices (${Math.round(pct)}%) are failing.${where}`
        : `[RESOLVED] Endpoint test ${t.name}: back to ${r.failing} of ${r.devices} devices failing`;
    let delivered: boolean | null = null,
      error: string | null = null;
    if (t.url && t.kind) {
      const res = await deliver(
        db,
        deps.cfg,
        (deps.fetch ?? outboundFetch) as FetchLike,
        deps.mail,
        { kind: t.kind as ChannelKind, url: t.url, sign_secret: t.sign_secret, org_id: t.ch_org },
        {
          state: next === 'firing' ? 'firing' : 'ok',
          rule: `Endpoint: ${t.name}`,
          check: t.name,
          agent: 'endpoints',
          message,
          dedup: `endpoint:${t.id}`,
          severity: 'warning',
        },
      );
      delivered = res.delivered;
      error = res.error;
    }
    await db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, delivered, delivery_error, org_id) VALUES ($1,$2,'endpoints',$3,$4,$5,$6,$7)`,
      [
        `Endpoint: ${t.name}`,
        t.name,
        next === 'firing' ? 'firing' : 'ok',
        message,
        delivered,
        error,
        orgId,
      ],
    );
    changed++;
  }
  return changed;
}

export function registerEndpointApi(app: FastifyInstance, deps: Deps): void {
  const enrollLimit = new RateLimiter(deps.cfg.agentRatePerMin > 0 ? 30 : 0),
    deviceLimit = new RateLimiter(deps.cfg.agentRatePerMin); // enrollment: 30 a minute per address
  const { db } = deps;
  app.register(
    async (api) => {
      api.setErrorHandler((error: unknown, _req, reply) => {
        const err = error as Error & { statusCode?: number };
        if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
        const status = err.statusCode ?? 500;
        if (status >= 500) console.error(err);
        return reply.code(status).send({ error: status >= 500 ? 'internal error' : err.message });
      });

      // Enrollment: a team's enrollment token turns into a device token. The device token is shown
      // once and only its hash is kept.
      api.post('/enroll', async (req, reply) => {
        if (limited(enrollLimit, `enroll:${req.ip}`, reply)) return reply;
        const b = (req.body ?? {}) as { enroll_token?: string; device?: Record<string, unknown> };
        const tok = String(b.enroll_token ?? '');
        const row = tok.startsWith(ENROLL_PREFIX)
          ? (
              await db.query(
                'SELECT id, org_id FROM endpoint_enroll_tokens WHERE token_hash = $1 AND NOT revoked',
                [sha256(tok)],
              )
            ).rows[0]
          : undefined;
        if (!row)
          return reply.code(401).send({ error: 'enrollment token not recognised or revoked' });
        setScopeOrg(row.org_id);
        const d = b.device ?? {};
        const hostname = str(d.hostname, 120) ?? 'unknown';
        const token = EP_TOKEN_PREFIX + randomBytes(32).toString('base64url');
        const id = (
          await db.query(
            `INSERT INTO endpoints (org_id, hostname, username, os, arch, version, token_hash, enrolled_by, public_ip) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
            [
              row.org_id,
              hostname,
              str(d.username, 120),
              str(d.os, 20),
              str(d.arch, 20),
              str(d.version, 40),
              sha256(token),
              row.id,
              publicAddress(req.ip),
            ],
          )
        ).rows[0].id;
        await db.query('UPDATE endpoint_enroll_tokens SET last_used = now() WHERE id = $1', [
          row.id,
        ]);
        return { device_id: id, token };
      });

      api.post('/checkin', async (req, reply) => {
        const h = req.headers.authorization;
        const token = h?.startsWith('Bearer ') ? h.slice(7).trim() : '';
        const ep = token.startsWith(EP_TOKEN_PREFIX)
          ? (
              await db.query(
                'SELECT id, org_id, enabled, interval_s FROM endpoints WHERE token_hash = $1',
                [sha256(token)],
              )
            ).rows[0]
          : undefined;
        if (!ep) return reply.code(401).send({ error: 'unknown device: enroll again' });
        if (limited(deviceLimit, `device:${ep.id}`, reply)) return reply;
        if (!ep.enabled) return reply.code(403).send({ error: 'this device is disabled' });
        setScopeOrg(ep.org_id);
        const b = (req.body ?? {}) as {
          samples?: Sample[];
          results?: Record<string, unknown>[];
          hardware?: unknown;
          agent_usage?: unknown;
          apps?: unknown;
          power?: { state?: unknown; interval_s?: unknown };
        };
        const samples = (Array.isArray(b.samples) ? b.samples : []).slice(-200);
        const results = (Array.isArray(b.results) ? b.results : []).slice(-600);

        const parsed = samples
          .map((s) => ({ s, ts: clampTs(s.ts), d: diagnoseSample(s) }))
          .sort((a, c) => a.ts.getTime() - c.ts.getTime());
        for (const { s, ts, d } of parsed) {
          await db.query(
            `INSERT INTO endpoint_samples (endpoint_id, org_id, ts, net_type, ssid, rssi, signal_pct, link_mbps, gateway_ms, gateway_loss, dns_ms, dns_error, vpn, cpu, mem, battery, domain, diagnosis, iface, gateway_ip, gateway_probe, wifi_channel, wifi_band, vpn_iface, vpn_gateway_ip, vpn_gateway_ms, vpn_gateway_loss, wifi_bssid)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) ON CONFLICT DO NOTHING`,
            [
              ep.id,
              ep.org_id,
              ts,
              str(s.net?.type, 20),
              str(s.wifi?.ssid, 60),
              num(s.wifi?.rssi_dbm, -120, 0),
              num(s.wifi?.signal_pct, 0, 100),
              num(s.wifi?.link_mbps, 0, 100000),
              num(s.gateway?.rtt_ms, 0, 60000),
              num(s.gateway?.loss_pct, 0, 100),
              num(s.dns_ms, 0, 60000),
              str(s.dns_error, 200),
              typeof s.vpn === 'boolean' ? s.vpn : null,
              num(s.cpu_pct, 0, 100),
              num(s.mem_pct, 0, 100),
              num(s.battery_pct, 0, 100),
              d.domain,
              d.text,
              str(s.net?.iface, 60),
              str(s.gateway?.ip, 60),
              str(s.gateway?.probe, 10),
              num(s.wifi?.channel, 0, 400),
              str(s.wifi?.band, 10),
              str(s.vpn_iface, 60),
              str(s.vpn_gateway?.ip, 60),
              num(s.vpn_gateway?.rtt_ms, 0, 60000),
              num(s.vpn_gateway?.loss_pct, 0, 100),
              bssid(s.wifi?.bssid),
            ],
          );
        }
        const latest = parsed[parsed.length - 1];
        // the newest report that lists adapters says what the device is connected through now
        const adapters =
          [...parsed]
            .reverse()
            .map((p) => cleanAdapters(p.s.adapters))
            .find(Boolean) ?? null;
        const hardware = cleanHardware(b.hardware);
        const usage = parseUsage(b.agent_usage);
        const power = parsePower(b.power, ep.interval_s);
        let asn: number | null = null,
          isp: string | null = null;
        const pub = publicAddress(req.ip);
        if (pub) {
          const info = (await enrichIps(db, [pub], deps.dns)).get(pub);
          asn = info?.asn ?? null;
          isp = info?.org ?? null;
        }
        await db.query(
          `UPDATE endpoints SET last_seen = now(), public_ip = $2, asn = COALESCE($3, asn), isp = COALESCE($4, isp),
           net_type = COALESCE($5, net_type), ssid = CASE WHEN $5 IS NULL THEN ssid ELSE $6 END,
           health = COALESCE($7, health), domain = CASE WHEN $7 IS NULL THEN domain ELSE $8 END, diagnosis = CASE WHEN $7 IS NULL THEN diagnosis ELSE $9 END,
           adapters = COALESCE($10::jsonb, adapters), hardware = COALESCE($11::jsonb, hardware), agent_usage = COALESCE($12::jsonb, agent_usage),
           power = $13, power_interval_s = $14 WHERE id = $1`,
          [
            ep.id,
            pub,
            asn,
            isp,
            str(latest?.s.net?.type, 20),
            str(latest?.s.wifi?.ssid, 60),
            latest ? (latest.d.domain ? 'degraded' : 'ok') : null,
            latest?.d.domain ?? null,
            latest?.d.text ?? null,
            adapters ? JSON.stringify(adapters) : null,
            hardware ? JSON.stringify(hardware) : null,
            usage ? JSON.stringify(usage) : null,
            power?.state ?? null,
            power?.interval_s ?? null,
          ],
        );

        // what the browser extension saw of the apps the team chose; anything about another domain is dropped here, whatever was sent
        const observe = await chosenApps(db, ep.org_id);
        await saveMinutes(db, ep.id, ep.org_id, cleanMinutes(b.apps, observe));

        const tests = (
          await db.query(
            'SELECT id, name, type, target, config, interval_seconds, timeout_seconds FROM endpoint_tests WHERE org_id = $1 AND enabled ORDER BY name',
            [ep.org_id],
          )
        ).rows;
        const known = new Set(tests.map((t) => t.id as string));
        const nearest = (ts: Date) => {
          let best = parsed[0];
          for (const p of parsed) if (p.ts <= ts) best = p;
          return best;
        };
        for (const r of results) {
          const testId = String(r.test_id ?? '');
          if (!known.has(testId)) continue;
          const ts = clampTs(r.ts);
          const status = r.status === 'passed' ? 'passed' : 'failed';
          const near = parsed.length ? nearest(ts) : undefined;
          const dg = diagnoseResult(status, near?.s);
          const hops = await traceOf(deps, r.hops);
          await db.query(
            `INSERT INTO endpoint_results (endpoint_id, test_id, org_id, ts, status, duration_ms, error, steps, net_type, asn, isp, domain, diagnosis, hops) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING`,
            [
              ep.id,
              testId,
              ep.org_id,
              ts,
              status,
              num(r.duration_ms, 0, 3600000),
              str(r.error, 500),
              r.steps && typeof r.steps === 'object' ? JSON.stringify(r.steps) : null,
              str(near?.s.net?.type, 20) ??
                (await db.query('SELECT net_type FROM endpoints WHERE id = $1', [ep.id])).rows[0]
                  ?.net_type,
              asn,
              isp,
              dg.domain,
              dg.text,
              hops,
            ],
          );
        }
        if (results.length)
          await evaluateFleet(db, deps, ep.org_id).catch((e) =>
            console.error('fleet evaluation failed:', (e as Error).message),
          );
        return {
          tests: tests.map((t) => ({
            id: t.id,
            type: t.type,
            target: t.target,
            config: t.config,
            interval_seconds: t.interval_seconds,
            timeout_seconds: t.timeout_seconds,
          })),
          interval_seconds: ep.interval_s,
          dns_probe: deps.cfg.endpointDnsProbe,
          observe,
        };
      });
    },
    { prefix: '/api/v1/endpoint' },
  );
}

export type EnrollToken = {
  id: string;
  name: string;
  created_by: string;
  created_at: string;
  last_used: string | null;
  revoked: boolean;
};
export async function createEnrollToken(
  db: Db,
  orgId: string,
  name: string,
  actor: string,
): Promise<string> {
  const token = ENROLL_PREFIX + randomBytes(24).toString('base64url');
  await db.query(
    'INSERT INTO endpoint_enroll_tokens (org_id, name, token_hash, created_by) VALUES ($1,$2,$3,$4)',
    [orgId, name.slice(0, 60) || 'enrollment', sha256(token), actor],
  );
  return token;
}

export const OFFLINE_AFTER_FACTOR = 3;

/** How often a device reports, as SQL over `endpoints e`: a device saving its battery says it reports less often (up to four times). */
export const REPORT_EVERY_SQL = 'GREATEST(e.interval_s, coalesce(e.power_interval_s, 0))';

export type PowerState = 'ac' | 'battery' | 'low';

/** What the agent says about its power. The stretched interval is held to between the set interval and four times it, so a
 *  device cannot hide being offline by claiming to report once a day. */
export function parsePower(
  v: unknown,
  intervalS: number,
): { state: PowerState; interval_s: number } | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { state?: unknown; interval_s?: unknown };
  if (o.state !== 'ac' && o.state !== 'battery' && o.state !== 'low') return null;
  const n = Number(o.interval_s);
  return {
    state: o.state,
    interval_s: Math.round(
      Math.min(4 * intervalS, Math.max(intervalS, Number.isFinite(n) ? n : intervalS)),
    ),
  };
}
export type FleetRow = {
  id: string;
  hostname: string;
  username: string | null;
  os: string | null;
  net_type: string | null;
  ssid: string | null;
  isp: string | null;
  last_seen: string | null;
  status: 'ok' | 'degraded' | 'offline' | 'new';
  domain: string | null;
  diagnosis: string | null;
  rssi: number | null;
  gateway_ms: number | null;
  dns_ms: number | null;
  cpu: number | null;
  vpn: boolean | null;
  version: string | null;
  group_name: string | null;
  enabled: boolean;
  power: PowerState | null;
  /** How often it reports now: its interval, stretched while it saves its battery. */
  report_every_s: number;
};

/** The fleet with the newest sample of each device. A device that has not checked in for three intervals is offline, whatever it last said. */
export async function fleet(db: Db, orgId: string): Promise<FleetRow[]> {
  const { rows } = await db.query(
    `SELECT e.id, e.hostname, e.username, e.os, e.net_type, e.ssid, e.isp, e.last_seen, e.domain, e.diagnosis, e.health, e.version, e.group_name, e.enabled, e.interval_s, e.power,
            ${REPORT_EVERY_SQL} AS report_every_s,
            s.rssi, s.gateway_ms, s.dns_ms, s.cpu, s.vpn
     FROM endpoints e LEFT JOIN LATERAL (SELECT rssi, gateway_ms, dns_ms, cpu, vpn FROM endpoint_samples WHERE endpoint_id = e.id ORDER BY ts DESC LIMIT 1) s ON true
     WHERE e.org_id = $1 ORDER BY e.hostname`,
    [orgId],
  );
  return rows.map((r) => {
    const age = r.last_seen ? (Date.now() - new Date(r.last_seen).getTime()) / 1000 : Infinity;
    const status = !r.last_seen
      ? 'new'
      : age > OFFLINE_AFTER_FACTOR * r.report_every_s
        ? 'offline'
        : r.health === 'degraded'
          ? 'degraded'
          : 'ok';
    return { ...r, status } as FleetRow;
  });
}

/**
 * The route a device traced to an app, made ready to keep: at most 40 hops, numbers checked, every
 * address given its owner and reverse DNS, and
 * the loss judged the same way a check's path is (loss that stops is router rate-limiting; loss
 * that continues is a fault). Null when none was sent.
 */
export async function traceOf(deps: Deps, raw: unknown): Promise<string | null> {
  if (!Array.isArray(raw) || !raw.length) return null;
  const hops = parseHops(raw.slice(0, 40) as Array<Record<string, unknown>>);
  const info = await enrichIps(
    deps.db,
    hops.filter((h) => h.ip).map((h) => h.ip as string),
    deps.dns,
  );
  for (const h of hops) {
    const i = h.ip ? info.get(h.ip) : undefined;
    h.asn = i?.asn ?? null;
    h.org = i?.org ?? null;
    h.rdns = i?.rdns ?? null;
  }
  const a = analyzePath(hops, 20);
  return JSON.stringify(hops.map((h, i) => ({ ...h, verdict: a.verdicts[i] ?? null })));
}
