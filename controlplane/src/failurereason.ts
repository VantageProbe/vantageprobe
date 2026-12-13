import { html, type Raw } from './views';

/** What kind of failure an error message is, in a few words, so failures can be told apart at a glance: unknown host, timeout, refused, reset, certificate, unexpected status, a check that did not pass. */
export function failureReason(error: unknown, phase?: unknown): string | null {
  const e = String(error ?? '');
  if (!e) return null;
  const during = (txt: string) => (typeof phase === 'string' && phase ? `${txt} (${phase})` : txt);
  // A database check says itself whether it stopped signing in or in the query; its own wording ("login refused") is not a refused connection.
  if (phase === 'login')
    return /timed? ?out|deadline exceeded|timeout/i.test(e)
      ? 'Timed out (login)'
      : 'Sign-in refused';
  if (phase === 'query')
    return /timed? ?out|deadline exceeded|timeout/i.test(e) ? 'Timed out (query)' : 'Query failed';
  if (
    /no such host|NXDOMAIN|name or service not known|server misbehaving|unknown host|could not resolve/i.test(
      e,
    )
  )
    return 'Unknown host';
  if (/origin changed|extra origin: announced by/i.test(e)) return 'Route origin changed';
  if (/port is closed/i.test(e)) return 'Port closed';
  if (/refused/i.test(e)) return 'Connection refused';
  if (/timed? ?out|deadline exceeded|timeout/i.test(e)) return during('Timed out');
  if (/reset by peer|broken pipe|unexpected EOF|\bEOF\b/i.test(e)) return 'Connection reset';
  if (/x509|certificate|tls:|handshake failure/i.test(e)) return 'TLS or certificate problem';
  if (/unexpected (http )?status|status = |status code|status \d{3}|\bHTTP [1-5]\d\d\b/i.test(e))
    return 'Unexpected status';
  if (/assert|expected|did not match|not found in|to (be|have|contain)/i.test(e))
    return 'A check did not pass';
  return null;
}

/** The red line a failed run shows: the message, led by what kind of failure it is when that is known. */
export function runError(error: unknown, phase?: unknown): Raw | '' {
  if (!error) return '';
  const kind = failureReason(error, phase);
  return html`<div class="err">${kind ? html`<b>${kind}.</b> ` : ''}${String(error)}</div>`;
}
