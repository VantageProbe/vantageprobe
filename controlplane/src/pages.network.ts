import { html, fmtLatency, fmtLatencyRange, fmtLoss, type Raw } from './views';
import type { Json } from './views';
import type { RunRow } from './dbtypes';
import type { HopRow as PathHopRow } from './pathspec';
import { awaitsPath } from './pathwait';
import { hopsCard, measuredAt, pathSection, proxyOfPath, type RunBits } from './pages.runblocks';

/**
 * Everything a run says about the network, in one place and one voice: the proxy it went through (when it did), the path to the proxy or to the
 * destination, and why there is no path when one could not be measured. A run page and a check's Network tab both call this, so the same data
 * can never be drawn two ways, and a check with a path note but no hops (a trace that could not resolve its target) still says so on screen
 * instead of keeping it in the raw data.
 */
const sentence = (t: string): string => (t ? t[0].toUpperCase() + t.slice(1) : t);

export const networkNote = (r: RunRow | undefined): string => {
  const n = (r?.extra as { data?: { path_note?: unknown } } | null)?.data?.path_note;
  return typeof n === 'string' ? n : '';
};

/** What of a run is still to come, or never came, in a sentence: its network path, or the numbers of its proxy when the path is there already. */
const missing = (r: RunRow, hasPath: boolean): string => {
  if (!r.path_pending) return '';
  if (awaitsPath(r))
    return hasPath
      ? 'The proxy is still being measured.'
      : 'The network path of this run is still being measured.';
  return `${hasPath ? 'The measurement of the proxy' : 'The network path of this run'} never arrived. The agent may have been stopped or cut off while it was being measured.`;
};

/** Why a run shows no network path, in a sentence; nothing when the run does not say. */
export const whyNoPath = (r: RunRow): string => missing(r, false) || sentence(networkNote(r));

/** Whether a run has anything to show about the network. */
export const hasNetwork = (d: { hops: unknown[] }, r: RunRow | undefined): boolean =>
  d.hops.length > 0 ||
  !!r?.path_pending ||
  !!(r?.extra as { data?: { proxy?: unknown } } | null)?.data?.proxy ||
  !!(r?.extra as { data?: { tcp?: unknown } } | null)?.data?.tcp ||
  networkNote(r) !== '';

/** How the proxy answered: the probes sent to its own address, in the same units as every other latency on the page. */
const proxyFacts = (r: RunRow, px: Json, dated: boolean): Raw =>
  html`<h2>Proxy</h2>${dated ? measuredAt(r) : ''}<div class="card"><div class="facts">
    <div><span>Proxy</span><span class="mono">${px.address}</span></div>
    ${typeof px.note === 'string' && px.note ? html`<div><span>Used for</span>${px.note}</div>` : ''}
    ${px.sent ? html`<div><span>Probes</span>${px.received ?? 0} of ${px.sent} answered</div><div><span>Loss</span>${fmtLoss(px.loss_pct ?? 0)}</div>` : ''}
    ${
      px.avg_ms !== undefined
        ? html`<div><span>Latency min / average / max</span>${fmtLatencyRange([px.min_ms, px.avg_ms, px.max_ms])}</div><div><span>Jitter</span>${fmtLatency(px.jitter_ms ?? 0)}</div>`
        : ''
    }
    ${px.error ? html`<div><span>Problem</span>${px.error}</div>` : ''}</div></div>`;

/**
 * What the packets of a failed run showed, when the check asked to keep them: the sentence, the counts and the capture file. Where nothing was captured it
 * says why (an agent that may not open a packet socket, a host with no address), so a missing file is not a mystery.
 */
export function captureCard(r: RunRow, cap: unknown): Raw | '' {
  if (!cap || typeof cap !== 'object') return '';
  const c = cap as {
    captured?: boolean;
    reason?: string;
    file?: string;
    hosts?: string[];
    summary?: Record<string, unknown>;
  };
  if (!c.captured)
    return html`<h2>Packets</h2><div class="card"><p class="mut" style="margin:0">No packets were kept: ${String(c.reason ?? 'the capture did not start')}.</p></div>`;
  const s = c.summary ?? {};
  const n = (k: string) => Number(s[k] ?? 0);
  return html`<h2>Packets</h2><div class="card"><p style="margin:0 0 8px">${String(s.verdict ?? '')}</p>
    <p class="mut small" style="margin:0">${n('packets')} packets to and from ${(c.hosts ?? []).join(', ')} · ${n('syn_sent')} connection attempts · ${n('syn_acks')} answered · ${n('resets_received')} resets received · ${n('retransmits')} sent again. Headers only, never the content. ${c.file ? html`<a href="/artifacts/${r.uid}/${c.file}">Download ${c.file}</a> (open in Wireshark).` : ''}</p></div>`;
}

