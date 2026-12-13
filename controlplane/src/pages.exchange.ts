import { fmtBytes, html, type Json, type Raw } from './views';
import { headerTable, bodyBlock, statusTone } from './pages.apisteps';
import { phaseMeaning, statusMeaning } from './statusmeaning';
import { signInRedirect } from './signin';
import { fmtVital, rate, vitalByKey } from './vitals';

// the same limits as the page-load measure of that name (800 ms good, over 1.8 s poor), so a plain HTTP check and a browser check rate it alike
const TTFB = vitalByKey('ttfb_ms')!;
const ttfbTone = (ms: number) => ({ good: 'ok', ok: 'warn', poor: 'bad' })[rate(TTFB, ms)];

const phaseName: Record<string, string> = {
  dns: 'looking up the name',
  connect: 'connecting',
  tunnel: 'waiting for the proxy to open a tunnel to the server',
  tls: 'the TLS handshake',
  send: 'sending the request',
  wait: 'waiting for the first byte',
  download: 'downloading the body',
  reply: 'waiting for an answer',
  login: 'signing in',
  query: 'running the query',
};

/** What the phases mean for a request that went through a proxy: it differs for an https address (a tunnel is opened first) and a plain http one (the proxy forwards the request). */
const proxyNote = (proxy: string, https: boolean): Raw =>
  https
    ? html`This request went through the proxy <span class="mono">${proxy}</span>. DNS and Connect are the agent's to the proxy (the proxy looks the server up itself). Proxy tunnel is the time the proxy took to reach the server and open the connection. TLS, Wait and Download are with the server, end to end. A browser check counts the tunnel in Connect, so compare the two with that in mind.`
    : html`This request went through the proxy <span class="mono">${proxy}</span>. DNS and Connect are the agent's to the proxy. The proxy's own lookup of the server and its connection to it cannot be seen from here: they are inside Wait, so a slow Wait can be the proxy or the server.`;

const fact = (k: string, v: unknown): Raw | '' =>
  v === undefined || v === null || v === ''
    ? ''
    : html`<div class="fact"><span class="mut">${k}</span><b class="mono">${String(v)}</b></div>`;

const tcpFacts = (t: Json | undefined): Raw | '' =>
  !t
    ? ''
    : html`${fact(t.to_proxy ? 'Connection round trip (to the proxy)' : 'Connection round trip', typeof t.rtt_ms === 'number' ? `${t.rtt_ms} ms, jitter ${t.rtt_var_ms} ms` : '')}${fact('Segments resent', typeof t.retransmits === 'number' ? `${t.retransmits} of ${t.segments_out}${typeof t.retransmit_pct === 'number' ? ` (${t.retransmit_pct}%)` : ''}` : '')}${fact('Segments out of order', t.out_of_order)}${t.connection_reused === true ? html`<div class="fact"><span class="mut">Counters</span><b>cover this connection’s whole life: it was reused, so earlier requests are in them</b></div>` : ''}`;

/** HTTP/3: whether the site offers it (Alt-Svc) and, when the check asked, whether a QUIC server answered on UDP from this agent. */
export const http3Fact = (h: Json | undefined): Raw | '' => {
  if (!h || typeof h !== 'object') return '';
  const offered = h.advertised === true;
  const offer = offered
    ? 'offered in Alt-Svc'
    : 'not offered in Alt-Svc, so browsers will not try it';
  if (h.answered === true)
    return html`<div class="fact"><span class="mut">HTTP/3</span><b><span class="chip ok">answers on UDP</span> ${(Array.isArray(h.versions) ? h.versions : []).join(', ')}${typeof h.rtt_ms === 'number' ? ` · ${h.rtt_ms} ms` : ''} <span class="mut">· ${offer}</span></b></div>`;
  if (h.answered === false)
    return html`<div class="fact"><span class="mut">HTTP/3</span><b><span class="chip ${offered ? 'bad' : 'muted'}">no answer on UDP</span> <span class="mut">${offered ? 'offered in Alt-Svc but unreachable from here (UDP blocked, or the QUIC server down): browsers fall back to HTTP/2' : String(h.note ?? '')}</span></b></div>`;
  return html`<div class="fact"><span class="mut">HTTP/3</span><b>${offered ? 'offered in Alt-Svc' : 'not offered'}${h.note ? html` <span class="mut">(${String(h.note)})</span>` : ''}</b></div>`;
};

const probeFact = (p: Json | undefined): Raw | '' =>
  !p
    ? ''
    : html`<div class="fact"><span class="mut">Agent load</span><b><span class="chip ${p.busy ? 'warn' : 'ok'}">${p.busy ? 'busy' : 'normal'}</span> <span class="mut">${[typeof p.cpu_pct === 'number' && `${p.scope === 'container' ? 'container ' : ''}CPU ${p.cpu_pct}%${p.cpu_limit_cores ? ` of ${p.cpu_limit_cores} cores` : ''}`, typeof p.load1 === 'number' && `machine load ${p.load1} on ${p.cores}`, typeof p.mem_used_pct === 'number' && `${p.scope === 'container' ? 'container ' : ''}memory ${p.mem_used_pct}%`].filter(Boolean).join(' · ')}${p.busy && p.reason ? ` — ${p.reason}` : ''}</span></b></div>`;

