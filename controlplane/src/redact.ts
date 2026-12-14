import type { Json } from './views';

/**
 * Credentials in an API check's requests and responses are never kept. A value is hidden when its name looks like a credential
 * (access_token, refresh_token, client_secret, password, api_key, code ...) or when it is shaped like a JWT. The agent does the same before
 * sending a result (agent/apiredact.go); this covers agents that do not yet.
 */
export const REDACTED = '[redacted]';

const SENSITIVE_KEY =
  /^(authorization|proxy-authorization|cookie|set-cookie|code|jwt|assertion|otp|pin|pwd|client[-_]?assertion)$|token|secret|passw|session|credential|signature|bearer|api[-_]?key|private[-_]?key|x-amz-security/i;
/** Names that contain a credential's word and are not one. */
const NOT_A_CREDENTIAL =
  /^(token[-_]?type|token[-_]?(endpoint|uri|url)|expires?[-_]?in|session[-_]?(id[-_]?)?count)$/i;
/** Three base64url parts, the first of which starts like a JSON header: a signed token wherever it is found. */
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;

/** Whether a name (of a field, a header, a query parameter) is one whose value is a credential. */
export const isSensitiveName = (name: string): boolean =>
  SENSITIVE_KEY.test(name) && !NOT_A_CREDENTIAL.test(name);

const scrubText = (s: string): string => s.replace(JWT, REDACTED).replace(BEARER, `$1 ${REDACTED}`);

function walk(v: unknown, hit: { n: number }): unknown {
  if (Array.isArray(v)) return v.map((x) => walk(x, hit));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (isSensitiveName(k) && x !== null && typeof x !== 'boolean') {
        out[k] = REDACTED;
        hit.n++;
      } else out[k] = walk(x, hit);
    }
    return out;
  }
  if (typeof v === 'string') {
    const c = scrubText(v);
    if (c !== v) hit.n++;
    return c;
  }
  return v;
}

/** The body of a request or a response with its credentials hidden. JSON is read as JSON; anything else (a form, XML, a body cut short) is read by its shape. */
export function redactBody(text: string): string {
  if (!text) return text;
  const t = text.trim();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const hit = { n: 0 };
      const clean = walk(JSON.parse(t), hit);
      return hit.n ? JSON.stringify(clean, null, 2) : text; // a body with nothing to hide is kept as it was sent
    } catch {
      /* cut short, or not JSON after all: read it by its shape below */
    }
  }
  return scrubText(
    text
      // "name": "value" or "name": 123, in JSON that could not be parsed
      .replace(
        /("([^"\\]{1,60})"\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]]+)/g,
        (m, lead: string, name: string) => (isSensitiveName(name) ? `${lead}"${REDACTED}"` : m),
      )
      // name=value&name=value, as a form is sent
      .replace(/(^|[&\s?])([A-Za-z0-9_.[\]-]{1,60})=([^&\s]*)/g, (m, lead: string, name: string) =>
        isSensitiveName(name) ? `${lead}${name}=${REDACTED}` : m,
      )
      // <name>value</name>
      .replace(
        /(<([A-Za-z0-9_.:-]{1,60})(?:\s[^>]*)?>)([^<]+)(<\/\2>)/g,
        (m, open: string, name: string, _v: string, close: string) =>
          isSensitiveName(name) ? `${open}${REDACTED}${close}` : m,
      ),
  );
}

/** An address with the values of its credential-looking query parameters hidden. */
export function redactUrl(raw: string): string {
  const i = raw.indexOf('?');
  if (i < 0) return scrubText(raw);
  const [path, rest] = [raw.slice(0, i), raw.slice(i + 1)];
  const hash = rest.indexOf('#');
  const query = hash < 0 ? rest : rest.slice(0, hash);
  const tail = hash < 0 ? '' : rest.slice(hash);
  const cleaned = query
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        /* keep it as it is */
      }
      return isSensitiveName(name) ? `${pair.slice(0, eq)}=${encodeURIComponent(REDACTED)}` : pair;
    })
    .join('&');
  return scrubText(`${path}?${cleaned}${tail}`);
}

const headers = (h: unknown): unknown => {
  if (!h || typeof h !== 'object') return h;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(h as Record<string, unknown>))
    out[k] = isSensitiveName(k) ? REDACTED : typeof v === 'string' ? scrubText(v) : v;
  return out;
};

const message = (m: unknown): unknown => {
  if (!m || typeof m !== 'object') return m;
  const o = { ...(m as Record<string, unknown>) };
  if ('headers' in o) o.headers = headers(o.headers);
  if (typeof o.body === 'string') o.body = redactBody(o.body);
  return o;
};

/** The steps of an API run as an agent reported them, with the credentials in their addresses, headers, bodies and assertion readings hidden. */
export function redactApiSteps(steps: unknown): unknown {
  if (!Array.isArray(steps)) return steps;
  return steps.map((s) => {
    if (!s || typeof s !== 'object') return s;
    const o = { ...(s as Record<string, unknown>) };
    if (typeof o.url === 'string') o.url = redactUrl(o.url);
    if ('request' in o) o.request = message(o.request);
    if ('response' in o) o.response = message(o.response);
    if (typeof o.error === 'string') o.error = scrubText(o.error);
    if (Array.isArray(o.assertions))
      o.assertions = o.assertions.map((a) => {
        if (!a || typeof a !== 'object') return a;
        const r = { ...(a as Record<string, unknown>) };
        // "json $.access_token exists" read the token itself: what was read is not kept when the assertion is about a credential
        if (typeof r.got === 'string') {
          const aboutCredential = [r.text, r.name].some(
            (x) => typeof x === 'string' && SENSITIVE_KEY.test(x) && !NOT_A_CREDENTIAL.test(x),
          );
          r.got = aboutCredential ? REDACTED : scrubText(r.got);
        }
        return r;
      });
    return o;
  });
}

/** A result's data with the credentials hidden from an API run's steps and from an HTTP run's exchange (addresses, redirects, headers, body). */
export function redactResultData(data: Json | null | undefined): Json | null | undefined {
  if (!data || typeof data !== 'object') return data;
  const out: Record<string, unknown> = { ...data };
  if ('api_steps' in out) out.api_steps = redactApiSteps(out.api_steps);
  for (const k of ['url', 'final_url'] as const)
    if (typeof out[k] === 'string') out[k] = redactUrl(out[k] as string);
  for (const k of ['request', 'response'] as const) if (k in out) out[k] = message(out[k]);
  const r = out.redirects as { hops?: unknown } | undefined;
  if (r && Array.isArray(r.hops))
    out.redirects = {
      ...r,
      hops: r.hops.map((h) => {
        if (!h || typeof h !== 'object') return h;
        const o = { ...(h as Record<string, unknown>) };
        for (const k of ['url', 'from', 'to', 'location'])
          if (typeof o[k] === 'string') o[k] = redactUrl(o[k] as string);
        return o;
      }),
    };
  if (typeof out.error === 'string') out.error = scrubText(out.error);
  return out as Json;
}
