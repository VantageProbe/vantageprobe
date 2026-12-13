/* eslint-disable @typescript-eslint/no-explicit-any */
import { runOptionsPanel, type RunChoice } from './pages.runnow';
import { beyondCard, type Beyond } from './beyond';
import type { CheckWindow, WindowStats } from './checkwindow';
import { runError } from './failurereason';
import { redirectBlock } from './pathview';
import { runDetails } from './pages.rundetails';
import type { Band, ChartEvent, ChartLimit } from './charts';
import { MAX_METRICS, PING_METRICS, type Overview, type SeriesPart } from './chartdata';
import { type LocationGrid, locationGridHtml } from './locationgrid';
import type { Snapshot, VersionRow } from './versions';
import type { User } from './auth';
import { can } from './permissions';
import {
  badge,
  dot,
  fmtLatency,
  fmtLoss,
  fmtMs,
  html,
  icon,
  layout,
  raw,
  type Raw,
  traceLink,
  type Json,
  when,
  tagChip,
  p95Of,
} from './views';
import type { AgentRow, CheckRow, RunLatestRow, RunRow } from './dbtypes';
import { VITALS } from './vitals';
import { pctTxt, typeLabel } from './pages.kit';
import { checkSettings } from './pages.checksettings';
import { hasNetwork, networkCards } from './pages.network';
import { PATH_TYPES } from './browsersettings';
import { checkAlertsPanel, type CheckAlerts } from './pages.alerts';
import { storedPaths } from './a2a';
import { apiHeadline, apiSteps } from './pages.apisteps';
import { diagnose } from './diagnosis';
import { failureCard } from './explaincard';
import { exchangeCard } from './pages.exchange';
import { hasUses, type CheckUses } from './checkuses';
import { usesRow } from './pages.uses';
import { resultData } from './pages.resultdata';
import { netOptions, type NetSeen } from './netmeasures';
import { arrangeSteps, normalizeSteps, stepLabel } from './stepphases';
import { historyPanel, latencyChart, rangedLatency, type StepPoint } from './pages.charts';
import {
  type RunListRow,
  type SelRun,
  PAGE_SCRIPT,
  perfCard,
  runsTable,
  stepsCard,
  waterfallCard,
  scoreBlock,
} from './pages.runblocks';

/** What the latest run found, in the terms of the check type: certificate, BGP origin, DNS answers, assertions. */
/** Something the check needs that does not exist: said at the top, since every run fails until it is added. Where it is used is in Settings. */
export function missingBanner(u: CheckUses | null | undefined) {
  if (!u) return '';
  const missing = [
    ...(u.test && !u.test.defined ? [`the test ${u.test.name}`] : []),
    ...u.vars.filter((x) => !x.defined).map((x) => `the variable ${x.name}`),
    ...u.secrets.filter((x) => !x.defined).map((x) => `the secret ${x.name}`),
    ...(u.proxy && !u.proxy.defined ? [`the proxy @${u.proxy.name}`] : []),
  ];
  if (!missing.length) return '';
  const list =
    missing.length === 1
      ? missing[0]
      : `${missing.slice(0, -1).join(', ')} and ${missing[missing.length - 1]}`;
  return html`<div class="banner warn" role="status"><b>Not defined yet</b><span>${list}. Runs that need ${missing.length === 1 ? 'it' : 'them'} fail until ${missing.length === 1 ? 'it is' : 'they are'} added.</span><a class="push-right" href="#settings">See what this check uses</a></div>`;
}

export function detailsCard(c: CheckRow, run: RunRow | undefined): Raw | string {
  const data = run?.extra?.data;
  if (!data) return '';
  const inner = detailsCardInner(c, run);
  const devices =
    Array.isArray(data.devices) && data.devices.length
      ? html`<h2>Devices</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Device</th><th>Result</th><th class="n">Time</th></tr></thead><tbody>${(data.devices as Json[]).map((d) => html`<tr><td style="padding-left:18px">${d.device}</td><td>${dot(d.status === 'passed' ? 'ok' : 'bad')} ${d.status === 'passed' ? 'passed' : (d.error ?? 'failed')}</td><td class="n">${fmtMs(d.duration_ms)}</td></tr>`)}</tbody></table></div>`
      : '';
  const tl = data.trace_id ? traceLink(String(data.trace_id)) : null;
  const trace = data.trace_id
    ? html`<p class="mut" style="margin:10px 0 0">Trace <span class="mono" data-copy-inline="the trace id" style="user-select:all">${data.trace_id}</span>${tl ? html` · <a href="${tl}" target="_blank" rel="noopener">open in your tracing tool</a>` : html` · set <span class="mono">TRACE_URL_TEMPLATE</span> to link it`}</p>`
    : '';
  const redirects = redirectBlock(
    data.redirects,
    String(data.final_url ?? ''),
    typeof data.status_code === 'number' ? data.status_code : null,
    typeof data.proxy_addr === 'string' ? data.proxy_addr : '',
  );
  // HTTP, API and browser runs say who answered in their own request view (with the proxy, when there was one).
  const answered =
    typeof data.remote_addr === 'string' && !['http', 'api', 'browser'].includes(c.type)
      ? html`<p class="mut" style="margin:10px 0 0">${c.type === 'udp' && data.bytes_received === undefined ? 'Sent to' : 'Answered by'} <span class="mono">${data.remote_addr}</span></p>`
      : '';
  return html`${devices}${redirects}${inner}${answered}${trace}`;
}

