import { html, type Json } from './views';

/** The adapters and the machine facts a device reports, for the device page. */

const KIND: Record<string, string> = {
  wifi: 'Wi-Fi',
  ethernet: 'Ethernet',
  cellular: 'Mobile data',
  vpn: 'VPN',
  virtual: 'Virtual',
  other: 'Other',
};

const KIND_HELP: Record<string, string> = {
  vpn: 'A VPN client’s adapter. Traffic that goes through the tunnel leaves the machine through the connection marked “in use”.',
  virtual:
    'A software adapter (Hyper-V, VMware, WSL and the like). It is not a way out to the internet.',
  other: 'The machine did not say what kind of adapter this is.',
};

/** What each adapter is, which one the traffic leaves through, and which is the VPN on top of it. */
export function adaptersCard(adapters: Json[] | null | undefined) {
  if (!Array.isArray(adapters) || !adapters.length) return '';
  const main = adapters.find((a) => a.role === 'main');
  const tunnel = adapters.find((a) => a.role === 'tunnel');
  return html`<h2>How this device is connected</h2>
    <div class="card"><table class="tbl adapters"><thead><tr><th>Adapter</th><th>Type</th><th>Address</th><th>Gateway</th><th></th></tr></thead><tbody>
    ${adapters.map(
      (a) => html`<tr class="${a.role ? `role-${a.role}` : ''}">
        <td><b>${a.name}</b>${a.desc && a.desc !== a.name ? html`<div class="mut" style="font-size:12px">${a.desc}</div>` : ''}</td>
        <td><span class="chip" ${KIND_HELP[a.kind] ? html`title="${KIND_HELP[a.kind]}"` : ''}>${KIND[a.kind] ?? 'Other'}</span>${a.ssid ? html` <span class="mut">${a.ssid}${typeof a.signal_pct === 'number' ? ` · ${Math.round(a.signal_pct)}%` : ''}</span>` : ''}</td>
        <td class="mono">${(a.ipv4 ?? []).join(', ') || '–'}</td>
        <td class="mono">${a.gateway ?? '–'}</td>
        <td>${a.role === 'main' ? html`<span class="badge ok">In use</span>` : a.role === 'tunnel' ? html`<span class="badge">VPN tunnel</span>` : ''}</td></tr>`,
    )}
    </tbody></table>
    ${
      main && tunnel
        ? html`<p class="mut" style="margin:10px 0 0;font-size:12.5px">The VPN (${tunnel.name}) runs on top of ${main.name}. On the charts, <b>Gateway</b> is the router on ${main.name}; <b>VPN</b> is the far end of the tunnel.</p>`
        : main
          ? html`<p class="mut" style="margin:10px 0 0;font-size:12.5px">Internet traffic leaves through ${main.name}. Other adapters that are up are listed for completeness.</p>`
          : html`<p class="mut" style="margin:10px 0 0;font-size:12.5px">No adapter has a route to the internet.</p>`
    }</div>`;
}

const gb = (v: unknown) =>
  typeof v === 'number'
    ? v >= 1000
      ? `${(v / 1000).toFixed(1)} TB`
      : `${Math.round(v)} GB`
    : null;

/** What the machine is. */
export function machineFacts(h: Json | null | undefined): [string, string][] {
  if (!h || typeof h !== 'object') return [];
  const out: [string, string][] = [];
  const model = [h.manufacturer, h.model].filter(Boolean).join(' ');
  if (model) out.push(['Model', model]);
  if (h.cpu_model)
    out.push(['Processor', `${h.cpu_model}${h.cpu_cores ? ` · ${h.cpu_cores} cores` : ''}`]);
  if (typeof h.mem_total_mb === 'number')
    out.push(['Memory', `${(h.mem_total_mb / 1024).toFixed(h.mem_total_mb >= 10240 ? 0 : 1)} GB`]);
  if (typeof h.disk_total_gb === 'number') {
    const free = gb(h.disk_free_gb);
    out.push(['Disk', `${gb(h.disk_total_gb)}${free ? ` · ${free} free` : ''}`]);
  }
  const os = [h.os_name, h.os_build ? `build ${h.os_build}` : null].filter(Boolean).join(' · ');
  if (os) out.push(['System', os]);
  if (h.joined || h.domain)
    out.push([
      'Managed by',
      h.joined === 'domain'
        ? `Domain ${h.domain ?? ''}`.trim()
        : h.joined === 'cloud'
          ? `Cloud directory${h.domain ? ` ${h.domain}` : ''}`
          : h.joined === 'workgroup'
            ? 'Not joined to a domain'
            : String(h.domain),
    ]);
  return out;
}

export interface DeviceApp {
  domain: string;
  requests: number;
  errors: number;
  pages: number;
  ttfb_p50: number | null;
  ttfb_p95: number | null;
  total_p50: number | null;
  total_p95: number | null;
  last: Date;
}

const t = (v: number | null) =>
  v === null
    ? '–'
    : v < 10
      ? `${v.toFixed(1)} ms`
      : v >= 1000
        ? `${(v / 1000).toFixed(1)} s`
        : `${Math.round(v)} ms`;
const tone = (v: number | null, warn: number, bad: number) =>
  v === null ? '' : v >= bad ? 'bad' : v >= warn ? 'warn' : '';

/** What this person's browser saw of the apps the team chose: the experience itself, beside what the tests see. */
export function appsCard(apps: DeviceApp[] | undefined) {
  if (!apps?.length) return '';
  return html`<h2>What this person experienced of your apps</h2>
    <div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">App</th><th class="n">Requests</th><th class="n">Failed</th><th class="n">Page loads</th><th class="n">First byte (typical / slowest)</th><th class="n">Whole answer (typical / slowest)</th></tr></thead><tbody>
    ${apps.map((a) => {
      const failed = a.requests ? (100 * a.errors) / a.requests : 0;
      return html`<tr><td style="padding-left:18px" class="mono">${a.domain}</td><td class="n">${a.requests.toLocaleString('en-US')}</td>
        <td class="n ${failed >= 10 ? 'tone-bad' : failed >= 2 ? 'tone-warn' : ''}">${a.errors ? `${a.errors.toLocaleString('en-US')} (${failed.toFixed(failed < 10 ? 1 : 0)}%)` : '0'}</td><td class="n">${a.pages}</td>
        <td class="n ${tone(a.ttfb_p50, 800, 1800) ? `tone-${tone(a.ttfb_p50, 800, 1800)}` : ''}">${t(a.ttfb_p50)} / ${t(a.ttfb_p95)}</td><td class="n">${t(a.total_p50)} / ${t(a.total_p95)}</td></tr>`;
    })}</tbody></table></div>
    <p class="mut" style="margin-top:8px;font-size:12.5px">Measured by the browser on this device while the person used the apps, not by a test: it is what they actually got. The same figures are on the timeline above.</p>`;
}
