import { compareGroups, routesDiffer, type RouteGroup, type StoredHop } from './sitecompare';
import { parseUsage, usageText } from './agentusage';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { typeLabel } from './pages.kit';
import { baseUrlFor } from './config';
import type { User } from './auth';
import { can } from './permissions';
import type { Config } from './config';
import type { Db } from './db';
import fs from 'node:fs';
import path from 'node:path';
import { ichart } from './charts';
import { agentDownloads, extensionDownload } from './downloads';
import { adaptersCard, appsCard, machineFacts, type DeviceApp } from './devicefacts';
import { windowFrom, WINDOW_PRESETS, type DeviceWindow } from './endpointwindow';
import { pathBlock } from './pathview';
import type { HopRow as PathHopRow } from './pathspec';
import { createEnrollToken, fleet, type FleetRow } from './endpoints';
import {
  ago as agoSecs,
  dot,
  fmtMs,
  html,
  layout,
  raw,
  when,
  type Input,
  type Json,
} from './views';
import type {
  AlertChannelRow,
  EndpointEnrollTokenRow,
  EndpointResultRow,
  EndpointRow,
  EndpointSampleRow,
  EndpointTestRow,
} from './dbtypes';
import { param } from './input';
const ago = (ts: string | Date) => agoSecs((Date.now() - new Date(ts).getTime()) / 1000); // views.ago takes seconds

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const admin = (u: User) => can(u, 'endpoints.edit') && !u.groups;
const DOMAIN: Record<string, string> = {
  wifi: 'Wi-Fi',
  local: 'Local network',
  vpn: 'VPN',
  dns: 'DNS',
  device: 'Device',
};
const STATUS_TONE = { ok: 'ok', degraded: 'warn', offline: 'off', new: 'off' } as const;
const TEST_TYPES = ['http', 'tcp', 'dns', 'ping', 'ssl'];
const pct = (n: number, d: number) => (d ? Math.round((1000 * n) / d) / 10 : null);

export function tabs(active: string) {
  const t = (href: string, label: string, key: string) =>
    html`<a href="${href}" class="${active === key ? 'on' : ''}">${label}</a>`;
  return html`<div class="toolbar"><div class="seg">${t('/endpoints', 'Devices', 'devices')}${t('/endpoints/tests', 'App experience', 'tests')}${t('/endpoints/apps', 'Apps people use', 'apps')}${t('/endpoints/enroll', 'Enroll devices', 'enroll')}</div></div>`;
}

const bars = (rssi: number | null) => {
  if (rssi === null) return html`<span class="mut">–</span>`;
  const n = rssi >= -55 ? 4 : rssi >= -67 ? 3 : rssi >= -75 ? 2 : 1;
  return html`<span class="sig" role="img" title="${rssi} dBm" aria-label="Signal ${n} of 4, ${rssi} dBm">${[1, 2, 3, 4].map((i) => html`<i class="${i <= n ? (n <= 1 ? 'bad' : n === 2 ? 'warn' : 'on') : ''}" style="height:${4 + i * 3}px"></i>`)}</span> <span class="mono mut">${rssi}</span>`;
};

const STYLE = html`<style>.sig{display:inline-flex;gap:2px;align-items:flex-end;vertical-align:middle;height:16px}.sig i{width:3px;background:var(--line);border-radius:1px}.sig i.on{background:var(--ok)}.sig i.warn{background:var(--warn)}.sig i.bad{background:var(--bad)}
  .tbar{display:flex;width:120px;height:8px;border-radius:4px;overflow:hidden;gap:1px;vertical-align:middle}.tbar i{display:block;min-width:2px}.tkey{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;color:var(--mut);margin:0 0 8px}.tkey i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px;vertical-align:-1px}.kpis2{display:flex;gap:28px;flex-wrap:wrap;margin:6px 0 16px}.kpis2 b{font-size:22px;font-weight:600}.dom{display:inline-flex;gap:6px;flex-wrap:wrap}</style>`;

/** A time on the local network: under 10 ms keeps a decimal, because a cable to the router answers in a fraction of a millisecond and "0 ms" says nothing. */
const fmtLan = (ms: number): string =>
  Number.isFinite(ms) && ms > 0 && ms < 10 ? `${Math.round(ms * 10) / 10} ms` : fmtMs(ms);

/** The numbers above the fleet list: the median gateway latency, and the share of devices with a weak Wi-Fi signal or a VPN. */
export interface FleetSummary {
  gw_p50: number | null;
  weak_pct: number | null;
  vpn_pct: number | null;
}

export function fleetPage(u: User, d: { rows: FleetRow[]; f: Input; summary: FleetSummary }) {
  const s = d.summary;
  const shown = d.rows.filter(
    (r) =>
      (!d.f.status || r.status === d.f.status) &&
      (!d.f.os || r.os === d.f.os) &&
      (!d.f.net || r.net_type === d.f.net) &&
      (!d.f.domain || r.domain === d.f.domain) &&
      (!d.f.q ||
        `${r.hostname} ${r.username ?? ''}`.toLowerCase().includes(String(d.f.q).toLowerCase())),
  );
  const online = d.rows.filter((r) => r.status === 'ok' || r.status === 'degraded');
  const byDomain = ['wifi', 'local', 'vpn', 'dns', 'device']
    .map(
      (k) => [k, d.rows.filter((r) => r.status === 'degraded' && r.domain === k).length] as const,
    )
    .filter(([, n]) => n);
  const oses = [...new Set(d.rows.map((r) => r.os).filter(Boolean))] as string[];
  const link = (k: string, v: string) =>
    `/endpoints?${new URLSearchParams({ ...(d.f as Record<string, string>), [k]: v }).toString()}`;
  return layout(
    'Endpoints',
    u,
    '/endpoints',
    html`
    <div class="head"><div><h1>Endpoints</h1><div class="sub">What people experience on their own laptops and desktops: Wi-Fi, local network, DNS, VPN, and the apps they use. Every device calls out to this server; nothing connects in.</div></div></div>
    ${tabs('devices')}${STYLE}
    <div class="kpis2"><div><b class="mono">${online.length}</b> / ${d.rows.length}<div class="mut">devices online</div></div>
      <div><b class="mono">${d.rows.filter((r) => r.status === 'degraded').length}</b><div class="mut">with a problem now</div></div>
      <div><b class="mono">${s.gw_p50 === null ? '–' : fmtLan(Number(s.gw_p50))}</b><div class="mut">median gateway latency</div></div>
      <div><b class="mono">${s.weak_pct === null ? '–' : `${s.weak_pct}%`}</b><div class="mut">of Wi-Fi devices on a weak signal</div></div>
      <div><b class="mono">${s.vpn_pct === null ? '–' : `${s.vpn_pct}%`}</b><div class="mut">on a VPN</div></div></div>
    ${byDomain.length ? html`<div class="dom" style="margin-bottom:12px"><span class="mut">Where the problems are:</span>${byDomain.map(([k, n]) => html`<a class="chip warn" href="${link('domain', k)}">${DOMAIN[k]} ${n}</a>`)}</div>` : ''}
    <form method="get" class="toolbar" style="flex-wrap:wrap"><input type="text" name="q" value="${d.f.q ?? ''}" placeholder="Device or person" aria-label="Search devices" style="width:200px">
      <select name="status" aria-label="Status"><option value="">Any status</option>${['ok', 'degraded', 'offline'].map((x) => html`<option value="${x}" ${d.f.status === x ? raw('selected') : ''}>${x === 'ok' ? 'OK' : x.charAt(0).toUpperCase() + x.slice(1)}</option>`)}</select>
      <select name="net" aria-label="Network"><option value="">Any network</option>${['wifi', 'ethernet', 'cellular', 'other', 'none'].map((x) => html`<option value="${x}" ${d.f.net === x ? raw('selected') : ''}>${({ wifi: 'Wi-Fi', ethernet: 'Ethernet' } as Record<string, string>)[x] ?? x.charAt(0).toUpperCase() + x.slice(1)}</option>`)}</select>
      ${oses.length ? html`<select name="os" aria-label="Operating system"><option value="">Any OS</option>${oses.map((x) => html`<option ${d.f.os === x ? raw('selected') : ''}>${x}</option>`)}</select>` : ''}
      <button class="pri">Apply</button>${Object.values(d.f).some(Boolean) ? html`<a class="btn" href="/endpoints">Clear</a>` : ''}</form>
    <div class="card flush">${
      shown.length
        ? html`<table class="tbl"><thead><tr><th style="padding-left:18px">Device</th><th>Network</th><th>Signal</th><th class="n">Gateway</th><th class="n">DNS</th><th>Status</th><th>Seen</th>${admin(u) ? html`<th><span class="sr">Actions</span></th>` : ''}</tr></thead><tbody>
      ${shown.map(
        (
          r,
        ) => html`<tr><td style="padding-left:18px"><a href="/endpoints/${r.id}"><b>${r.hostname}</b></a>${r.enabled ? '' : html` <span class="badge muted">Disabled</span>`}<div class="mut">${r.username ?? ''}${r.username && r.os ? ' · ' : ''}${r.os ?? ''}${r.vpn ? ' · VPN' : ''}</div></td>
        <td>${r.net_type ?? '–'}${r.ssid ? html`<div class="mut">${r.ssid}</div>` : ''}${r.isp ? html`<div class="mut">${r.isp}</div>` : ''}</td><td>${r.net_type === 'wifi' ? bars(r.rssi) : html`<span class="mut">–</span>`}</td>
        <td class="n">${r.gateway_ms === null ? '–' : fmtLan(r.gateway_ms)}</td><td class="n">${r.dns_ms === null ? '–' : fmtLan(r.dns_ms)}</td>
        <td>${dot(STATUS_TONE[r.status])} ${r.status === 'degraded' ? html`<span title="${r.diagnosis ?? ''}">${DOMAIN[r.domain ?? ''] ?? 'problem'}</span><div class="mut" style="max-width:300px">${r.diagnosis ?? ''}</div>` : r.status}</td>
        <td class="mut">${r.last_seen ? ago(r.last_seen) : 'never'}</td>${admin(u) ? html`<td class="r">${!r.enabled || r.status === 'offline' ? html`<form class="inline" method="post" action="/endpoints/${r.id}/delete" data-confirm-title="Delete this device?" data-confirm="Its history is deleted too. It enrolls again as a new device if the agent is still installed." data-confirm-ok="Delete device"><button class="sm dng" title="${r.enabled ? 'Offline devices can be removed from the list' : 'A disabled device can be removed for good'}">Delete</button></form>` : ''}</td>` : ''}</tr>`,
      )}</tbody></table>`
        : html`<div class="empty"><b>${d.rows.length ? 'No devices match' : 'No devices yet'}</b>${d.rows.length ? 'Try a different filter.' : html`Enroll a laptop to see Wi-Fi, local network and app experience. <a href="/endpoints/enroll">How to enroll</a>.`}</div>`
    }</div>`,
  );
}