export function detailsCardInner(c: CheckRow, run: RunRow | undefined): Raw | string {
  const data = run?.extra?.data;
  if (!data) return '';
  const kv = (rows: [string, unknown][]) =>
    html`<div class="card"><div class="facts">${rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => html`<div><span>${k}</span>${String(v)}</div>`)}</div></div>`;
  if (c.type === 'ssl') {
    const days = Number(data.days_left);
    return html`<h2>Certificate</h2>${kv([
      ['Issued to', data.subject],
      ['Issuer', data.issuer],
      [
        'Expires',
        `${new Date(data.not_after).toLocaleDateString()} (${days < 0 ? `${-days} days ago` : `in ${days} days`})`,
      ],
      ['Covers', (data.san ?? []).slice(0, 6).join(', ')],
      ['TLS version', data.tls_version],
      ['Chain length', data.chain_length],
    ])}`;
  }
  if (c.type === 'traceroute') {
    const reached = data.destination_reached;
    const port = c.config?.port ? `, port ${c.config.port}` : '';
    return html`<h2>Destination</h2>${kv([
      ['Target resolves to', data.resolved_ip],
      [
        'Reached',
        reached === undefined
          ? undefined
          : reached
            ? `yes, at hop ${data.hop_count}`
            : 'no: nothing from the destination came back',
      ],
      [
        'Probe',
        `${String(data.protocol ?? 'icmp').toUpperCase()}${port}, ${data.cycles ?? 10} probes per hop`,
      ],
    ])}`;
  }
  if (c.type === 'bgp') {
    return html`<h2>Route</h2>${kv([
      ['Prefix', data.prefix],
      ['Announced', data.announced ? 'yes' : 'no'],
      [
        'Origin AS',
        (data.origins ?? []).map((o: Json) => `AS${o.asn} ${o.holder ?? ''}`.trim()).join(', ') ||
          'none',
      ],
      [
        'Seen by RIPE RIS peers',
        data.visibility_pct === undefined
          ? undefined
          : `${Number(data.visibility_pct).toFixed(0)}%`,
      ],
      [
        `Updates in the last ${data.updates_window_minutes ?? 60} min`,
        data.updates_announced === undefined
          ? undefined
          : `${data.updates_announced} announcements, ${data.updates_withdrawn} withdrawals`,
      ],
      [
        'Peers that changed path',
        data.path_changes === undefined
          ? undefined
          : `${data.path_changes} of ${data.peers_seen} since the previous run`,
      ],
    ])}
      <p class="muted">Route data comes from public RIPE RIS collectors through RIPEstat, not from your own routers.</p>`;
  }
  if (c.type === 'api' && Array.isArray(data.api_steps)) return apiSteps(data);
  if (c.type === 'ping') {
    return html`<h2>Ping</h2>${kv([
      ['Packets', `${data.received} of ${data.sent} replied`],
      ['Loss', `${Number(data.loss_pct).toFixed(0)}%`],
      [
        'Fastest / average / slowest',
        `${Number(data.min_ms).toFixed(1)} / ${Number(data.avg_ms).toFixed(1)} / ${Number(data.max_ms).toFixed(1)} ms`,
      ],
      ['Jitter', `${Number(data.jitter_ms).toFixed(1)} ms`],
    ])}`;
  }
  const certRows = (): [string, unknown][] =>
    data.days_left === undefined
      ? []
      : [
          ['Certificate', `${data.subject ?? ''}, issued by ${data.issuer ?? ''}`],
          [
            'Expires',
            `${data.not_after ? new Date(data.not_after).toLocaleDateString() : ''} (${Number(data.days_left) < 0 ? `${-Number(data.days_left)} days ago` : `in ${data.days_left} days`})`,
          ],
          ['TLS version', data.tls_version],
        ];
  if (c.type === 'smtp') {
    return html`<h2>Mail server</h2>${kv([
      ['Offers', (data.extensions ?? []).join(', ') || 'nothing special'],
      ...certRows(),
      ['Signed in', data.authenticated ? 'yes' : undefined],
      [
        'Recipient',
        data.rcpt_accepted === undefined ? undefined : data.rcpt_accepted ? 'accepted' : 'refused',
      ],
    ])}`;
  }
  if (c.type === 'ftp') {
    return html`<h2>FTP</h2>${kv([['Signed in as', data.logged_in_as], ...certRows(), ['Transferred', data.bytes === undefined ? undefined : `${Number(data.bytes).toLocaleString('en-US')} bytes`]])}`;
  }
  if (c.type === 'ssh') {
    return html`<h2>SSH</h2>${kv([
      ['Server', data.server_version],
      [
        'Host key',
        data.host_key_sha256 ? `${data.host_key_type} ${data.host_key_sha256}` : undefined,
      ],
      ['Exit status', data.exit_code],
    ])}
      ${data.output ? html`<h2>Command output</h2><pre class="mono card" style="white-space:pre-wrap;word-break:break-word">${data.output}</pre>` : ''}`;
  }
  if (c.type === 'ntp') {
    const off = Number(data.offset_ms);
    return html`<h2>Time</h2>${kv([
      [
        'Clock offset',
        Number.isFinite(off)
          ? `${off > 0 ? '+' : ''}${off.toFixed(1)} ms (the server is ${off > 0 ? 'ahead of' : 'behind'} this agent)`
          : undefined,
      ],
      [
        'Round trip',
        data.delay_ms === undefined ? undefined : `${Number(data.delay_ms).toFixed(1)} ms`,
      ],
      ['Stratum', data.stratum],
      ['Reference', data.reference ?? data.reference_id],
      ['NTP version', data.version],
    ])}
      <p class="muted">The offset is this agent's clock against the server's, corrected for the network round trip.</p>`;
  }
  if (c.type === 'udp') {
    return html`<h2>Answer</h2>${kv([
      [
        'Round trip',
        data.rtt_ms === undefined ? undefined : `${Number(data.rtt_ms).toFixed(1)} ms`,
      ],
      ['Bytes sent', data.bytes_sent],
      ['Bytes received', data.bytes_received],
    ])}
      ${typeof data.reply === 'string' ? html`<h2>What came back${data.reply_format === 'hex' ? ' (hex)' : ''}${data.reply_truncated ? ', first 512 bytes' : ''}</h2><pre class="mono card" style="white-space:pre-wrap;word-break:break-all">${data.reply}</pre>` : ''}`;
  }
  if (c.type === 'websocket') {
    return html`<h2>WebSocket</h2>${kv([['Subprotocol', data.subprotocol], ...certRows(), ['First message', data.message]])}`;
  }
  if (c.type === 'grpc') {
    return html`<h2>gRPC health</h2>${kv([
      ['Service', data.service || 'the server as a whole'],
      ['Reported status', data.serving],
      ['Call result', data.grpc_status],
      ['Protocol', data.protocol],
      ...certRows(),
    ])}`;
  }
  if (c.type === 'domain') {
    const left = Number(data.days_left);
    return html`<h2>Domain</h2>${kv([
      ['Domain', data.domain],
      [
        'Expires',
        data.expires_at
          ? `${String(data.expires_at).slice(0, 10)}${Number.isFinite(left) ? ` (${left < 0 ? `${-left} day${left === -1 ? '' : 's'} ago` : `in ${left} day${left === 1 ? '' : 's'}`})` : ''}`
          : undefined,
      ],
      ['Warns from', data.warn_days !== undefined ? `${data.warn_days} days before` : undefined],
      ['Registrar', data.registrar],
      ['Registered', data.registered_at ? String(data.registered_at).slice(0, 10) : undefined],
      ['Last changed', data.last_changed ? String(data.last_changed).slice(0, 10) : undefined],
      ['Status', (data.status as string[] | undefined)?.join(', ')],
      ['Name servers', (data.nameservers as string[] | undefined)?.join(', ')],
    ])}`;
  }
  if (c.type === 'postgres' || c.type === 'mysql') {
    return html`<h2>${c.type === 'postgres' ? 'PostgreSQL' : 'MySQL / MariaDB'}</h2>${kv([
      ['Server', data.server_version],
      ['Database', data.database],
      ['User', data.user],
      ['Login method', data.login_method],
      ['Query', data.query],
      ['Answer', data.answer],
    ])}`;
  }
  if (c.type === 'redis') {
    return html`<h2>Redis</h2>${kv([
      ['Version', data.redis_version],
      ['Role', data.role],
      [
        'Uptime',
        data.uptime_in_seconds !== undefined
          ? `${Math.round(Number(data.uptime_in_seconds) / 3600)} hours`
          : undefined,
      ],
      ['Connected clients', data.connected_clients],
      [
        'Memory used',
        data.used_memory !== undefined
          ? `${(Number(data.used_memory) / 1048576).toFixed(1)} MB`
          : undefined,
      ],
      ['Command', data.command],
      ['Answer', data.answer],
    ])}`;
  }
  if (c.type === 'mongodb') {
    return html`<h2>MongoDB</h2>${kv([
      ['Version', data.server_version],
      ['Role', data.role],
      ['Replica set', data.setName],
      ['Wire version', data.maxWireVersion],
    ])}`;
  }
  if (c.type === 'sip') {
    return html`<h2>SIP</h2>${kv([
      [
        'Answer',
        data.status_code === undefined
          ? undefined
          : `${data.status_code} ${data.reason ?? ''}`.trim(),
      ],
      [
        'Registered',
        data.registered === undefined
          ? undefined
          : data.registered
            ? `yes${data.expires_granted === undefined ? '' : `, for ${data.expires_granted} s`}${data.unregistered === false ? ' (could not be removed; it expires on its own)' : ''}`
            : 'no',
      ],
      ['Server', data.server],
      ['Transport', data.transport],
      ['Supports', data.allow],
    ])}`;
  }
  if (c.type === 'snmp') {
    const vals = (data.values ?? []) as Json[];
    const ifs = (data.interfaces ?? []) as Json[];
    const nbrs = (data.neighbors ?? []) as Json[];
    const hasOid = vals.some((x) => x.oid);
    const bps = (n: unknown) => {
      const v = Number(n);
      if (n === null || n === undefined || !Number.isFinite(v)) return '–';
      return v >= 1e9
        ? `${(v / 1e9).toFixed(2)} Gbit/s`
        : v >= 1e6
          ? `${(v / 1e6).toFixed(1)} Mbit/s`
          : v >= 1e3
            ? `${(v / 1e3).toFixed(0)} kbit/s`
            : `${Math.round(v)} bit/s`;
    };
    return html`${vals.length ? html`<h2>Values</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Name</th><th>Value</th>${hasOid ? html`<th class="mut">OID</th>` : ''}</tr></thead><tbody>${vals.map((x) => html`<tr><td style="padding-left:18px">${dot(x.ok ? 'ok' : 'bad')} ${x.name}</td><td>${x.value}</td>${hasOid ? html`<td class="mono mut">${x.oid}</td>` : ''}</tr>`)}</tbody></table></div>` : ''}
      ${
        data.cpu_load_pct !== undefined || data.memory_used_pct !== undefined
          ? kv([
              ['CPU load', data.cpu_load_pct === undefined ? undefined : `${data.cpu_load_pct}%`],
              [
                'Memory in use',
                data.memory_used_pct === undefined ? undefined : `${data.memory_used_pct}%`,
              ],
            ])
          : ''
      }
      ${Array.isArray(data.neighbors) ? html`<h2>Neighbours</h2>${nbrs.length ? html`<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Port</th><th>Connected to</th><th>Its port</th><th>Address</th><th>Learned by</th></tr></thead><tbody>${nbrs.map((x) => html`<tr><td style="padding-left:18px" class="mono">${x.local_port}</td><td>${x.name}${x.description ? html`<div class="mut small">${x.description}</div>` : ''}</td><td class="mono">${x.port ?? ''}</td><td class="mono">${x.address ?? x.chassis ?? ''}</td><td>${String(x.protocol).toUpperCase()}</td></tr>`)}</tbody></table></div>` : html`<div class="card"><div class="empty"><b>No neighbours</b>The device has learned none over LLDP or CDP. Either protocol may be off on it.</div></div>`}` : ''}
      ${ifs.length ? html`<h2>Interfaces</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Interface</th><th>State</th><th class="n">In</th><th class="n">Out</th><th class="n">Utilisation</th><th class="n">Errors/s</th><th class="n">Dropped/s</th></tr></thead><tbody>${ifs.map((i) => html`<tr><td style="padding-left:18px">${i.name}</td><td>${dot(i.up ? 'ok' : 'bad')} ${i.up ? 'up' : 'down'}</td><td class="n">${bps(i.in_bps)}</td><td class="n">${bps(i.out_bps)}</td><td class="n">${i.speed_bps ? `${Number(i.util_pct).toFixed(1)}%` : '–'}</td><td class="n">${Number.isFinite(Number(i.errors_per_s)) && i.errors_per_s !== null && i.errors_per_s !== undefined ? Number(i.errors_per_s).toFixed(1) : '–'}</td><td class="n">${i.discards_per_s === undefined || i.discards_per_s === null ? '–' : Number(i.discards_per_s).toFixed(1)}</td></tr>`)}</tbody></table></div>` : ''}`;
  }
  if (c.type === 'a2a') {
    // the paths from this agent to each of the others, as the run measured them (the mesh page draws the same for every pair at once)
    const peers = storedPaths(data.peers);
    if (!peers.length)
      return html`<h2>Paths to other agents</h2><div class="card"><div class="empty"><b>No paths were measured</b>No other agent was listening when this ran.</div></div>`;
    const WHY: Record<string, string> = {
      refused: 'The machine answered, but nothing is listening on that port.',
      filtered:
        'Nothing came back over UDP or TCP: a firewall is dropping it, or the address cannot be reached from here.',
      'udp-blocked':
        'TCP connects but UDP gets no reply: UDP is blocked on the way, or the other agent uses a different key.',
    };
    const state = (st: string) =>
      st === 'ok' ? 'answering' : st === 'bad' ? 'over a limit' : 'no answer';
    const num = (n: number | null | undefined, f: (v: number) => string) =>
      n === null || n === undefined ? html`<span class="mut">–</span>` : f(n);
    return html`<h2>Paths to other agents</h2><div class="card flush"><div class="tscroll"><table class="tbl"><thead><tr><th style="padding-left:18px">Agent</th><th>State</th><th class="n">Loss</th><th class="n">Round trip</th><th class="n">Jitter</th><th class="n">Voice quality</th><th class="n">Throughput</th></tr></thead><tbody>${peers.map(
      (
        p,
      ) => html`<tr><td style="padding-left:18px">${p.name}<div class="mut small mono">${p.host}${p.port ? `:${p.port}` : ''}</div></td>
        <td>${dot(p.status === 'ok' ? 'ok' : 'bad')} ${state(p.status)}${p.class || p.error ? html`<div class="mut small">${p.class ? WHY[p.class] : p.error}</div>` : ''}</td>
        <td class="n">${fmtLoss(p.loss)}${p.status !== 'unreachable' && p.fwd !== null && p.ret !== null ? html`<div class="mut small">out ${fmtLoss(p.fwd)} · back ${fmtLoss(p.ret)}</div>` : ''}<div class="mut small">${p.received} of ${p.sent} came back</div></td>
        <td class="n">${num(p.rtt, fmtLatency)}${p.rttMin !== null && p.rttMax !== null ? html`<div class="mut small">${fmtLatency(p.rttMin)} to ${fmtLatency(p.rttMax)}</div>` : ''}${p.oneWay !== null ? html`<div class="mut small" title="Half the fastest round trip. It is the one-way delay only if both directions take the same time.">about ${fmtLatency(p.oneWay)} each way</div>` : ''}</td>
        <td class="n">${num(p.jitter, fmtLatency)}${p.spreadFwd !== null && p.spreadRet !== null ? html`<div class="mut small" title="Slowest minus fastest delay each way. The two machines' clocks differ, so only the variation is known, not the delay itself.">spread there ${fmtLatency(p.spreadFwd)} · back ${fmtLatency(p.spreadRet)}</div>` : ''}</td>
        <td class="n">${num(p.mos, (v) => v.toFixed(1))}</td>
        <td class="n">${p.up || p.down ? `${p.up ?? '–'} up · ${p.down ?? '–'} down Mbit/s` : html`<span class="mut">–</span>`}</td></tr>`,
    )}</tbody></table></div></div>`;
  }
  if (c.type === 'perf') {
    if (data.mode === 'bandwidth')
      return html`<h2>Bandwidth</h2>${kv([
        ['Upload', `${data.upload_mbps} Mbit/s`],
        ['Download', `${data.download_mbps} Mbit/s`],
      ])}`;
    const mos = Number(data.mos);
    return html`<h2>${data.mode === 'latency' ? 'Latency and loss' : 'Voice quality'}</h2>${kv([
      ['Packets', `${data.received} of ${data.sent} came back`],
      ['Loss', `${data.loss_pct}%`],
      [
        'Round trip min / average / max',
        `${data.rtt_min_ms} / ${data.rtt_avg_ms} / ${data.rtt_max_ms} ms`,
      ],
      ['Jitter', `${data.jitter_ms} ms`],
      ...(data.mode === 'latency'
        ? []
        : [
            [
              'Estimated quality (MOS)',
              `${mos.toFixed(2)} ${mos >= 4.3 ? 'excellent' : mos >= 4 ? 'good' : mos >= 3.6 ? 'fair' : mos >= 3.1 ? 'poor' : 'bad'}`,
            ] as [string, unknown],
          ]),
      ['Out of order / duplicates', `${data.out_of_order} / ${data.duplicates}`],
      ...(data.discards === undefined
        ? []
        : [
            ['Late packets discarded', `${data.discards} (${data.discard_pct}%)`] as [
              string,
              unknown,
            ],
          ]),
    ])}
      <p class="muted">MOS is estimated from delay, jitter and loss (lost plus late-discarded packets) with the ITU E-model for a G.711 call. It is a guide, not a listening test.</p>`;
  }
  if (c.type === 'dns' && Array.isArray(data.path)) {
    return html`<h2>Trace</h2>${kv([
      [
        'Queries sent',
        data.queries === undefined
          ? undefined
          : `${data.queries}${Number(data.failed_queries) ? `, ${data.failed_queries} without a usable answer` : ''}`,
      ],
      [
        'Answered by',
        data.final_server === undefined
          ? undefined
          : `${data.final_server} in ${fmtMs(data.final_ms)}`,
      ],
    ])}<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Zone</th><th>Server</th><th>Result</th><th class="n">Time</th></tr></thead><tbody>${(data.path as Json[]).map((h) => html`<tr><td style="padding-left:18px" class="mono">${h.zone}</td><td class="mono">${h.server}</td><td>${h.result}</td><td class="n">${fmtMs(h.ms)}</td></tr>`)}</tbody></table></div>
      ${(data.name_servers ?? []).length ? html`<h2>Authoritative servers for ${data.zone}</h2><div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Server</th><th>Answer</th><th>Zone serial</th><th class="n">Time</th></tr></thead><tbody>${(data.name_servers as Json[]).map((n) => html`<tr><td style="padding-left:18px">${n.error ? dot('bad') : dot('ok')} ${n.host}</td><td>${n.error ?? (n.answers ?? []).join(', ')}</td><td class="mono">${n.serial ?? ''}</td><td class="n">${fmtMs(n.ms)}</td></tr>`)}</tbody></table></div>` : ''}`;
  }
  if (c.type === 'dns' && data.signed !== undefined) {
    return html`<h2>DNSSEC</h2>${kv([
      ['Signed', data.signed ? 'yes' : 'no'],
      ['Validated by the resolver', data.validated ? 'yes' : 'no'],
      ['Signed by', data.signer],
      [
        'Algorithm / key',
        data.algorithm === undefined ? undefined : `${data.algorithm} / ${data.key_tag}`,
      ],
      [
        'Signatures expire',
        data.signature_expires
          ? `${new Date(data.signature_expires).toLocaleDateString()} (in ${data.days_left} days)`
          : undefined,
      ],
      [
        'DS record at the parent',
        data.ds_in_parent === undefined ? undefined : data.ds_in_parent ? 'yes' : 'no',
      ],
      ['Resolver', data.resolver],
      ['Answer', (data.answers ?? []).join(', ')],
    ])}
      <p class="muted">Validation is the resolver's verdict (the AD flag). This check reads the signatures and their expiry itself.</p>`;
  }
  if (c.type === 'dns' && data.resolvers) {
    return html`<h2>Resolvers</h2><div class="card"><table class="tbl"><thead><tr><th>Resolver</th><th>Answer</th><th class="n">Time</th></tr></thead><tbody>${(data.resolvers as Json[]).map((r) => html`<tr><td class="mono">${r.server}</td><td>${r.error ? html`<span style="color:var(--bad)">${r.error}</span>` : (r.answers ?? []).join(', ')}</td><td class="n">${fmtMs(r.ms)}</td></tr>`)}</tbody></table></div>`;
  }
  if (c.type === 'dns' && data.answers)
    return html`<h2>Answer</h2>${kv([
      ['Record', data.record_type],
      ['Values', (data.answers as string[]).join(', ')],
      ['Answer code', data.rcode],
      ['Resolver', data.resolver],
      ['Sent over', data.transport ? String(data.transport).toUpperCase() : undefined],
      [
        'Answered as',
        data.authoritative === undefined
          ? undefined
          : data.authoritative
            ? 'the server that owns the zone'
            : 'a resolver (not authoritative)',
      ],
    ])}`;
  if (Array.isArray(data.assertions) && data.assertions.length) {
    return html`<h2>Assertions</h2><div class="card">${(data.assertions as Json[]).map((a) => html`<div class="rule">${dot(a.ok ? 'ok' : 'bad')}<div class="grow"><span class="mono">${a.text}</span></div><span class="muted">${a.ok ? 'passed' : `got ${a.got}`}</span></div>`)}</div>`;
  }
  return '';
}