/** The request and the answer of an HTTP run, with where it stopped when it failed and what the status points at. */
/** `totalMs` is the run's own time: for a request it runs until the last byte of the answer has been read, so it is the time to last byte. */
export function exchangeCard(data: Json | null | undefined, totalMs?: number | null): Raw | '' {
  if (!data || (!data.request && !data.response && !data.failed_phase)) return '';
  const tls = data.tls as Json | undefined;
  const redirects = data.redirects as Json | undefined;
  const failed = typeof data.failed_phase === 'string' ? data.failed_phase : '';
  const meaning = statusMeaning(data);
  const signIn = signInRedirect(
    (redirects as { hops?: { to?: unknown }[] } | undefined)?.hops,
    data.final_url,
  );
  const server = (data.response?.headers as Record<string, string> | undefined) ?? {};
  const pick = (name: string) =>
    Object.entries(server).find(([k]) => k.toLowerCase() === name)?.[1];
  return html`<div class="card"><h3>Request and response</h3>
    ${signIn ? html`<p class="meaning"><b>${signIn.immediately ? 'Sent straight to' : 'Redirected to'} the ${signIn.provider} sign-in page</b> (<span class="mono">${signIn.host}</span>). This answer is the sign-in page's, not your site's: a good status means the sign-in is up, not the application behind it. To test the application itself, use an API check with a token or a browser check that signs in.</p>` : ''}
    ${failed ? html`<p class="apierr">Stopped while ${phaseName[failed] ?? failed}${data.remote_addr ? html` (server address <span class="mono">${data.remote_addr}</span>)` : ''}.</p>` : ''}
    ${failed && phaseMeaning(failed, !!data.proxy_addr) ? html`<p class="meaning">${phaseMeaning(failed, !!data.proxy_addr)}</p>` : ''}
    ${meaning ? html`<p class="meaning">${meaning}</p>` : ''}
    <div class="facts">
      ${typeof data.status_code === 'number' || data.status_text ? html`<div class="fact"><span class="mut">Status</span><b><span class="chip ${typeof data.status_code === 'number' ? statusTone(data.status_code) : 'bad'}">${data.status_text ?? data.status_code}</span></b></div>` : ''}
      ${fact('Protocol', data.proto)}
      ${data.proxy_addr ? fact('Through the proxy', data.proxy_addr) : fact('Answered by', data.remote_addr)}
      ${fact('Server', pick('server'))}
      ${fact('Via', pick('via'))}
      ${typeof data.ttfb_ms === 'number' ? html`<div class="fact"><span class="mut">Time to first byte</span><b><span class="chip ${ttfbTone(data.ttfb_ms)}">${fmtVital(TTFB, data.ttfb_ms)}</span> <span class="mut">${rate(TTFB, data.ttfb_ms) === 'good' ? 'good' : rate(TTFB, data.ttfb_ms) === 'ok' ? 'needs improvement' : 'poor'}</span></b></div>` : ''}
      ${typeof data.ttfb_ms === 'number' && typeof totalMs === 'number' && totalMs > 0 ? fact('Time to last byte', fmtVital(TTFB, totalMs)) : ''}
      ${typeof data.wire_bytes === 'number' && data.wire_bytes > 0 ? fact('Transferred', `${fmtBytes(data.wire_bytes)} on the wire${typeof data.bytes === 'number' && data.bytes !== data.wire_bytes ? `, ${fmtBytes(data.bytes)} unpacked` : ''}`) : ''}
      ${typeof data.throughput_mbs === 'number' ? fact('Download rate', `${data.throughput_mbs} MB/s`) : ''}
      ${tcpFacts(data.tcp)}
      ${probeFact(data.probe)}
      ${typeof data.send_ms === 'number' ? fact('Sending the request', `${data.send_ms} ms`) : ''}
      ${tls ? fact('TLS', [tls.version, tls.alpn && `ALPN ${tls.alpn}`, tls.cipher].filter(Boolean).join(' · ')) : ''}
      ${http3Fact(data.http3)}
      ${tls ? fact('Certificate', [tls.subject, tls.issuer && `issued by ${tls.issuer}`].filter(Boolean).join(' ')) : ''}
      ${tls && typeof tls.days_left === 'number' ? html`<div class="fact"><span class="mut">Certificate expires</span><b><span class="chip ${tls.days_left < 7 ? 'bad' : tls.days_left < 30 ? 'warn' : 'ok'}">${tls.days_left < 0 ? `${-tls.days_left} day${tls.days_left === -1 ? '' : 's'} ago` : `in ${tls.days_left} day${tls.days_left === 1 ? '' : 's'}`}</span> <span class="mut">${String(tls.not_after ?? '').slice(0, 10)}</span></b></div>` : ''}
      ${data.final_url && data.final_url !== data.url ? fact('Final address', data.final_url) : ''}
      ${redirects?.count ? fact('Redirects', redirects.count) : ''}
    </div>
    ${data.proxy_addr ? html`<p class="mut apinone">${proxyNote(String(data.proxy_addr), String(data.url ?? '').startsWith('https:'))}</p>` : ''}
    <div class="apimsgs">
      <div><h4>Request</h4>${headerTable(data.request?.headers)}</div>
      <div><h4>Response ${data.response?.body_bytes !== undefined ? html`<span class="mut">${Number(data.response.body_bytes).toLocaleString('en-US')} bytes</span>` : ''}</h4>${headerTable(data.response?.headers)}${bodyBlock(data.response)}</div>
    </div></div>`;
}