const STEP_LABEL: Record<string, string> = {
  dns: 'DNS lookup',
  connect: 'TCP connect',
  tls: 'TLS handshake',
  wait: 'Server think time',
  download: 'Download',
};
const STEP_COLOR: Record<string, string> = {
  dns: 'var(--s3)',
  connect: 'var(--s2)',
  tls: 'var(--s4)',
  wait: 'var(--s1)',
  download: 'var(--line)',
};

/** The phases of one request, as the share of the total each took: lookup, connect, handshake, waiting for the server, receiving. */
export function stepBreakdown(
  steps: Record<string, number> | null | undefined,
): Array<[string, number]> {
  if (!steps || typeof steps.total !== 'number' || steps.total <= 0) return [];
  const dns = steps.dns ?? 0,
    connect = steps.connect ?? 0,
    tls = steps.tls ?? 0;
  const ttfb = steps.ttfb ?? null;
  const out: Array<[string, number]> = [
    ['dns', dns],
    ['connect', connect],
    ['tls', tls],
  ];
  if (ttfb !== null) {
    out.push(['wait', Math.max(0, ttfb - dns - connect - tls)]);
    out.push(['download', Math.max(0, steps.total - ttfb)]);
  }
  return out.filter(([, v]) => v > 0);
}
const timingBar = (steps: Record<string, number> | null | undefined, total: number | null) => {
  const parts = stepBreakdown(steps);
  if (!parts.length || !total) return html`<span class="mut">–</span>`;
  const sum = parts.reduce((a, [, v]) => a + v, 0) || 1;
  return html`<span class="tbar" role="img" aria-label="${parts.map(([k, v]) => `${STEP_LABEL[k]} ${v} ms`).join(', ')}" title="${parts.map(([k, v]) => `${STEP_LABEL[k]}: ${v} ms`).join('\n')}">${parts.map(([k, v]) => html`<i style="flex:${Math.max(1, Math.round((100 * v) / sum))};background:${STEP_COLOR[k]}"></i>`)}</span>`;
};