/** What the connection itself did, from the operating system's counters for it: round trip, resent and out-of-order segments. Where it was reused the counters cover earlier requests too, and the card says so. */
export function tcpCard(r: RunRow, dated: boolean): Raw | '' {
  const t = (r.extra as { data?: { tcp?: Json } } | null)?.data?.tcp;
  if (!t || typeof t !== 'object') return '';
  const num = (k: string) => (typeof t[k] === 'number' ? (t[k] as number) : undefined);
  const out = num('segments_out');
  const resent = num('retransmits');
  const pct = num('retransmit_pct');
  const ooo = num('out_of_order');
  const rtt = num('rtt_ms');
  if (out === undefined && rtt === undefined) return '';
  const peer = t.to_proxy ? 'the proxy' : 'the server';
  const row = (k: string, v: Raw | string) => html`<div><span>${k}</span>${v}</div>`;
  const verdict =
    resent === undefined || out === undefined
      ? ''
      : resent === 0
        ? html`No segment had to be sent again.`
        : html`<b>${resent}</b> of ${out} segments (${pct ?? Math.round((1000 * resent) / Math.max(out, 1)) / 10}%) had to be sent again: packets were lost on the way to ${peer}, or ${peer} was slow to acknowledge them.`;
  return html`<h2>Connection</h2>${dated ? measuredAt(r) : ''}<div class="card"><div class="facts">
    ${rtt !== undefined ? row(t.to_proxy ? 'Round trip to the proxy' : 'Round trip', html`${fmtLatency(rtt)}${num('rtt_var_ms') !== undefined ? html`, jitter ${fmtLatency(num('rtt_var_ms') as number)}` : ''}`) : ''}
    ${out !== undefined ? row('Segments sent', String(out)) : ''}
    ${num('segments_in') !== undefined ? row('Segments received', String(num('segments_in'))) : ''}
    ${resent !== undefined ? row('Sent again (retransmits)', html`${resent}${pct !== undefined ? html` · ${pct}%` : ''}`) : ''}
    ${ooo !== undefined ? row('Arrived out of order', String(ooo)) : ''}
    ${num('min_rtt_ms') !== undefined ? row('Smallest round trip seen', html`${fmtLatency(num('min_rtt_ms') as number)} <span class="mut small">the path's floor; a round trip far above it is queueing on the way</span>`) : ''}
    ${num('duplicate_acks') !== undefined ? row('Duplicate segments acknowledged', html`${num('duplicate_acks')} <span class="mut small">arrived twice at ${peer}, usually after a needless resend</span>`) : ''}
    ${num('cwnd') !== undefined ? row('Congestion window', html`${num('cwnd')} segments <span class="mut small">how much the agent could send before waiting for an acknowledgement</span>`) : ''}
    ${num('mss') !== undefined ? row('Segment size (MSS)', html`${num('mss')} bytes`) : ''}</div>
    ${verdict ? html`<p style="margin:8px 0 0">${verdict}</p>` : ''}
    ${t.connection_reused === true ? html`<p class="mut small" style="margin:6px 0 0">This connection was reused, so the counters cover its whole life, earlier requests included.</p>` : ''}
    <p class="mut small" style="margin:6px 0 0">Read from the agent's operating system for the check's own connection. Choose <i>TCP segments sent again</i> or <i>TCP round trip</i> under Measure above to follow them over time.</p></div>`;
}

/** `dated` is false where the page already says which run and agent these are (the check page's run bar). */
export function networkCards(
  d: RunBits,
  r: RunRow,
  thisRunOnly = false,
  dated = true,
): Raw | string {
  const data = (r.extra as { data?: Record<string, unknown> } | null)?.data ?? {};
  const px = data.proxy as Json | undefined;
  const parts: (Raw | string)[] = [];
  if (px && !px.used)
    parts.push(
      html`<h2>Proxy</h2><p class="mut">${px.reason ?? 'No proxy was in effect for this run.'}</p>`,
    );
  if (px?.used) {
    parts.push(proxyFacts(r, px, dated));
    // the path to the proxy, when the run's own path is something else
    if (!(d.hops.length && proxyOfPath(r)) && Array.isArray(px.hops) && px.hops.length)
      parts.push(
        pathSection({
          title: 'Path to the proxy',
          hops: px.hops as PathHopRow[],
          r,
          dest: String(px.address ?? 'proxy'),
          routes: d.routes?.proxy,
          routesKind: 'proxy',
          network: d.routes?.network,
          dated: false,
          own: thisRunOnly,
        }),
      );
  }
  if (d.hops.length) parts.push(hopsCard(d, r, thisRunOnly, dated));
  const conn = tcpCard(r, dated);
  if (conn) parts.push(conn);
  const cap = captureCard(r, data.capture);
  if (cap) parts.push(cap);
  // what the run says about its own path, and what it says about the path to the proxy (how it was traced, or why it could not be)
  const pxNote = typeof px?.path_note === 'string' ? px.path_note : '';
  const own = networkNote(r);
  const note = sentence([own, pxNote !== own ? pxNote : ''].filter(Boolean).join(' '));
  const proxyNote = px?.used
    ? 'The proxy is measured with TCP connections to its own address, the first hop the check used; what happens beyond it is not visible from here. Jitter is the average change between consecutive connections.'
    : '';
  const pathCard = (text: string, awaited = false) =>
    html`<h2>Network path</h2><div class="card"><p class="mut" style="margin:0" ${awaited ? html`data-awaits="${r.uid}"` : ''}>${text}</p></div>`;
  const hasPath = d.hops.length > 0;
  if (r.path_pending) {
    // public/pulse.js brings the page up to date when it is there
    const awaited = awaitsPath(r);
    const text = `${missing(r, hasPath)}${awaited ? ' This page shows it as soon as it is there.' : ''}`;
    parts.push(
      hasPath
        ? html`<p class="mut" ${awaited ? html`data-awaits="${r.uid}"` : ''}>${text}</p>`
        : pathCard(text, awaited),
    );
  }
  if (hasPath || px?.used) {
    if (note || proxyNote)
      parts.push(html`<p class="mut">${[note, proxyNote].filter(Boolean).join(' ')}</p>`);
  } else if (note && !r.path_pending) parts.push(pathCard(note));
  return html`${parts}`;
}