/** How to call a heartbeat check: the address, and what to put in a cron line, a script or a Kubernetes CronJob. */
export function heartbeatCard(c: CheckRow, base: string) {
  const url = `${base}/ping/${c.ping_token}`;
  const every = Number(c.interval_seconds);
  const grace = Number(c.config?.grace_seconds ?? 60);
  const span = (s: number) =>
    s < 120
      ? `${s} seconds`
      : s < 7200
        ? `${Math.round(s / 60)} minutes`
        : `${Math.round(s / 3600)} hours`;
  return html`<div class="card"><h2>Ping address</h2>
    <p>Your job calls this address when it finishes. The check fails when no call arrives within <b>${span(every)}</b> plus <b>${span(grace)}</b> of grace, and recovers on the next call. ${c.hb_last_ping ? html`Last call ${when(c.hb_last_ping)}.` : html`<b>No call yet.</b>`}</p>
    <pre class="mono code" data-copy="the ping URL" style="white-space:pre-wrap;word-break:break-all;user-select:all">${url}</pre>
    <h3>Use it</h3>
    <pre class="mono code" data-copy="the command" style="white-space:pre-wrap">0 2 * * *  /usr/local/bin/backup.sh && curl -fsS -m 10 --retry 3 ${url} &gt;/dev/null</pre>
    <ul class="tight"><li><b>Time a job:</b> call <span class="mono">${url}/start</span> first; the check then records how long it took.</li>
      <li><b>Report a failure now:</b> call <span class="mono">${url}/fail</span>, with <span class="mono">?msg=disk full</span> or a body that says why.</li>
      <li>GET, POST and HEAD all work. The address is a secret: anyone who has it can make this check pass, so keep it out of public places. Delete and recreate the check to get a new one.</li></ul></div>`;
}