/** On battery the agent reports less often and traces routes only after a failure; say so where the battery is shown. */
function powerNote(power: string | null, everyS: number) {
  if (power === 'battery')
    return html` <span class="mut" title="On battery the agent reports half as often and traces the route to an app only after a failure">on battery · reports every ${every(everyS)}</span>`;
  if (power === 'low')
    return html` <span class="mut" title="Below the low-battery mark the agent reports a quarter as often and does not trace routes">battery low · reports every ${every(everyS)}, no route traces</span>`;
  if (power === 'ac') return html` <span class="mut">plugged in</span>`;
  return '';
}
const every = (s: number) => (s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** The device as its page reads it: its own row, with the status and readings the fleet list works out. */
export type DeviceRow = Omit<EndpointRow, keyof FleetRow> & FleetRow;

/** The newest reading of the connection, for the facts beside the charts. */
/** A move from one access point to another on the same network. */
export interface Roam {
  ts: Date;
  ssid: string | null;
  was: string;
  now: string;
  was_ch: number | null;
  ch: number | null;
  was_band: string | null;
  band: string | null;
  was_rssi: number | null;
  rssi: number | null;
}

/** How a roam went: a move to a stronger signal is good; one to a weaker one means the device held on to the old access point too long, or the new one is poor. */
export function roamVerdict(r: Pick<Roam, 'was_rssi' | 'rssi'>): string {
  if (r.was_rssi === null || r.rssi === null) return '';
  const d = r.rssi - r.was_rssi;
  return d >= 5 ? `signal up ${d} dB` : d <= -5 ? `signal down ${-d} dB` : 'about the same signal';
}

/** Roams that came in a burst: the device going back and forth between two access points, which feels like a connection that keeps dropping. */
export function flapping(
  roams: Pick<Roam, 'ts' | 'was' | 'now'>[],
  minutes = 10,
  count = 4,
): boolean {
  const t = roams.map((r) => new Date(r.ts).getTime()).sort((a, b) => a - b);
  for (let i = 0; i + count - 1 < t.length; i++)
    if (t[i + count - 1] - t[i] <= minutes * 60_000) return true;
  return false;
}

const apLabel = (b: string, ch: number | null, band: string | null) =>
  html`<span class="mono">${b}</span>${band || ch ? html`<div class="mut">${[band, ch ? `channel ${ch}` : ''].filter(Boolean).join(' · ')}</div>` : ''}`;

export function roamsCard(roams: Roam[] | undefined) {
  if (!roams?.length) return html``;
  return html`<h2>Access point changes</h2>${flapping(roams) ? html`<div class="banner bad" role="status"><b>Moving back and forth</b><span class="mut">This device changed access point ${roams.length >= 4 ? 'four or more times' : 'repeatedly'} within ten minutes. That feels like a connection that keeps dropping; look at the signal where the two access points overlap.</span></div>` : ''}<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">When</th><th>Network</th><th>From</th><th>To</th><th>Signal</th></tr></thead><tbody>${roams.map((r) => html`<tr><td style="padding-left:18px">${when(r.ts)}</td><td>${r.ssid ?? '–'}</td><td>${apLabel(r.was, r.was_ch, r.was_band)}</td><td>${apLabel(r.now, r.ch, r.band)}</td><td>${r.was_rssi !== null && r.rssi !== null ? `${r.was_rssi} → ${r.rssi} dBm` : '–'}<div class="mut">${roamVerdict(r)}</div></td></tr>`)}</tbody></table></div>`;
}

export type LatestSample = Pick<
  EndpointSampleRow,
  | 'net_type'
  | 'iface'
  | 'gateway_ip'
  | 'gateway_probe'
  | 'rssi'
  | 'link_mbps'
  | 'wifi_channel'
  | 'wifi_band'
  | 'wifi_bssid'
  | 'mem'
  | 'battery'
  | 'vpn_iface'
  | 'vpn_gateway_ip'
  | 'vpn_gateway_ms'
  | 'vpn_gateway_loss'
>;

/** The last trace of the route to one app test's target. */
export interface DevicePath {
  name: string;
  target: string;
  ts: Date;
  hops: PathHopRow[];
}

/** One app test result on the device, with the name of the test. */
export type DeviceResult = Pick<
  EndpointResultRow,
  'ts' | 'status' | 'duration_ms' | 'error' | 'diagnosis' | 'steps'
> & { test: string };

/** A moment the diagnosis named a new problem. */
export type DeviceIssue = Pick<EndpointSampleRow, 'ts' | 'domain' | 'diagnosis'>;

const PRESET_LABEL: Record<string, string> = {
  '1h': '1 hour',
  '6h': '6 hours',
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};

/** The controls for the stretch of time the charts show. Every one is a plain link, so the page works without scripts; the script swaps the charts in place. */
function rangeBar(id: string, w: DeviceWindow) {
  const span = w.to - w.from;
  const link = (q: string) => `/endpoints/${id}?${q}`;
  const shifted = (dir: -1 | 1) =>
    link(`from=${Math.round(w.from + dir * span)}&to=${Math.round(w.to + dir * span)}`);
  const atNow = Date.now() - w.to < 3 * 60e3;
  return html`<div class="epv-range" data-device="${id}" data-from="${w.from}" data-to="${w.to}" data-preset="${w.preset}">
    <div class="seg">${Object.keys(WINDOW_PRESETS).map((r) => html`<a href="${link(`range=${r}`)}" data-range="${r}" class="${w.preset === r ? 'on' : ''}">${PRESET_LABEL[r]}</a>`)}</div>
    <span class="epv-shift"><a class="btn sm" href="${shifted(-1)}" data-shift="-1" title="Show the stretch of time before this one">&larr; Earlier</a>${atNow ? '' : html` <a class="btn sm" href="${shifted(1)}" data-shift="1" title="Show the stretch of time after this one">Later &rarr;</a>`}</span>
    <span class="epv-window mut"></span>
    <span class="mut epv-tip">Drag across a chart to zoom in on that time.</span>
    <a class="btn sm" href="${link('range=24h')}" data-reset ${w.preset === '24h' ? 'hidden' : ''}>Back to the last 24 hours</a>
  </div>`;
}

export function devicePage(
  u: User,
  d: {
    e: DeviceRow;
    w: DeviceWindow;
    epv: Json;
    paths?: DevicePath[];
    results: DeviceResult[];
    issues: DeviceIssue[];
    latest?: LatestSample | null;
    netChanges?: { ts: Date; was: string; now: string }[];
    roams?: Roam[];
    apps?: DeviceApp[];
  },
) {
  const e = d.e;
  const stat = e.status as keyof typeof STATUS_TONE;
  return layout(
    e.hostname,
    u,
    '/endpoints',
    html`
    <div class="head"><div><div class="sp" style="gap:12px">${dot(STATUS_TONE[stat])}<h1>${e.hostname}</h1><span class="chip">${e.status}</span>${e.vpn ? html`<span class="chip">VPN</span>` : ''}${e.enabled ? '' : html`<span class="badge muted">Disabled</span>`}</div>
      <div class="sub">${e.username ? `${e.username} · ` : ''}${e.os ?? ''} ${e.arch ?? ''} · agent ${e.version ?? '?'} · last seen ${e.last_seen ? ago(e.last_seen) : 'never'}</div></div>
      <div class="right">${admin(u) ? html`<form class="inline" method="post" action="/endpoints/${e.id}/toggle"><button class="sm">${e.enabled ? 'Disable' : 'Enable'}</button></form> <form class="inline" method="post" action="/endpoints/${e.id}/delete" data-confirm-title="Remove this device?" data-confirm="Its history is removed too." data-confirm-ok="Remove device"><button class="sm dng">Remove</button></form>` : ''}</div></div>
    ${STYLE}${e.diagnosis ? html`<div class="banner ${e.status === 'degraded' ? 'bad' : 'ok'}">${dot(e.status === 'degraded' ? 'bad' : 'ok')}<b>${DOMAIN[e.domain ?? ''] ?? 'Problem'}:</b> ${e.diagnosis}</div>` : e.status === 'ok' ? html`<div class="banner ok">${dot('ok')}<b>Everything on this device and its network looks healthy</b></div>` : ''}
    <div class="card"><div class="facts"><div><span>Network</span>${e.net_type ?? '–'}${e.ssid ? ` · ${e.ssid}` : ''}</div><div><span>Internet provider</span>${e.isp ?? '–'}${e.asn ? ` (AS${e.asn})` : ''}</div><div><span>Public address</span>${e.public_ip ?? '–'}</div><div><span>Enrolled</span>${when(e.created_at)}</div>
      ${machineFacts(e.hardware).map(([k, v]) => html`<div><span>${k}</span>${v}</div>`)}
      ${((au) => (au ? html`<div><span>Agent uses</span>${usageText(au)}</div>` : ''))(parseUsage(e.agent_usage))}
      ${
        d.latest
          ? html`${d.latest.iface ? html`<div><span>Connected through</span>${d.latest.iface}${d.latest.net_type ? ` (${d.latest.net_type === 'none' ? 'no connection' : d.latest.net_type})` : ''}</div>` : ''}
        ${d.latest.gateway_ip ? html`<div><span>Gateway</span><span class="mono">${d.latest.gateway_ip}</span>${d.latest.gateway_probe === 'tcp' ? html` <span class="mut" title="This device does not let the agent send pings, so the gateway is timed with a TCP connection instead">timed over TCP</span>` : ''}</div>` : ''}
        ${d.latest.net_type === 'wifi' && d.latest.rssi !== null ? html`<div><span>Wi-Fi link</span>${d.latest.rssi} dBm${d.latest.wifi_band ? ` · ${d.latest.wifi_band}` : ''}${d.latest.wifi_channel ? ` · channel ${d.latest.wifi_channel}` : ''}${d.latest.link_mbps ? ` · ${Math.round(d.latest.link_mbps)} Mbit/s` : ''}${d.latest.wifi_bssid ? html` · access point <span class="mono">${d.latest.wifi_bssid}</span>` : ''}</div>` : ''}
        ${d.latest.vpn_iface ? html`<div><span>VPN</span>${d.latest.vpn_iface}${d.latest.vpn_gateway_ip ? html` · gateway <span class="mono">${d.latest.vpn_gateway_ip}</span>${d.latest.vpn_gateway_ms !== null ? ` · ${fmtLan(Number(d.latest.vpn_gateway_ms))}` : ''}${d.latest.vpn_gateway_loss ? ` · ${Math.round(Number(d.latest.vpn_gateway_loss))}% loss` : ''}` : html` <span class="mut">(a split tunnel: no gateway to time)</span>`}</div>` : ''}
        ${d.latest.mem !== null ? html`<div><span>Memory in use</span>${Math.round(Number(d.latest.mem))}%</div>` : ''}${d.latest.battery !== null ? html`<div><span>Battery</span>${Math.round(Number(d.latest.battery))}%${powerNote(e.power, e.report_every_s)}</div>` : ''}`
          : ''
      }</div></div>
    ${adaptersCard(e.adapters)}
    <h2>How this device is doing</h2>
    ${rangeBar(e.id, d.w)}
    ${
      (d.epv.samples as unknown[]).length
        ? html`<div class="card epv" data-device="${e.id}" data-spec="${JSON.stringify({ hostname: d.epv.hostname, os: d.epv.os, binMs: d.epv.binMs, samples: d.epv.samples, results: d.epv.results, lanes: d.epv.lanes })}">
      <p class="mut" style="margin:0 0 8px;font-size:12.5px">Every measurement on one timeline. Move along it (or use the arrow keys) and every line shows its value at that moment; the picture underneath follows. Click to hold a moment.</p>
      <div class="ln-host"></div>
      <div class="epv-now">
        <h3 class="epv-nowhead">At <span class="epv-when">right now</span></h3>
        <div class="pr-host"></div>
      </div></div>`
        : html`<div class="card empty"><b>No telemetry in this range yet</b>The device reports every minute while it is on.</div>`
    }
    ${appsCard(d.apps)}
    ${(d.paths ?? []).map(
      (
        p,
      ) => html`<h2>The route to ${p.name} <span class="mut" style="font-weight:400;font-size:13px;margin-left:8px">traced ${ago(p.ts)}</span></h2>
      <div class="card">${pathBlock(
        p.hops,
        e.hostname,
        (() => {
          try {
            return new URL(String(p.target)).hostname;
          } catch {
            return String(p.target).replace(/:\d+$/, '');
          }
        })(),
      )}</div>`,
    )}
    ${roamsCard(d.roams)}
    ${d.netChanges?.length ? html`<h2>Network changes</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">When</th><th>Was</th><th>Now</th></tr></thead><tbody>${d.netChanges.map((x) => html`<tr><td style="padding-left:18px">${when(x.ts)}</td><td>${x.was}</td><td><b>${x.now}</b></td></tr>`)}</tbody></table></div>` : ''}
    ${d.issues.length ? html`<h2>Problems seen</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">When</th><th>Where</th><th>What</th></tr></thead><tbody>${d.issues.map((i) => html`<tr><td style="padding-left:18px">${when(i.ts)}</td><td>${DOMAIN[i.domain ?? ''] ?? i.domain}</td><td>${i.diagnosis}</td></tr>`)}</tbody></table></div>` : ''}
    <h2>Recent app tests</h2>${d.results.length ? html`<p class="mut" style="margin:0 0 8px">Time is how long the whole request took from this device: looking up the name, connecting, the TLS handshake, waiting for the server and receiving the answer. The bar shows where it went.</p><div class="tkey">${Object.keys(STEP_LABEL).map((k) => html`<span><i style="background:${STEP_COLOR[k]}"></i>${STEP_LABEL[k]}</span>`)}</div><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">When</th><th>Test</th><th>Result</th><th class="n">Time</th><th>Where it went</th><th>Why</th></tr></thead><tbody>${d.results.map((r) => html`<tr><td style="padding-left:18px">${when(r.ts)}</td><td>${r.test}</td><td>${dot(r.status === 'passed' ? 'ok' : 'bad')} ${r.status === 'passed' ? 'passed' : (r.error ?? 'failed')}</td><td class="n">${r.duration_ms === null ? '–' : fmtMs(r.duration_ms)}</td><td>${timingBar(r.steps, r.duration_ms)}</td><td class="mut">${r.diagnosis ?? ''}</td></tr>`)}</tbody></table></div>` : html`<div class="card empty"><b>No test results yet</b>Add tests under App experience.</div>`}`,
  );
}

/** What a test measured on every device over the last day. */
export interface TestStats {
  devices: number;
  success: number | null;
  p50: number | null;
  p95: number | null;
}

/** An app test with whether it is firing and how it did over the last day. */
export type TestListRow = EndpointTestRow & { firing: boolean | null } & TestStats;

export function testsPage(
  u: User,
  d: {
    tests: TestListRow[];
    channels: Pick<AlertChannelRow, 'id' | 'name'>[];
    flash?: string;
    ok?: string;
  },
) {
  return layout(
    'App experience',
    u,
    '/endpoints',
    html`
    <div class="head"><div><h1>App experience</h1><div class="sub">The sites and services your people use, tested from every enrolled device, so you can tell a bad Wi-Fi from a bad service.</div></div></div>
    ${tabs('tests')}${STYLE}${d.flash ? html`<div class="err" role="alert">${d.flash}</div>` : ''}${d.ok ? html`<div class="note" role="status">${d.ok}</div>` : ''}
    ${
      d.tests.length
        ? html`<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Test</th><th>Target</th><th class="n">Devices</th><th class="n">Success (24 h)</th><th class="n">Median</th><th class="n">95th pct</th><th>State</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
      ${d.tests.map(
        (
          t,
        ) => html`<tr><td style="padding-left:18px"><a href="/endpoints/tests/${t.id}"><b>${t.name}</b></a> <span class="chip">${typeLabel(t.type)}</span>${t.enabled ? '' : html` <span class="badge muted">Off</span>`}</td><td class="mono">${t.target}</td>
        <td class="n">${t.devices}</td><td class="n">${t.success === null ? '–' : `${t.success}%`}</td><td class="n">${t.p50 === null ? '–' : fmtMs(Number(t.p50))}</td><td class="n">${t.p95 === null ? '–' : fmtMs(Number(t.p95))}</td>
        <td>${t.firing ? html`<span class="badge bad">Alerting</span>` : t.success !== null && t.success < 90 ? html`<span class="badge warn">Degraded</span>` : html`<span class="mut">ok</span>`}</td>
        <td>${admin(u) ? html`<form class="inline" method="post" action="/endpoints/tests/${t.id}/toggle"><button class="sm">${t.enabled ? 'Pause' : 'Resume'}</button></form> <form class="inline" method="post" action="/endpoints/tests/${t.id}/delete"><button class="sm dng">Delete</button></form>` : ''}</td></tr>`,
      )}</tbody></table></div>`
        : html`<div class="card empty"><b>No tests yet</b>Add the address of an app people depend on, such as your intranet or a SaaS login page. Enrolled devices pick it up within a minute.</div>`
    }
    ${
      admin(u)
        ? html`<div class="card"><h2>Add a test</h2><form method="post" action="/endpoints/tests"><div class="row"><div><label>Name</label><input type="text" name="name" required maxlength="60" placeholder="Intranet"></div>
      <div><label>Type</label><select name="type">${TEST_TYPES.map((t) => html`<option value="${t}">${typeLabel(t)}</option>`)}</select></div></div>
      <div class="row"><div><label>Target <small>(http: URL · tcp: host:port · dns: name · ping: host · ssl: host)</small></label><input type="text" name="target" required placeholder="https://intranet.example.com/"></div>
      <div><label>Run every <small>(seconds, 30 or more)</small></label><input type="number" name="interval_seconds" value="300" min="30" max="86400"></div></div>
      <div class="row"><div><label>Alert when this share of devices fails <small>(%)</small></label><input type="number" name="alert_pct" value="30" min="1" max="100"></div>
      <div><label>Alert to</label><select name="channel_id"><option value="">Nobody</option>${d.channels.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select></div></div>
      <p><button class="pri">Add test</button></p></form></div>`
        : ''
    }`,
  );
}

/** How a test did for one kind of device or network over the last day. */
export type TestBreakdown = TestStats & { k: string | null };

/** A device whose latest run of a test did not pass. */
export type FailingDevice = Pick<
  EndpointResultRow,
  'endpoint_id' | 'net_type' | 'error' | 'diagnosis' | 'ts' | 'status'
> & {
  hostname: string;
};

/** Where each group's devices go on the way to the app, one line per route, so a group that goes another way stands out. */
export function routesCard(groups: RouteGroup[] | undefined) {
  if (!groups?.length || groups.length + groups.filter((g) => g.routes.length > 1).length < 2)
    return html``;
  return html`<h2>How each group reaches it</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Group</th><th>Route (networks crossed)</th><th class="n">Devices</th><th class="n">Time</th></tr></thead><tbody>${groups.flatMap(
    (g) =>
      g.routes.map(
        (r, i) =>
          html`<tr><td style="padding-left:18px">${i === 0 ? g.group : ''}</td><td>${r.networks.join(' → ')}</td><td class="n">${r.devices}</td><td class="n">${r.ms === null ? '–' : `${Math.round(r.ms)} ms`}</td></tr>`,
      ),
  )}</tbody></table></div>${routesDiffer(groups) ? html`<p class="mut">The groups do not all go the same way. A route that crosses an extra network, or one that is much slower, is where to look.</p>` : ''}`;
}

export function testDetailPage(
  u: User,
  d: {
    t: EndpointTestRow & { firing: boolean | null };
    byNet: TestBreakdown[];
    byIsp: TestBreakdown[];
    byOs: TestBreakdown[];
    routes?: RouteGroup[];
    byDomain: { domain: string | null; n: number }[];
    failing: FailingDevice[];
    series: [number, number | null][];
    okSeries: [number, number | null][];
  },
) {
  const t = d.t;
  const table = (title: string, rows: TestBreakdown[], label: (r: TestBreakdown) => string) =>
    rows.length
      ? html`<h2>${title}</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">${title.replace('By ', '')}</th><th class="n">Devices</th><th class="n">Success</th><th class="n">Median</th><th class="n">95th pct</th></tr></thead><tbody>
    ${rows.map((r) => html`<tr><td style="padding-left:18px">${label(r)}</td><td class="n">${r.devices}</td><td class="n">${dot(Number(r.success) >= 95 ? 'ok' : Number(r.success) >= 80 ? 'warn' : 'bad')} ${r.success}%</td><td class="n">${r.p50 === null ? '–' : fmtMs(Number(r.p50))}</td><td class="n">${r.p95 === null ? '–' : fmtMs(Number(r.p95))}</td></tr>`)}</tbody></table></div>`
      : '';
  return layout(
    t.name,
    u,
    '/endpoints',
    html`
    <div class="head"><div><div class="sp" style="gap:12px"><h1>${t.name}</h1><span class="chip">${typeLabel(t.type)}</span>${t.firing ? html`<span class="badge bad">Alerting</span>` : ''}</div><div class="sub mono">${t.target} · every ${t.interval_seconds}s · alerts at ${t.alert_pct}% of devices</div></div><div class="right"><a class="btn" href="/endpoints/tests">Back</a></div></div>
    ${STYLE}<div class="two"><div>${d.series.filter((p) => p[1] !== null).length >= 2 ? ichart({ noLink: true, unit: 'ms', label: 'Median response time across devices (last 24 h)', height: 170, series: [{ id: 'm', label: 'Median', color: 'var(--ink)', width: 2, points: d.series }] }, html`<div class="empty"><b>No data</b></div>`) : html`<div class="empty"><b>Response time</b>Not enough data yet.</div>`}</div>
      <div>${d.okSeries.filter((p) => p[1] !== null).length >= 2 ? ichart({ noLink: true, unit: 'pct', label: 'Share of devices passing (last 24 h)', height: 170, series: [{ id: 'ok', label: 'Passing', color: 'var(--ok)', width: 2, area: true, points: d.okSeries }] }, html`<div class="empty"><b>No data</b></div>`) : html`<div class="empty"><b>Success</b>Not enough data yet.</div>`}</div></div>
    ${d.byDomain.length ? html`<h2>Why it failed (last 24 h)</h2><div class="card"><div class="dom">${d.byDomain.map((r) => html`<span class="chip warn">${DOMAIN[r.domain ?? ''] ?? 'The service or the internet path'}: ${r.n}</span>`)}</div><p class="mut" style="margin:8px 0 0">A failure is blamed on a device's own network when its Wi-Fi, gateway, DNS or load looked unhealthy around the time. Otherwise it points past the building.</p></div>` : ''}
    ${table('By network', d.byNet, (r) => String(r.k ?? 'unknown'))}${table('By internet provider', d.byIsp, (r) => String(r.k ?? 'unknown'))}${table('By operating system', d.byOs, (r) => String(r.k ?? 'unknown'))}
    ${routesCard(d.routes)}
    ${d.failing.length ? html`<h2>Failing now</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Device</th><th>Network</th><th>Error</th><th>Why</th><th>When</th></tr></thead><tbody>${d.failing.map((r) => html`<tr><td style="padding-left:18px"><a href="/endpoints/${r.endpoint_id}">${r.hostname}</a></td><td>${r.net_type ?? '–'}</td><td>${r.error ?? 'failed'}</td><td class="mut">${r.diagnosis ?? ''}</td><td class="mut">${ago(r.ts)}</td></tr>`)}</tbody></table></div>` : ''}`,
  );
}

/** An enrolment token and how many devices came in through it. */
export type EnrollTokenRow = Pick<
  EndpointEnrollTokenRow,
  'id' | 'name' | 'created_by' | 'created_at' | 'last_used' | 'revoked'
> & { devices: number };

export function enrollPage(
  u: User,
  d: {
    tokens: EnrollTokenRow[];
    base: string;
    fresh?: string;
    flash?: string;
    releaseBase: string;
    baseNote?: string;
  },
) {
  const https = d.base.startsWith('https://');
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const cmd = (tok: string) => ({
    // One line that downloads the installer from this server, enrolls the device and starts the
    // agent at every sign-in.
    win: `$f = "$env:TEMP\\vantageprobe-install.ps1"; irm ${q(`${d.base}/install/endpoint.ps1`)} -OutFile $f; powershell -ExecutionPolicy Bypass -File $f -ControlUrl ${q(d.base)} -EnrollToken ${q(tok)}${https ? '' : ' -AllowHttp'}`,
    unix: `curl -fsSL '${d.base}/install/endpoint.sh' | CONTROL_URL='${d.base}' ENROLL_TOKEN='${tok}'${https ? '' : ' ALLOW_HTTP=1'} sh`,
    manual: `vantageprobe-agent endpoint --control-url ${d.base} --enroll-token ${tok}`,
  });
  const pre = (s: string) =>
    html`<pre class="mono" data-copy="to clipboard" style="user-select:all;white-space:pre-wrap;word-break:break-all">${s}</pre>`;
  return layout(
    'Enroll devices',
    u,
    '/endpoints',
    html`
    <div class="head"><div><h1>Enroll devices</h1><div class="sub">Install the agent on a laptop with one command. It enrolls once with a team token, keeps its own device token, and then only calls out.</div></div></div>
    ${tabs('enroll')}${d.flash ? html`<div class="err" role="alert">${d.flash}</div>` : ''}
    <div class="note" role="status">Devices will be told to reach this server at <b class="mono">${d.base}</b>.${d.baseNote ? ` ${d.baseNote}` : ''}${https ? '' : ' It is not https, so the commands below allow plain http. Use https for anything beyond a lab.'}</div>
    ${
      d.fresh
        ? html`<div class="card"><h2>New enrollment token</h2><p>Copy it now. It is shown once; only a fingerprint is kept.</p>${pre(d.fresh)}
      <h3>Windows</h3><p class="mut">Run in PowerShell as administrator. It downloads the agent (checksum verified), enrolls the device and starts it at every sign-in.</p>${pre(cmd(d.fresh).win)}
      <h3>macOS and Linux</h3>${pre(cmd(d.fresh).unix)}
      <h3>Manual</h3><p class="mut">With the program already on the machine (download it below), this runs it in the foreground.</p>${pre(cmd(d.fresh).manual)}
      <p class="mut">Removal: <span class="mono">install-windows.ps1 -Uninstall</span> or <span class="mono">sh install.sh --uninstall</span>. Service files for fleet tools (Intune, Jamf, Ansible) are in <span class="mono">deploy/endpoint/</span>.</p></div>`
        : ''
    }
    <div class="card"><h2>Download the agent</h2><p class="mut">The same program the commands above install. Use these when you would rather hand a file to a person or a fleet tool; run it with <span class="mono">vantageprobe-agent endpoint --control-url ${d.base} --enroll-token &lt;token&gt;</span>.</p>${agentDownloads(d.releaseBase)}
      <h3>Browser extension</h3><p class="mut">Optional. It measures how the apps you chose feel in the person's own browser, only for the domains they allow.</p>${extensionDownload(d.releaseBase, 'appExperience')}</div>
    <div class="card"><h2>Enrollment tokens</h2>${
      d.tokens.length
        ? html`<table class="tbl"><thead><tr><th>Name</th><th>Created</th><th>Last used</th><th class="n">Devices</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
      ${d.tokens.map(
        (
          t,
        ) => html`<tr><td>${t.name}${t.revoked ? html` <span class="badge muted">Revoked</span>` : ''}</td><td>${when(t.created_at)} <span class="mut">by ${t.created_by}</span></td><td>${t.last_used ? when(t.last_used) : html`<span class="mut">never</span>`}</td><td class="n">${t.devices}</td>
        <td>${admin(u) && !t.revoked ? html`<form class="inline" method="post" action="/endpoints/enroll/${t.id}/revoke"><button class="sm dng" title="Stops new devices enrolling with it. Devices already enrolled keep working.">Revoke</button></form>` : ''}${admin(u) && t.revoked ? html`<form class="inline" method="post" action="/endpoints/enroll/${t.id}/delete" data-confirm-title="Remove this token?" data-confirm="Devices that enrolled with it keep working." data-confirm-ok="Remove token"><button class="sm dng" title="Removes the revoked token from this list. Devices that enrolled with it keep working.">Delete</button></form>` : ''}</td></tr>`,
      )}</tbody></table>`
        : html`<p class="mut">No tokens yet.</p>`
    }
      ${admin(u) ? html`<form method="post" action="/endpoints/enroll" class="inl" style="margin-top:12px"><input type="text" name="name" placeholder="Name, e.g. Laptop rollout" maxlength="60" style="width:240px"> <button class="pri">Create token</button></form>` : ''}</div>
    <div class="card"><h2>What a device reports</h2><p class="mut">Which connection it uses (Wi-Fi or cable) and its gateway; for Wi-Fi the signal, channel and link speed; the gateway's latency and loss; DNS lookup time; whether a VPN interface is up; CPU and memory load; battery; the results of your app tests. The control plane adds the public address and internet provider it sees. Not collected: browsing history, files, screenshots, running programs or other networks nearby. Set <span class="mono">ENDPOINT_REPORT_USER=false</span> on a device to leave the sign-in name out.</p></div>`,
  );
}

export function registerEndpointPages(
  ui: FastifyInstance,
  db: Db,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const base = (req: FastifyRequest) => baseUrlFor(cfg, req);
  const baseNote = (req: FastifyRequest) =>
    cfg.publicUrl && base(req) !== cfg.publicUrl
      ? `PUBLIC_URL is ${cfg.publicUrl}, which other machines cannot use, so the address you opened this page with is used instead. Set PUBLIC_URL to the address devices should use to make this permanent.`
      : '';

  // The installer scripts, served by the control plane itself so one command is enough on a new
  // laptop. They hold no secret:
  // the control address and enrollment token are arguments to them.
  const installerDir = [
    path.resolve(__dirname, '..', '..', 'installers'),
    path.resolve(__dirname, '..', '..', '..', 'deploy', 'endpoint'),
  ].find((d) => fs.existsSync(path.join(d, 'install.sh')));
  // The seccomp profile the agent container runs under so Chromium keeps its sandbox: the docker
  // run command on the Add agent page downloads it from here.
  const seccompFile = [
    path.join(installerDir ?? '', 'agent-seccomp.json'),
    path.resolve(__dirname, '..', '..', '..', 'deploy', 'agent-seccomp.json'),
  ].find((f) => fs.existsSync(f));
  for (const [route, file, type] of [
    ['/install/endpoint.ps1', 'install-windows.ps1', 'text/plain; charset=utf-8'],
    ['/install/endpoint.sh', 'install.sh', 'text/x-shellscript; charset=utf-8'],
    ['/install/agent-seccomp.json', '', 'application/json'],
  ] as const) {
    ui.get(route, async (_req, reply) => {
      const f = file ? installerDir && path.join(installerDir, file) : seccompFile;
      if (!f) return reply.code(404).send('This file is not part of this build');
      return reply
        .header('content-type', type)
        .header('cache-control', 'no-cache')
        .send(fs.readFileSync(f));
    });
  }
  const stats = (
    alias: string,
  ) => `count(DISTINCT ${alias}.endpoint_id)::int AS devices, round(100.0 * count(*) FILTER (WHERE ${alias}.status = 'passed') / NULLIF(count(*), 0), 1)::float8 AS success,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY ${alias}.duration_ms) FILTER (WHERE ${alias}.status = 'passed') AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY ${alias}.duration_ms) FILTER (WHERE ${alias}.status = 'passed') AS p95`;

  ui.get('/endpoints', async (req, reply) => {
    const rows = await fleet(db, U(req).orgId);
    const wifi = rows.filter(
      (r) => r.net_type === 'wifi' && r.rssi !== null && r.status !== 'offline',
    );
    const gws = rows
      .filter((r) => r.gateway_ms !== null && r.status !== 'offline')
      .map((r) => r.gateway_ms as number)
      .sort((a, b) => a - b);
    const on = rows.filter((r) => r.status !== 'offline' && r.status !== 'new');
    const summary = {
      gw_p50: gws.length ? gws[Math.floor(gws.length / 2)] : null,
      weak_pct: wifi.length
        ? pct(wifi.filter((r) => (r.rssi as number) <= -70).length, wifi.length)
        : null,
      vpn_pct: on.length ? pct(on.filter((r) => r.vpn).length, on.length) : null,
    };
    return page(reply, fleetPage(U(req), { rows, f: req.query as Input, summary }));
  });

  ui.get('/endpoints/tests', async (req, reply) => {
    const org = U(req).orgId;
    const [tests, channels] = await Promise.all([
      db.query(
        `SELECT t.*, (SELECT state = 'firing' FROM endpoint_alert_state s WHERE s.test_id = t.id) AS firing, agg.devices, agg.success, agg.p50, agg.p95
                FROM endpoint_tests t LEFT JOIN LATERAL (SELECT ${stats('r')} FROM endpoint_results r WHERE r.test_id = t.id AND r.ts > now() - interval '24 hours') agg ON true
                WHERE t.org_id = $1 ORDER BY t.name`,
        [org],
      ),
      db.query('SELECT id, name FROM alert_channels WHERE org_id = $1 ORDER BY name', [org]),
    ]);
    const rows = tests.rows.map((t) => ({
      ...t,
      devices: t.devices ?? 0,
      success: t.success ?? null,
      p50: t.p50 ?? null,
      p95: t.p95 ?? null,
    }));
    return page(
      reply,
      testsPage(U(req), {
        tests: rows,
        channels: channels.rows,
        flash: String((req.query as Input).err ?? ''),
        ok: String((req.query as Input).ok ?? ''),
      }),
    );
  });
  ui.post('/endpoints/tests', async (req, reply) => {
    const b = req.body as Input;
    const org = U(req).orgId;
    const name = String(b.name ?? '')
        .trim()
        .slice(0, 60),
      type = String(b.type ?? ''),
      target = String(b.target ?? '').trim();
    const interval = Number(b.interval_seconds) || 300,
      alert = Number(b.alert_pct) || 30;
    const bad = (m: string) => reply.redirect(`/endpoints/tests?err=${encodeURIComponent(m)}`);
    if (!name || !TEST_TYPES.includes(type) || !target)
      return bad('A test needs a name, a type and a target.');
    if (type === 'http' && !/^https?:\/\/[^\s]+$/i.test(target))
      return bad('An http test needs a full URL.');
    if (type === 'tcp' && !/^[^\s:]+:\d{1,5}$/.test(target))
      return bad('A tcp test needs host:port.');
    if (!Number.isInteger(interval) || interval < 30 || interval > 86400)
      return bad('Run every 30 seconds to 24 hours.');
    if (!Number.isInteger(alert) || alert < 1 || alert > 100)
      return bad('The alert share is 1 to 100 percent.');
    const ch = isUuid(String(b.channel_id)) ? String(b.channel_id) : null;
    try {
      await db.query(
        `INSERT INTO endpoint_tests (org_id, name, type, target, interval_seconds, alert_pct, channel_id) VALUES ($1,$2,$3,$4,$5,$6,(SELECT id FROM alert_channels WHERE id = $7 AND org_id = $1))`,
        [org, name, type, target, interval, alert, ch],
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return bad('A test with that name already exists.');
      throw e;
    }
    return reply.redirect(
      `/endpoints/tests?ok=${encodeURIComponent('Test added. Enrolled devices pick it up at their next check-in.')}`,
    );
  });
  ui.post('/endpoints/tests/:id/toggle', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query(
        'UPDATE endpoint_tests SET enabled = NOT enabled WHERE id = $1 AND org_id = $2',
        [id, U(req).orgId],
      );
    return reply.redirect('/endpoints/tests');
  });
  ui.post('/endpoints/tests/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM endpoint_tests WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ]);
    return reply.redirect('/endpoints/tests');
  });

  ui.get('/endpoints/tests/:id', async (req, reply) => {
    const id = param(req, 'id');
    const org = U(req).orgId;
    const t = isUuid(id)
      ? (
          await db.query(
            `SELECT t.*, (SELECT state = 'firing' FROM endpoint_alert_state s WHERE s.test_id = t.id) AS firing FROM endpoint_tests t WHERE id = $1 AND org_id = $2`,
            [id, org],
          )
        ).rows[0]
      : undefined;
    if (!t) return reply.code(404).send('Test not found');
    const w = `test_id = $1 AND ts > now() - interval '24 hours'`;
    const grp = (col: string) =>
      db.query(
        `SELECT ${col} AS k, ${stats('r')} FROM endpoint_results r WHERE ${w} GROUP BY 1 ORDER BY devices DESC, k LIMIT 12`,
        [id],
      );
    const [byNet, byIsp, byOs, byDomain, failing, series] = await Promise.all([
      grp('r.net_type'),
      grp('r.isp'),
      db.query(
        `SELECT e.os AS k, ${stats('r')} FROM endpoint_results r JOIN endpoints e ON e.id = r.endpoint_id WHERE r.test_id = $1 AND r.ts > now() - interval '24 hours' GROUP BY 1 ORDER BY devices DESC LIMIT 12`,
        [id],
      ),
      db.query(
        `SELECT domain, count(*)::int AS n FROM endpoint_results WHERE ${w} AND status <> 'passed' GROUP BY 1 ORDER BY n DESC`,
        [id],
      ),
      db.query(
        `SELECT * FROM (SELECT DISTINCT ON (r.endpoint_id) r.endpoint_id, e.hostname, r.net_type, r.error, r.diagnosis, r.ts, r.status FROM endpoint_results r JOIN endpoints e ON e.id = r.endpoint_id WHERE r.test_id = $1 AND r.ts > now() - interval '30 minutes' ORDER BY r.endpoint_id, r.ts DESC) l WHERE status <> 'passed' ORDER BY ts DESC LIMIT 50`,
        [id],
      ),
      db.query(
        `SELECT date_trunc('hour', ts) + floor(extract(minute FROM ts) / 10) * interval '10 minutes' AS b, percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS med, round(100.0 * count(*) FILTER (WHERE status = 'passed') / count(*), 1)::float8 AS ok FROM endpoint_results WHERE ${w} GROUP BY 1 ORDER BY 1`,
        [id],
      ),
    ]);
    const routes = compareGroups(
      (
        await db.query(
          `SELECT DISTINCT ON (r.endpoint_id) e.group_name AS "group", r.hops
           FROM endpoint_results r JOIN endpoints e ON e.id = r.endpoint_id
           WHERE r.test_id = $1 AND r.hops IS NOT NULL AND r.ts > now() - interval '24 hours' ORDER BY r.endpoint_id, r.ts DESC`,
          [id],
        )
      ).rows as { group: string | null; hops: StoredHop[] | null }[],
    );
    const norm = (rows: TestBreakdown[]) => rows.map((r) => ({ ...r, success: r.success ?? 0 }));
    return page(
      reply,
      testDetailPage(U(req), {
        t,
        byNet: norm(byNet.rows),
        byIsp: norm(byIsp.rows),
        byOs: norm(byOs.rows),
        routes,
        byDomain: byDomain.rows,
        failing: failing.rows,
        series: series.rows.map(
          (r) =>
            [new Date(r.b).getTime(), r.med === null ? null : Number(r.med)] as [
              number,
              number | null,
            ],
        ),
        okSeries: series.rows.map(
          (r) => [new Date(r.b).getTime(), r.ok] as [number, number | null],
        ),
      }),
    );
  });

  ui.get('/endpoints/enroll', async (req, reply) => {
    const q = req.query as Input;
    const tokens = (
      await db.query(
        `SELECT t.id, t.name, t.created_by, t.created_at, t.last_used, t.revoked, (SELECT count(*)::int FROM endpoints e WHERE e.enrolled_by = t.id) AS devices FROM endpoint_enroll_tokens t WHERE t.org_id = $1 ORDER BY t.created_at DESC`,
        [U(req).orgId],
      )
    ).rows;
    return page(
      reply,
      enrollPage(U(req), {
        tokens,
        base: base(req),
        flash: String(q.err ?? ''),
        releaseBase: cfg.releaseBase,
        baseNote: baseNote(req),
      }),
    );
  });
  ui.post('/endpoints/enroll', async (req, reply) => {
    const tok = await createEnrollToken(
      db,
      U(req).orgId,
      String((req.body as Input).name ?? ''),
      U(req).name,
    );
    const tokens = (
      await db.query(
        `SELECT t.id, t.name, t.created_by, t.created_at, t.last_used, t.revoked, (SELECT count(*)::int FROM endpoints e WHERE e.enrolled_by = t.id) AS devices FROM endpoint_enroll_tokens t WHERE t.org_id = $1 ORDER BY t.created_at DESC`,
        [U(req).orgId],
      )
    ).rows;
    return page(
      reply,
      enrollPage(U(req), {
        tokens,
        base: base(req),
        fresh: tok,
        releaseBase: cfg.releaseBase,
        baseNote: baseNote(req),
      }),
    );
  });
  ui.post('/endpoints/enroll/:id/revoke', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query(
        'UPDATE endpoint_enroll_tokens SET revoked = true WHERE id = $1 AND org_id = $2',
        [id, U(req).orgId],
      );
    return reply.redirect('/endpoints/enroll');
  });

  ui.post('/endpoints/enroll/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    // only a revoked token goes: revoking first is the one step between a click and a token that stops enrolling devices
    if (isUuid(id))
      await db.query(
        'DELETE FROM endpoint_enroll_tokens WHERE id = $1 AND org_id = $2 AND revoked',
        [id, U(req).orgId],
      );
    return reply.redirect('/endpoints/enroll');
  });

  const loadDevice = async (req: FastifyRequest, id: string) => {
    const org = U(req).orgId;
    const row = isUuid(id) ? (await fleet(db, org)).find((r) => r.id === id) : undefined;
    if (!row) return null;
    const e = {
      ...(await db.query('SELECT * FROM endpoints WHERE id = $1', [id])).rows[0],
      ...row,
    };
    const w = windowFrom(req.query as Input);
    const bin = w.bin;
    const win = `ts >= to_timestamp($2::float8 / 1000) AND ts < to_timestamp($3::float8 / 1000)`;
    const sam = (
      await db.query(
        `SELECT floor(extract(epoch FROM ts) / $4) * $4 * 1000 AS t,
        mode() WITHIN GROUP (ORDER BY net_type) AS net, mode() WITHIN GROUP (ORDER BY ssid) AS ssid, mode() WITHIN GROUP (ORDER BY iface) AS iface,
        mode() WITHIN GROUP (ORDER BY gateway_ip) AS gwip, mode() WITHIN GROUP (ORDER BY gateway_probe) AS probe, mode() WITHIN GROUP (ORDER BY wifi_band) AS band,
        mode() WITHIN GROUP (ORDER BY wifi_channel) AS ch, mode() WITHIN GROUP (ORDER BY vpn_iface) AS vpniface, mode() WITHIN GROUP (ORDER BY vpn_gateway_ip) AS vgwip,
        avg(CASE WHEN rssi IS NULL THEN NULL ELSE LEAST(100, GREATEST(0, 2 * (rssi + 100))) END) AS q, /* GREATEST and LEAST skip nulls: without the CASE a cable-only device would read as a 0% signal */ avg(rssi) AS rssi, avg(link_mbps) AS link, avg(gateway_ms) AS gw, avg(gateway_loss) AS gwloss, avg(dns_ms) AS dns,
        avg(cpu) AS cpu, avg(mem) AS mem, avg(battery) AS bat, bool_or(COALESCE(vpn, false) OR vpn_iface IS NOT NULL) AS vpn, avg(vpn_gateway_ms) AS vgw, avg(vpn_gateway_loss) AS vloss,
        (array_agg(domain ORDER BY ts DESC) FILTER (WHERE domain IS NOT NULL))[1] AS dom, (array_agg(diagnosis ORDER BY ts DESC) FILTER (WHERE diagnosis IS NOT NULL))[1] AS diag
      FROM endpoint_samples WHERE endpoint_id = $1 AND ${win} GROUP BY 1 ORDER BY 1`,
        [id, w.from, w.to, bin],
      )
    ).rows;
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    const col = (k: string) => sam.map((r) => [Number(r.t), num(r[k])] as [number, number | null]);
    // what the browser on the device saw of the chosen apps, on the same time axis: how long the first byte took, and how many requests failed
    const appBins = (
      await db.query(
        `SELECT floor(extract(epoch FROM ts) / $4) * $4 * 1000 AS t, sum(requests)::float8 AS req, sum(errors)::float8 AS err,
                sum(ttfb_p50 * requests) / NULLIF(sum(requests) FILTER (WHERE ttfb_p50 IS NOT NULL), 0) AS ttfb
           FROM endpoint_app_minutes WHERE endpoint_id = $1 AND ts >= to_timestamp($2::float8 / 1000) AND ts < to_timestamp($3::float8 / 1000) GROUP BY 1 ORDER BY 1`,
        [id, w.from, w.to, bin],
      )
    ).rows;
    const appRows = (
      await db.query(
        `SELECT domain, sum(requests)::int AS requests, sum(errors)::int AS errors, sum(pages)::int AS pages, percentile_cont(0.5) WITHIN GROUP (ORDER BY ttfb_p50) AS ttfb_p50,
                max(ttfb_p95) AS ttfb_p95, percentile_cont(0.5) WITHIN GROUP (ORDER BY total_p50) AS total_p50, max(total_p95) AS total_p95, max(ts) AS last
           FROM endpoint_app_minutes WHERE endpoint_id = $1 AND ts >= to_timestamp($2::float8 / 1000) AND ts < to_timestamp($3::float8 / 1000) GROUP BY domain ORDER BY sum(requests) DESC LIMIT 40`,
        [id, w.from, w.to],
      )
    ).rows.map((r) => ({
      domain: r.domain as string,
      requests: Number(r.requests),
      errors: Number(r.errors),
      pages: Number(r.pages),
      ttfb_p50: num(r.ttfb_p50),
      ttfb_p95: num(r.ttfb_p95),
      total_p50: num(r.total_p50),
      total_p95: num(r.total_p95),
      last: new Date(r.last),
    }));
    const [results, issues, latest, chg] = await Promise.all([
      db.query(
        `SELECT r.ts, t.name AS test, r.status, r.duration_ms, r.error, r.diagnosis, r.steps FROM endpoint_results r JOIN endpoint_tests t ON t.id = r.test_id WHERE r.endpoint_id = $1 ORDER BY r.ts DESC LIMIT 40`,
        [id],
      ),
      db.query(
        `SELECT ts, domain, diagnosis FROM (SELECT ts, domain, diagnosis, lag(domain) OVER (ORDER BY ts) AS prev FROM endpoint_samples WHERE endpoint_id = $1 AND ${win}) s WHERE domain IS NOT NULL AND domain IS DISTINCT FROM prev ORDER BY ts DESC LIMIT 15`,
        [id, w.from, w.to],
      ),
      db.query(
        `SELECT net_type, iface, gateway_ip, gateway_probe, rssi, link_mbps, wifi_channel, wifi_band, wifi_bssid, mem, battery, vpn_iface, vpn_gateway_ip, vpn_gateway_ms, vpn_gateway_loss FROM endpoint_samples WHERE endpoint_id = $1 ORDER BY ts DESC LIMIT 1`,
        [id],
      ),
      // The way out, as a sequence of what it was: a change is any sample whose connection differs
      // from the one before it.
      db.query(
        `SELECT ts, concat_ws(' · ', net_type, ssid, iface, gateway_ip) AS now, lag(concat_ws(' · ', net_type, ssid, iface, gateway_ip)) OVER (ORDER BY ts) AS was
                FROM endpoint_samples WHERE endpoint_id = $1 AND ${win} AND net_type IS NOT NULL`,
        [id, w.from, w.to],
      ),
    ]);
    const roams = (
      await db.query(
        `SELECT ts, ssid, wifi_bssid AS now, was, was_ch, wifi_channel AS ch, was_band, wifi_band AS band, was_rssi, rssi
         FROM (SELECT ts, ssid, wifi_bssid, wifi_channel, wifi_band, rssi,
                 lag(wifi_bssid) OVER w AS was, lag(wifi_channel) OVER w AS was_ch, lag(wifi_band) OVER w AS was_band, lag(rssi) OVER w AS was_rssi, lag(ssid) OVER w AS was_ssid
               FROM endpoint_samples WHERE endpoint_id = $1 AND ${win} AND net_type = 'wifi' AND wifi_bssid IS NOT NULL WINDOW w AS (ORDER BY ts)) s
         WHERE was IS NOT NULL AND was <> wifi_bssid AND ssid IS NOT DISTINCT FROM was_ssid ORDER BY ts DESC LIMIT 40`,
        [id, w.from, w.to],
      )
    ).rows as Roam[];
    const netChanges = chg.rows
      .filter((r) => r.was !== null && r.was !== r.now)
      .slice(-12)
      .reverse()
      .map((r) => ({ ts: r.ts, was: r.was || 'unknown', now: r.now || 'unknown' }));
    const paths = (
      await db.query(
        `SELECT DISTINCT ON (r.test_id) t.name, t.target, r.ts, r.hops FROM endpoint_results r JOIN endpoint_tests t ON t.id = r.test_id
        WHERE r.endpoint_id = $1 AND r.hops IS NOT NULL ORDER BY r.test_id, r.ts DESC`,
        [id],
      )
    ).rows;
    const appResults = (
      await db.query(
        `SELECT floor(extract(epoch FROM r.ts) * 1000) AS t, t.name AS test, (r.status = 'passed') AS ok, r.duration_ms AS ms, r.error AS err
        FROM endpoint_results r JOIN endpoint_tests t ON t.id = r.test_id WHERE r.endpoint_id = $1 AND r.ts >= to_timestamp($2::float8 / 1000) AND r.ts < to_timestamp($3::float8 / 1000) ORDER BY r.ts LIMIT 3000`,
        [id, w.from, w.to],
      )
    ).rows.map((r) => ({
      t: Number(r.t),
      test: r.test as string,
      ok: r.ok as boolean,
      ms: num(r.ms),
      err: r.err as string | null,
    }));
    const markers = [
      ...chg.rows
        .filter((r) => r.was !== null && r.was !== r.now)
        .map((r) => ({
          t: new Date(r.ts).getTime(),
          kind: 'change',
          label: `Network change: ${r.was || 'unknown'} to ${r.now || 'unknown'}`,
        })),
      ...issues.rows.map((r) => ({
        t: new Date(r.ts).getTime(),
        kind: 'issue',
        label: `${DOMAIN[r.domain] ?? r.domain}: ${r.diagnosis ?? 'problem'}`,
      })),
    ].slice(-60);
    const lane = (
      id: string,
      label: string,
      fmt: 'ms' | 'pct' | 'int',
      color: string,
      key: string,
      o: Json = {},
    ) => ({ id, label, fmt, color, pts: col(key), ...o });
    const epv = {
      hostname: e.hostname,
      os: [e.os, e.arch].filter(Boolean).join(' '),
      binMs: bin * 1000,
      t0: w.from,
      t1: w.to,
      samples: sam.map((r) => ({
        t: Number(r.t),
        net: r.net,
        ssid: r.ssid,
        iface: r.iface,
        gwip: r.gwip,
        probe: r.probe,
        band: r.band,
        ch: r.ch,
        vpniface: r.vpniface,
        vgwip: r.vgwip,
        q: num(r.q),
        rssi: num(r.rssi),
        link: num(r.link),
        gw: num(r.gw),
        gwloss: num(r.gwloss),
        dns: num(r.dns),
        cpu: num(r.cpu),
        mem: num(r.mem),
        bat: num(r.bat),
        vpn: !!r.vpn,
        vgw: num(r.vgw),
        vloss: num(r.vloss),
        dom: r.dom,
        diag: r.diag,
        isp: e.isp ?? null,
        asn: e.asn ?? null,
        pub: e.public_ip ?? null,
      })),
      results: appResults,
      markers,
      lanes: {
        binMs: bin * 1000,
        t0: w.from,
        t1: w.to,
        markers,
        lanes: [
          lane('q', 'Wi-Fi signal', 'pct', 'var(--s1)', 'q', {
            max: 100,
            low: true,
            warn: 55,
            bad: 30,
          }),
          lane('gw', 'Gateway latency', 'ms', 'var(--s2)', 'gw', { warn: 40, bad: 120 }),
          lane('gwloss', 'Gateway loss', 'pct', 'var(--bad)', 'gwloss', {
            max: 100,
            warn: 1,
            bad: 5,
          }),
          lane('vgw', 'VPN latency', 'ms', 'var(--s5)', 'vgw', { warn: 80, bad: 250 }),
          lane('dns', 'DNS lookup', 'ms', 'var(--s3)', 'dns', { warn: 100, bad: 300 }),
          {
            id: 'app_ttfb',
            label: 'App first byte (real)',
            fmt: 'ms' as const,
            color: 'var(--s7, var(--s5))',
            warn: 800,
            bad: 1800,
            pts: appBins.map((r) => [Number(r.t), num(r.ttfb)] as [number, number | null]),
          },
          {
            id: 'app_err',
            label: 'App requests failing (real)',
            fmt: 'pct' as const,
            color: 'var(--bad)',
            max: 100,
            warn: 2,
            bad: 10,
            pts: appBins.map(
              (r) =>
                [Number(r.t), Number(r.req) ? (100 * Number(r.err)) / Number(r.req) : null] as [
                  number,
                  number | null,
                ],
            ),
          },
          lane('cpu', 'CPU', 'pct', 'var(--s4)', 'cpu', { max: 100, warn: 85, bad: 95 }),
          lane('mem', 'Memory', 'pct', 'var(--s6)', 'mem', { max: 100, warn: 85, bad: 95 }),
        ],
      },
    };
    return {
      e,
      w,
      epv,
      paths,
      apps: appRows,
      results: results.rows,
      issues: issues.rows,
      latest: latest.rows[0] ?? null,
      netChanges,
      roams,
    };
  };

  ui.get('/endpoints/:id', async (req, reply) => {
    const d = await loadDevice(req, param(req, 'id'));
    if (!d) return reply.code(404).send('Device not found');
    return page(reply, devicePage(U(req), d));
  });

  // the charts of another stretch of time, for the range controls on the page
  ui.get('/endpoints/:id/view', async (req, reply) => {
    const d = await loadDevice(req, param(req, 'id'));
    if (!d) return reply.code(404).send({ error: 'Device not found' });
    return reply.header('cache-control', 'no-store').send({
      epv: d.epv,
      window: d.w,
      issues: d.issues,
      netChanges: d.netChanges,
      roams: d.roams,
    });
  });
  ui.post('/endpoints/:id/toggle', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('UPDATE endpoints SET enabled = NOT enabled WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ]);
    return reply.redirect(`/endpoints/${id}`);
  });
  ui.post('/endpoints/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM endpoints WHERE id = $1 AND org_id = $2', [id, U(req).orgId]);
    return reply.redirect('/endpoints');
  });
}
