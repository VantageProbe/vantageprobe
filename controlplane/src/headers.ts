/** Headers whose values are credentials or session identifiers: the name stays, the value does not. */
const SENSITIVE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$|token|secret|passw|session|credential|signature|bearer/i;

/**
 * Headers as they are stored: at most 60, names lower-cased, values cut at 600 characters, and
 * sensitive values replaced. The agent already
 * does this on the machine; doing it again here means an older or modified agent cannot put a
 * credential into the database.
 */
export function cleanHeaders(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 60)) {
    const name = k.toLowerCase().slice(0, 100);
    if (!name || typeof v !== 'string') continue;
    let value = v;
    if (value.startsWith('[redacted')) {
      out[name] = value.slice(0, 60);
      continue;
    }
    if (name === 'cookie')
      value = value
        .split(/;\s*/)
        .map((c) => `${c.split('=')[0]}=[redacted]`)
        .join('; ');
    else if (name === 'set-cookie')
      value = value
        .split('\n')
        .map((c) => c.replace(/^([^=;]+)=[^;]*/, '$1=[redacted]'))
        .join('\n');
    else if (SENSITIVE.test(name)) value = `[redacted, ${value.length} characters]`;
    out[name] = value.slice(0, 600);
  }
  return Object.keys(out).length ? out : null;
}
