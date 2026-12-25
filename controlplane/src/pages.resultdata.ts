import { fmtLatency, html, when, type Json, type Raw } from './views';

/**
 * A run's measured values as a table for every check type: labels in words, times as times, ticks for booleans, chips for lists.
 * Values that have their own card (API steps, network path, web vitals, proxy, MTU) are left out; the raw data stays one click away.
 */
const OWN_CARD = new Set([
  'tcp', // the Connection card on the Network tab
  'quality',
  'api_steps',
  'steps_total',
  'steps_passed',
  'completion_pct',
  'transaction_ms',
  'hops',
  'multipath',
  'path_target',
  'path_measured_at',
  'path_jitter_ms',
  'path_note',
  'proxy',
  'mtu',
  'vitals',
  'trace_id',
  'locator_fallbacks',
  'peers',
  'filmstrip',
  'sig',
]);

/** What is most useful comes first, whichever the kind of check. */
const FIRST = [
  'status',
  'status_code',
  'passed',
  'serving',
  'grpc_status',
  'days_left',
  'offset_ms',
  'rtt_avg_ms',
  'avg_ms',
  'loss_pct',
  'jitter_ms',
];

const WORDS: Record<string, string> = {
  rtt: 'Round trip',
  ttl: 'TTL',
  tls: 'TLS',
  dns: 'DNS',
  ip: 'IP',
  ntp: 'NTP',
  udp: 'UDP',
  mos: 'MOS',
  mtu: 'MTU',
  ssl: 'SSL',
  asn: 'ASN',
  sha256: 'SHA-256',
  ds: 'DS',
  http: 'HTTP',
  url: 'URL',
  cpu: 'CPU',
  snmp: 'SNMP',
  smtp: 'SMTP',
  ftp: 'FTP',
  ssh: 'SSH',
  rcpt: 'Recipients',
  mbps: 'Mbit/s',
  dest: 'Destination',
  fwd: 'forward',
  ret: 'return',
};

/** "rtt_avg_ms" → "Round trip average", "days_left" → "Days left". The unit is shown with the value, not in the label. */
export function labelOf(key: string): string {
  if (key === 'ms') return 'Time';
  const parts = key
    .replace(/_(ms|pct|mbps|bytes|at|seconds)$/, '')
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((w) => WORDS[w] ?? w);
  const text = parts.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const isIso = (s: string) =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && !Number.isNaN(Date.parse(s));
const num = (n: number) =>
  Number.isInteger(n) ? n.toLocaleString('en-US') : String(Math.round(n * 100) / 100);

/** One value, formatted by what its name says it is. */
export function displayValue(key: string, v: unknown): Raw | string {
  if (v === null || v === undefined || v === '') return html`<span class="mut">–</span>`;
  if (typeof v === 'boolean')
    return html`<span class="chip ${v ? 'ok' : 'bad'}">${v ? '✓ yes' : '✗ no'}</span>`;
  if (typeof v === 'number') {
    if (key === 'ms' || /_ms$/.test(key)) return fmtLatency(v);
    if (/_pct$/.test(key)) return `${num(v)}%`;
    if (/_mbps$/.test(key)) return `${num(v)} Mbit/s`;
    if (/_bytes$|^bytes$/.test(key)) return `${num(v)} bytes`;
    if (/^days_left$|_days$/.test(key)) return `${num(v)} day${v === 1 ? '' : 's'}`;
    if (/_seconds$/.test(key)) return `${num(v)} s`;
    return num(v);
  }
  if (typeof v === 'string') {
    if (isIso(v)) return when(v);
    return v.length > 300 ? `${v.slice(0, 297)}…` : v;
  }
  if (Array.isArray(v)) {
    if (!v.length) return html`<span class="mut">none</span>`;
    if (v.every((x) => x === null || typeof x !== 'object'))
      return html`<span class="chips">${v.slice(0, 30).map((x) => html`<span class="chip">${displayValue(key, x)}</span>`)}</span>${v.length > 30 ? html` <span class="mut">and ${v.length - 30} more</span>` : ''}`;
    return table(v.slice(0, 20) as Json[], v.length);
  }
  return nested(v as Json);
}

const nested = (o: Json) =>
  html`<table class="kv sub"><tbody>${Object.entries(o)
    .filter(([, x]) => x !== undefined)
    .map(
      ([k, x]) => html`<tr><th scope="row">${labelOf(k)}</th><td>${displayValue(k, x)}</td></tr>`,
    )}</tbody></table>`;

function table(rows: Json[], total: number): Raw {
  const cols: string[] = [];
  for (const r of rows)
    for (const k of Object.keys(r ?? {})) if (!cols.includes(k) && cols.length < 8) cols.push(k);
  return html`<div class="tscroll"><table class="rtab"><thead><tr>${cols.map((c) => html`<th>${labelOf(c)}</th>`)}</tr></thead><tbody>${rows.map(
    (r) => html`<tr>${cols.map((c) => html`<td>${displayValue(c, r?.[c])}</td>`)}</tr>`,
  )}</tbody></table></div>${total > rows.length ? html`<p class="mut small">and ${total - rows.length} more</p>` : ''}`;
}

/** The measured values of a run, in a card. Empty when there is nothing besides what other cards already show. */
export function resultData(data: Json | null | undefined, collapsed = false): Raw | '' {
  if (!data) return '';
  const keys = Object.keys(data)
    .filter((k) => data[k] !== undefined && !OWN_CARD.has(k))
    .sort((a, b) => {
      const ia = FIRST.indexOf(a),
        ib = FIRST.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  if (!keys.length) return '';
  const elsewhere = data.tcp
    ? html`<p class="mut small">The connection's TCP counters (round trip, segments sent again, out of order) are on the <b>Network</b> tab, under <i>Connection</i>.</p>`
    : '';
  const table = html`${elsewhere}<table class="kv"><tbody>${keys.map((k) => html`<tr><th scope="row">${labelOf(k)}</th><td>${displayValue(k, data[k])}</td></tr>`)}</tbody></table>
    <details class="rawdata"><summary class="mut">Raw data</summary><pre>${JSON.stringify(data, null, 2)}</pre></details>`;
  return collapsed
    ? html`<details class="card allvalues"><summary><b>Every value this run measured</b></summary>${table}</details>`
    : html`<h2>What was measured</h2><div class="card">${table}</div>`;
}