/** The check, and the name of the environment it runs in. */
export type CheckWithEnvironment = CheckRow & { environment_name: string | null };

/** Each agent's latest run of the check: the column `run_latest` keeps, and how long ago it was. */
export type LatestRunRow = Pick<
  RunLatestRow,
  'uid' | 'agent_site' | 'status' | 'error' | 'duration_ms' | 'dest_loss_pct'
> & { agent_id: string; age: string };

/** One of the check's runs, with what the charts and the retry marks read. */
export type CheckRunRow = RunListRow &
  Pick<RunRow, 'dest_loss_pct'> &
  Partial<Pick<RunRow, 'retry' | 'manual' | 'maintenance'>>;

/** A run whose path to the target differed from the one before it. */
export interface PathChange {
  uid: string;
  ts: Date;
  agent_id: string;
  path_sig: string;
  prev: string;
}

export function checkDetailPage(
  u: User,
  d: {
    base?: string;
    /** What real visitors and employees' devices see of the same site. */
    beyond?: Beyond | null;
    check: CheckWithEnvironment;
    latest: LatestRunRow[];
    runs: CheckRunRow[];
    changes: PathChange[];
    assigned: Pick<AgentRow, 'name'>[];
    overview?: Overview | null;
    /** The period the page is about, and its headline numbers. */
    win: CheckWindow;
    stats: WindowStats;
    rangeSpec?: SeriesPart | null;
    grid?: LocationGrid | null;
    /** a "slower than usual" rule covers this check */
    slowRule?: boolean;
    limits?: ChartLimit[];
    /** What the check is built from: its test, variables, secrets and saved proxy. */
    uses?: CheckUses | null;
    /** Which browser settings are in effect and where each comes from (a browser check). */
    origin?: Raw | '';
    /** The chart of the Transaction tab for the kinds of check other than a browser test: the transaction time with each phase beside it. */
    txSpec?: SeriesPart | null;
    netSpec?: SeriesPart | null;
    netOverview?: Overview | null;
    netSeen?: NetSeen | null;
    sitesAssigned?: { site: string; every_agent: boolean }[];
    sel?: SelRun | null;
    stepHistory?: StepPoint[];
    agents?: string[];
    agentHue?: Record<string, string>;
    alerting?: string[];
    agentRuns?: CheckRunRow[];
    bands?: Band[];
    events?: ChartEvent[];
    alerts?: CheckAlerts;
    versions?: VersionRow[];
    current?: Snapshot | null;
    /** For an API check: how much of the flow worked and how long it took, averaged over the last day. */
    apiStats?: { completion: number | null; transactionMs: number | null; runs: number } | null;
    /** For a browser check: which timeout and screenshot setting wins, from its test and the repository's configuration. */
    settings?: Raw;
    /** The page was opened on one particular run (a link to a run), not on whoever reported last. */
    opened?: boolean;
    /** What an action that came back here (accepting a picture as the baseline) has to say. */
    flash?: { ok?: string; err?: string };
    /** The team's agents for Run with options. */
    runChoices?: RunChoice[];
  },
) {
  const c = d.check;
  // the headline numbers are about the period the chart shows (the same rule as everywhere else: runs started by hand and runs in maintenance are left out)
  const ws = d.stats;
  const okRate = ws.runs ? (100 * ws.passed) / ws.runs : null;
  const last = d.runs[0];
  const st: 'ok' | 'bad' | 'off' =
    !c.enabled || !last ? 'off' : last.status === 'failed' ? 'bad' : 'ok';
  const sel = d.sel ?? null;
  const latestOf = new Map<string, string>(
    d.latest.map((r) => [String(r.agent_id), String(r.status)]),
  );
  const agent = sel?.run.agent_id as string | undefined;
  // the Transaction tab is where one run is looked at, for every kind of check that has runs (a heartbeat has its own card)
  const hasSteps =
    c.type !== 'heartbeat' &&
    (c.type === 'browser' ||
      c.type === 'http' ||
      c.type === 'api' ||
      (d.stepHistory?.length ?? 0) > 0 ||
      !!sel);
  // Network tab: the route taken and the path to a proxy, the same for every kind of check that has one.
  const tab = (id: string, label: string, count?: number) =>
    html`<button type="button" role="tab" data-tab="${id}">${label}${count === undefined ? '' : html` <span class="n">${count}</span>`}</button>`;
  const showNet = !!sel && (hasNetwork(sel, sel.run) || PATH_TYPES.includes(c.type));
  const hasNet = !!sel && hasNetwork(sel, sel.run); // every type that has a path shows it in the same place
  // Picking a run keeps you on this page: the run's own time, steps and details are swapped in place (public/runpick.js).
  const picks = c.type !== 'browser' && c.type !== 'heartbeat';
  const hasRunPage = c.type !== 'heartbeat'; // a heartbeat's runs are pings: there is nothing more to open
  const pickUrl = (uid: string) => `/checks/${c.id}?run=${encodeURIComponent(uid)}#transaction`;
  // One page per check: the chart carries every measure (the transaction, its steps and the network ones) behind one choice, and what a run shows
  // (its timing, its exchange, its path) comes beneath it, so nothing is shown twice and nothing hides behind a tab.
  // the chart follows what the check's runs measured lately, so a run without a path (or a failed one) does not hide the history of the others
  const ns = d.netSeen;
  const netOpts =
    sel && ns && (hasNet || ns.path || ns.proxy || ns.tcp || ns.jitter || ns.hops)
      ? netOptions(ns)
      : null;
  const chartSpec = d.txSpec ?? d.rangeSpec;
  const chartOverview = d.overview;
  const empty = (t: string, m: string) =>
    html`<div class="card"><div class="empty"><b>${t}</b>${m}</div></div>`;
  return layout(
    c.name,
    u,
    '/checks',
    html`
    <div class="head"><div><div class="sp" style="gap:12px;flex-wrap:nowrap">${dot(st)}<h1>${c.name}</h1><span class="chip">${typeLabel(c.type)}</span>${c.environment_name ? html`<span class="chip env" title="Uses this environment's variable values">${c.environment_name}</span>` : ''}${(c.tags ?? []).map((t: string) => tagChip(t))}${c.enabled ? '' : html`<span class="badge muted">Paused</span>`}${c.type === 'heartbeat' ? '' : html`<span class="nextrun" data-nextrun="${c.id}" data-interval="${c.interval_seconds}" role="status" aria-live="off" hidden></span>`}</div>
      <div class="sub"><span class="mono">${c.target}</span>${c.type === 'browser' && typeof c.config?.spec === 'string' && c.config.spec ? html` · test <a class="mono" href="/tests/open?spec=${encodeURIComponent(c.config.spec)}" title="Open this test">${c.config.spec.replace(/\.spec\.(ts|js)$/, '')}</a>` : ''}</div></div>
      <div class="right">${can(u, 'checks.run') && c.type !== 'heartbeat' ? html`<form class="inline" method="post" action="/checks/${c.id}/run-now"><button title="Run a test now on every assigned agent and watch it. It is a test: it does not count toward alerts or availability.">${icon('play', 14)}Run now</button></form>${runOptionsPanel(c, d.runChoices ?? [])}` : ''}${can(u, 'checks.edit') ? html`<a class="btn" href="/checks/${c.id}/edit">Edit</a><form class="inline" method="post" action="/checks/${c.id}/duplicate"><button title="Create a paused copy">Duplicate</button></form>` : ''}${can(u, 'snapshots.edit') ? html`<a class="btn" href="/checks/${c.id}/share" title="A read-only link to a frozen view of this check">Share</a>` : ''}</div></div>

    ${
      c.type === 'heartbeat'
        ? ''
        : html`<div data-runpart="runbar" data-run="${sel?.run.uid ?? ''}"><div class="runbar card tight"><div class="sp" style="gap:14px">
      ${(d.agents?.length ?? 0) > 1 ? html`<span class="mut" id="runfrom" title="The score, steps, requests and screenshots below come from this agent's run. The numbers and the chart cover every agent.">Run shown from</span><div class="seg" role="group" aria-labelledby="runfrom">${d.agents!.map((a) => html`<a data-keephash href="/checks/${c.id}?agent=${encodeURIComponent(a)}" class="${[a === agent ? 'on' : '', latestOf.get(a) === 'failed' ? 'failing' : ''].join(' ').trim()}" title="${`Show ${a}'s latest run below${latestOf.has(a) ? ` (it ${latestOf.get(a)})` : ''}`}">${d.agentHue?.[a] ? html`<i class="aswatch" style="background:${d.agentHue[a]}" aria-hidden="true"></i>` : latestOf.has(a) ? dot(latestOf.get(a) === 'passed' ? 'ok' : 'bad') : ''}${a}${latestOf.get(a) === 'failed' ? html`<span class="sr-only"> (latest run failed)</span>` : ''}${d.alerting?.includes(a) ? html`<span class="badge bad" title="An alert is firing for this agent">Alerting</span>` : ''}</a>`)}</div>` : html`<span class="mut">Run shown from</span><b>${agent ?? 'no runs yet'}</b>`}
      ${
        sel
          ? html`<span class="mut">${d.opened ? 'Run' : 'Latest run'}</span>${when(sel.run.ts)}${badge(sel.run.status)}${picks && sel.run.check_version ? html`<a class="chip" href="#history" title="The version of the check's settings this run used">check v${sel.run.check_version}</a>` : ''}<a class="btn sm cmp-link" href="/runs/${encodeURIComponent(sel.run.uid)}/compare" title="Set this run beside another run of the check and see every difference">${sel.run.status === 'passed' ? 'Compare…' : 'Compare with last good run'}</a>${
              c.type === 'browser'
                ? d.opened
                  ? html`<a href="/checks/${c.id}?agent=${encodeURIComponent(sel.run.agent_id ?? '')}#transaction" class="right">Back to the latest run</a>`
                  : ''
                : html`${d.opened ? html`<a href="/checks/${c.id}?agent=${encodeURIComponent(sel.run.agent_id ?? '')}#transaction" class="btn sm right" data-pick>Back to the latest run</a>` : ''}${c.type === 'http' || c.type === 'api' ? '' : html`<a href="/runs/${sel.run.uid}" class="btn sm right">Full run page</a>`}`
            }`
          : ''
      }</div>${(d.agents?.length ?? 0) > 1 && sel ? html`<p class="runbar-note mut small">Below: the run from <b>${agent}</b>. The numbers and the chart cover all ${d.agents!.length} agents; on the chart, click an agent's name to hide or show its line.</p>` : ''}</div>
      ${
        sel && picks
          ? html`${sel.story ? '' : runError(sel.run.error, sel.run.extra?.data?.failed_phase)}${sel.why && !sel.story ? html`<div class="note" role="status"><b>What this points at.</b> ${sel.why}</div>` : ''}${(() => {
              const dg = diagnose(
                sel.run.extra?.data,
                sel.run.status,
                Object.fromEntries(
                  normalizeSteps(sel.steps ?? [])
                    .filter(
                      (x) => String(x.step).toLowerCase() !== 'total' && typeof x.ms === 'number',
                    )
                    .map((x) => [String(x.step), Number(x.ms)]),
                ),
              );
              if (sel.story)
                return failureCard(sel.story, { diagnosis: dg?.sentence, error: sel.run.error });
              return dg
                ? html`<div class="note" role="status" data-diagnosis><b>Where to look first.</b> ${dg.sentence}</div>`
                : '';
            })()}${sel.changes && !sel.story ? html`<div class="note" role="status">${sel.changes}. <a href="/changes">See changes</a></div>` : ''}`
          : ''
      }</div>`
    }

    ${d.flash?.err ? html`<div class="err" role="alert">${d.flash.err}</div>` : ''}${d.flash?.ok ? html`<div class="note" role="status">${d.flash.ok}</div>` : ''}
    ${picks ? raw('<div data-runpick hidden></div>') : ''}

    <section class="csec" id="overview" data-section="overview">
      ${c.type === 'heartbeat' ? heartbeatCard(c, d.base ?? '') : ''}
      <div data-runpart="score">${scoreBlock(sel?.score)}
      <div class="grid" data-rangepart="kpis">
        ${(() => {
          const ah = c.type === 'api' ? apiHeadline(sel?.run.extra?.data) : null;
          if (!ah) return '';
          const tone =
            ah.completion === null
              ? ''
              : ah.completion >= 100
                ? 'ok'
                : ah.completion >= 50
                  ? 'warn'
                  : 'bad';
          const day = d.apiStats?.runs ? d.apiStats : null;
          return html`<div class="kpi ${tone}" title="The steps that passed, of all the steps in the check. Steps after a failure are not tried."><span class="v">${ah.completion === null ? '–' : fmtLoss(ah.completion)}</span><span class="l">Completed, latest run (${ah.passed} of ${ah.total} steps)${day && day.completion !== null ? html`<br>${fmtLoss(day.completion)} on average over 24 h` : ''}</span></div>
          <div class="kpi" title="The time of all the requests together."><span class="v">${fmtLatency(ah.transactionMs)}</span><span class="l">Transaction time, latest run${day && day.transactionMs !== null ? html`<br>${fmtLatency(day.transactionMs)} on average over 24 h` : ''}</span></div>`;
        })()}
        <div class="kpi ${st === 'bad' ? 'bad' : st === 'ok' ? 'ok' : ''}"><span class="v">${(() => {
          if (!last) return 'No data';
          const n = latestOf.size;
          const bad = [...latestOf.values()].filter((v) => v === 'failed').length;
          if (n <= 1 || bad === 0)
            return last.status === 'passed' || bad === 0 ? 'Passing' : 'Failing';
          return bad === n ? 'Failing' : `Failing on ${bad} of ${n}`;
        })()}</span><span class="l">${last ? (latestOf.size > 1 ? `Latest run, ${latestOf.size} agents` : 'Latest result') : 'Waiting for the first run'}</span></div>
        <div class="kpi"><span class="v">${pctTxt(okRate)}</span><span class="l">Success, ${d.win.label} (${ws.runs.toLocaleString('en-US')} run${ws.runs === 1 ? '' : 's'}${(d.agents?.length ?? 0) > 1 ? `, ${d.agents!.length} agents` : ''})</span></div>
        <div class="kpi"><span class="v">${fmtMs(ws.p50)}</span><span class="l">Median response, ${d.win.label}</span></div>
        <div class="kpi"><span class="v">${p95Of(ws.p95, ws.timed)}</span><span class="l">95th percentile, ${d.win.label}</span></div>
        ${(() => {
          if (Number(d.check.config?.retries ?? 0) <= 0) return '';
          const fl = ws.flaky;
          return html`<div class="kpi ${fl ? 'warn' : ''}" title="Runs that passed only after a retry"><span class="v">${ws.runs ? `${((100 * fl) / ws.runs).toFixed(fl && fl / ws.runs < 0.1 ? 1 : 0)}%` : '–'}</span><span class="l">Flaky, ${d.win.label}</span></div>`;
        })()}
      </div></div>
      ${missingBanner(d.uses)}
    </section>

    <div class="tabbar" role="tablist" aria-label="Sections of this check" data-def="performance">${tab('performance', 'Performance')}${showNet ? tab('network', 'Network') : ''}${tab('alerts', 'Alerts', d.alerts?.firing.length || undefined)}${tab('runs', 'Runs', d.runs.length)}${tab('history', 'History', d.versions?.length || undefined)}${tab('settings', 'Settings')}</div>

    <div class="panel" data-panel="performance">
    <section class="csec" id="chart" data-section="chart">
      ${
        !hasSteps
          ? html`<h2>${c.type === 'traceroute' ? 'End-to-end latency' : 'Response time'}</h2>${d.overview && d.rangeSpec ? rangedLatency(String(d.check.id), d.overview, d.rangeSpec, d.bands ?? [], d.events ?? [], { select: hasRunPage, limits: d.limits }) : html`<div class="card">${latencyChart(d.runs, d.bands ?? [], String(d.check.id), d.events ?? [])}</div>`}`
          : html`<h2>Performance</h2>
        <div class="txtop"><label for="txmetric">Measure</label><select id="txmetric" multiple size="6" data-picker data-pct-label="Share of runs" data-max="${MAX_METRICS}" aria-label="What the chart shows (choose several measures in the same unit to compare them)">
          ${
            c.type === 'browser'
              ? html`<option value="total" data-unit="ms" ${raw('selected')}>Transaction time</option>${(sel?.steps ?? []).filter((x) => String(x.step).toUpperCase() !== 'TOTAL').map((x) => html`<option value="step:${x.step}" data-unit="ms">Step: ${stepLabel(x.step, 'browser')}</option>`)}
          ${(sel?.steps ?? []).filter((x) => String(x.step).toUpperCase() !== 'TOTAL').length ? html`${(sel?.steps ?? []).filter((x) => String(x.step).toUpperCase() !== 'TOTAL').map((x) => html`<option value="stepok:${x.step}" data-unit="pct">Step succeeded: ${stepLabel(x.step, 'browser')}</option>`)}` : ''}
          <option value="requests" data-unit="count">Requests per run</option><option value="failed_requests" data-unit="count">Failed requests per run</option>
          ${(() => {
            const have = VITALS.filter((v) =>
              (sel?.perf ?? []).some((p) => p[v.key] !== null && p[v.key] !== undefined),
            );
            return have.length
              ? html`<optgroup label="Web vitals">${have.map((v) => html`<option value="vital:${v.key}" data-unit="${v.unit}">${v.short}: ${v.name}</option>`)}</optgroup>`
              : '';
          })()}`
              : html`<option value="total" data-unit="ms" ${raw('selected')}>${c.type === 'traceroute' ? 'End-to-end latency' : 'Transaction time'}</option>${arrangeSteps(
                  normalizeSteps(sel?.steps ?? []),
                )
                  .filter((x) => String(x.step).toUpperCase() !== 'TOTAL')
                  .map(
                    (x, i) =>
                      html`<option value="step:${x.step}" data-unit="ms" ${i + 1 < MAX_METRICS ? raw('selected') : ''}>${stepLabel(x.step, c.type)}</option>`,
                  )}${
                  c.type === 'http'
                    ? html`<option value="ttfb" data-unit="ms">Time to first byte</option><option value="size" data-unit="count">Response size (bytes)</option><option value="redirects" data-unit="count">Redirects per run</option><option value="status" data-unit="count">HTTP status code</option><option value="statusclass:2xx" data-unit="pct">Answers in 2xx (% of runs)</option><option value="statusclass:3xx" data-unit="pct">Answers in 3xx (% of runs)</option><option value="statusclass:4xx" data-unit="pct">Answers in 4xx (% of runs)</option><option value="statusclass:5xx" data-unit="pct">Answers in 5xx (% of runs)</option>`
                    : c.type === 'ping'
                      ? html`${(['ping:min', 'ping:avg', 'ping:max'] as const).map((k) => html`<option value="${k}" data-unit="ms">${PING_METRICS[k].label}</option>`)}${(['ping:sent', 'ping:received'] as const).map((k) => html`<option value="${k}" data-unit="count">${PING_METRICS[k].label}</option>`)}`
                      : ''
                }`
          }
          </select>
          ${d.slowRule === false && can(u, 'alerts.edit') ? html`<a class="btn sm right" href="/alerts/rules/new?template=slow&amp;check=${c.id}" title="An alert when runs are slower than the usual range, judged for each hour of the week, so there is no number to pick">Alert me when slower than usual</a>` : ''}</div>
        ${chartOverview && chartSpec ? rangedLatency(String(d.check.id), chartOverview, chartSpec, d.bands ?? [], d.events ?? [], { id: 'txchart', select: true, metric: 'txmetric', limits: d.limits, agent }) : empty('No runs yet', 'The chart appears after the first run. Press Run now to start one.')}`
      }
    </section>
    ${
      d.grid && d.grid.rows.length > 1
        ? html`<section class="csec" id="places" data-section="places"><h2>Every location <span class="mut">${d.grid.rows.length} places, ${d.win.label}</span></h2>
      <p class="mut" style="margin:0 0 8px">A red row is trouble at one place; a red column is trouble everywhere at once. Click a cell to open that run.</p>
      <div class="card" data-locgrid="${c.id}">${locationGridHtml(String(c.id), d.grid)}</div></section>`
        : ''
    }
    ${d.beyond ? beyondCard(d.beyond) : ''}

    ${
      hasSteps
        ? html`<section class="csec" id="transaction" data-section="transaction">
      ${
        c.type === 'browser'
          ? html`<div class="txview" data-check="${c.id}" data-agent="${agent ?? ''}" ${d.opened && sel ? html`data-uid="${sel.run.uid}"` : ''} data-chart="txchart">${sel ? html`<noscript>${waterfallCard(sel, sel.run)}</noscript>` : ''}</div>
        ${sel ? html`<div id="run-details" class="rundetails" data-check="${c.id}" data-uid="${sel.run.uid}">${runDetails({ run: sel.run, files: sel.files, perf: sel.perf, visual: sel.visual, why: sel.why, changes: sel.changes, story: sel.story, expectQuality: c.type === 'browser' && c.config?.quality !== false }, can(u, 'checks.edit'))}</div>` : ''}
        <div data-runpart="details">${detailsCard(c, sel?.run)}</div>`
          : html`<div data-runpart="steps">${
              sel
                ? html`${c.type === 'api' ? '' : stepsCard(sel, sel.run)}${c.type === 'http' ? exchangeCard(sel.run.extra?.data, sel.run.duration_ms) || html`<p class="mut small emptyline">No request or response was recorded for this run (older runs, and runs that stopped before sending, have none).</p>` : ''}${perfCard(sel, sel.run)}${(() => {
                    const specific = detailsCard(c, sel.run);
                    return html`${specific}${resultData(sel.run.extra?.data, !!String(specific))}`;
                  })()}`
                : empty('No runs yet', 'Press Run now to start one.')
            }</div>`
      }
    </section>`
        : ''
    }
    </div>

    <div class="panel" data-panel="network">
    ${
      netOpts && d.netSpec && d.netOverview
        ? html`<section class="csec" id="netseries" data-section="netseries">
        <div class="txtop"><label for="netmetric">Measure</label><select id="netmetric" multiple size="6" data-picker data-pct-label="Loss" data-max="${MAX_METRICS}" aria-label="What the chart shows (choose several measures in the same unit to compare them)">
          ${netOpts.options.map((o) => html`<option value="${o.value}" data-unit="${o.unit}" ${netOpts.defaults.includes(o.value) ? raw('selected') : ''}>${o.label}</option>`)}</select>
          <span class="mut">Click a point to see the route at that moment. Drag to pick a period.${netOpts.options.some((o) => o.value.startsWith('proxy:')) ? ' Through a proxy, its loss is drawn beside the destination’s.' : ''}</span></div>
        ${rangedLatency(String(d.check.id), d.netOverview, d.netSpec, d.bands ?? [], d.events ?? [], { id: 'netchart', select: true, metric: 'netmetric', agent })}</section>`
        : ''
    }
    ${
      !hasNet && sel && PATH_TYPES.includes(c.type)
        ? html`<section class="csec" id="network" data-section="network"><h2>Network path</h2>${empty('No network path in this run', c.config?.network_path === false ? 'Showing the network path is turned off for this check. Turn it on in Edit.' : 'The agent did not report the route for this run. It is measured on its own for the next ones, and needs the agent to be allowed to send probes (see the agent’s network permissions).')}</section>`
        : ''
    }
    ${
      hasNet
        ? html`<section class="csec" id="network" data-section="network">
      <div data-runpart="network" data-run="${sel?.run.uid ?? ''}">${sel ? networkCards(sel, sel.run, !!d.opened, false) : ''}</div>
      ${
        c.type === 'traceroute' && d.changes.length
          ? html`<h2>Path changes</h2><div class="card"><ul class="tl">
        ${d.changes.map((x) => html`<li>${dot('warn')}<div><a href="/runs/${x.uid}">Traffic took a different AS path</a><small>${x.agent_id} · ${when(x.ts)}</small></div></li>`)}</ul></div>`
          : ''
      }
    </section>`
        : ''
    }
    </div>

    <div class="panel" data-panel="alerts">${d.alerts ? checkAlertsPanel(u, String(c.id), d.alerts) : ''}</div>

    <div class="panel" data-panel="runs"><section class="csec" id="runs" data-section="runs">${picks ? html`<p class="mut" style="margin:0 0 8px">Click a run to open it in Performance${showNet ? ' and Network' : ''}.</p>` : ''}${runsTable(d.runs.slice(0, 100), false, picks ? pickUrl : hasRunPage ? undefined : () => '', 10)}</section>
    </div>
    <div class="panel" data-panel="settings"><section class="csec" id="settings" data-section="settings">${checkSettings(
      c,
      {
        uses: hasUses(d.uses) ? usesRow(d.uses) : '',
        origin: d.origin ?? '',
        limits: d.settings
          ? html`<details class="adv" id="specsettings"><summary><b>Time limits and screenshots</b> <span class="mut">for ${c.config?.spec}</span></summary>${d.settings}</details>`
          : '',
      },
      c.all_agents
        ? 'every agent'
        : [
            ...(d.sitesAssigned ?? []).map(
              (x) => `${x.site} (${x.every_agent ? 'every agent' : 'one agent per run'})`,
            ),
            ...d.assigned.map((a) => a.name),
          ].join(', ') || 'no agents',
      can(u, 'checks.edit'),
      c.environment_name,
    )}</section></div>
    <div class="panel" data-panel="history"><section class="csec" id="history" data-section="history">${historyPanel(u, d.check, d.versions ?? [], d.current ?? null)}</section></div>
    <script>${raw(PAGE_SCRIPT)}</script>`,
  );
}
