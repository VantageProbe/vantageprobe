/* eslint-disable @typescript-eslint/no-explicit-any */
// The check form: reading it, validating it and saving it. Shared by the pages (ui.ts and the check
// routes) and the API.
import type { Config } from './config';
import { SECRET_NAME, secretRefs } from './secrets';
import { varRefs } from './variables';
import { PROXY_NAME } from './proxyprofiles';
import { newPingToken } from './heartbeat';
import { evidenceFor } from './evidence';
import type { Db } from './db';
import type { Input } from './views';
import { BROWSER_SETTINGS, cleanSettings, PATH_TYPES, settingsProblem } from './browsersettings';

export const TYPES = [
  'http',
  'api',
  'tcp',
  'dns',
  'ping',
  'browser',
  'traceroute',
  'ssl',
  'bgp',
  'smtp',
  'ftp',
  'sip',
  'snmp',
  'perf',
  'a2a',
  'ssh',
  'ntp',
  'udp',
  'websocket',
  'grpc',
  'heartbeat',
  'domain',
  'postgres',
  'mysql',
  'redis',
  'mongodb',
];
const GRPC_STATUSES = ['SERVING', 'NOT_SERVING', 'UNKNOWN', 'SERVICE_UNKNOWN'];
export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
export const asArray = (v: unknown): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
export const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export class FormError extends Error {}

export const OPS = '=|==|!=|<=|>=|<|>|contains|not_contains|equals|matches|exists|not_exists';
/** One assertion per line: "status = 200", "time < 800", "body contains ok", "header content-type contains json", "json $.status = healthy". */
export function parseAssertions(text: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let m = /^(status|time)\s*(=|==|!=|<=|>=|<|>)\s*(\d+)$/i.exec(line);
    if (m) {
      out.push({ kind: m[1].toLowerCase(), op: m[2], value: m[3] });
      continue;
    }
    m = /^body\s+(contains|not_contains|matches|=|!=)\s+(.+)$/i.exec(line);
    if (m) {
      out.push({ kind: 'body', op: m[1].toLowerCase(), value: m[2] });
      continue;
    }
    m = new RegExp(`^(header|json)\\s+(\\S+)\\s+(${OPS})\\s*(.*)$`, 'i').exec(line);
    if (m && (/^(exists|not_exists)$/i.test(m[3]) || m[4] !== '')) {
      out.push({ kind: m[1].toLowerCase(), name: m[2], op: m[3].toLowerCase(), value: m[4] });
      continue;
    }
    throw new FormError(
      `Cannot read assertion "${line}". Examples: status = 200 · time < 800 · body contains ok · header content-type contains json · json $.status = healthy`,
    );
  }
  if (out.length > 30) throw new FormError('At most 30 assertions per check.');
  return out;
}

/** API steps are written as JSON; "assert" lines use the same grammar as HTTP assertions and become structured rules for the agent. */
export function parseApiSteps(text: string): Record<string, unknown>[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new FormError(`Steps must be valid JSON: ${(e as Error).message}`);
  }
  if (!Array.isArray(raw) || raw.length === 0)
    throw new FormError(
      'Steps must be a list with at least one step, e.g. [{"name":"health","url":"https://example.com/health","assert":["status = 200"]}].',
    );
  if (raw.length > 20) throw new FormError('At most 20 steps.');
  return raw.map((r, i) => {
    const s = r as Record<string, any>;
    const where = `Step ${i + 1}`;
    if (!s || typeof s !== 'object' || Array.isArray(s))
      throw new FormError(`${where} must be an object.`);
    if (typeof s.url !== 'string' || !/^(https?:\/\/|\{\{)/.test(s.url))
      throw new FormError(`${where} needs a "url" starting with http(s)://.`);
    const method = String(s.method ?? 'GET').toUpperCase();
    if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method))
      throw new FormError(`${where}: method must be GET, POST, PUT, PATCH, DELETE or HEAD.`);
    const out: Record<string, unknown> = {
      name: String(s.name ?? `step ${i + 1}`).slice(0, 60),
      method,
      url: s.url,
    };
    if (s.headers !== undefined) {
      if (typeof s.headers !== 'object' || Array.isArray(s.headers))
        throw new FormError(`${where}: headers must be an object.`);
      out.headers = s.headers;
    }
    if (s.body !== undefined)
      out.body = typeof s.body === 'string' ? s.body : JSON.stringify(s.body);
    if (s.assert !== undefined) {
      if (!Array.isArray(s.assert))
        throw new FormError(`${where}: assert must be a list of lines like "status = 200".`);
      out.assert = s.assert;
      out.assertions = parseAssertions(s.assert.map(String).join('\n'));
    }
    if (s.capture !== undefined) {
      if (typeof s.capture !== 'object' || Array.isArray(s.capture))
        throw new FormError(`${where}: capture must be an object like {"token":"json $.token"}.`);
      for (const [k, v] of Object.entries(s.capture))
        if (!/^[A-Za-z0-9_.-]+$/.test(k) || !/^(json \S+|header \S+|regex .+)$/i.test(String(v)))
          throw new FormError(
            `${where}: capture "${k}" must look like "json $.path", "header Name" or "regex (pattern)".`,
          );
      out.capture = s.capture;
    }
    return out;
  });
}

const SECRET_ONLY = /^\{\{\s*secret\.[A-Za-z][A-Za-z0-9_]*\s*\}\}$/;
const HAS_SECRET = /\{\{\s*secret\.[A-Za-z][A-Za-z0-9_]*\s*\}\}/;
/** Header names whose values are credentials: they are only accepted as a secret, never typed in plain. */
const CREDENTIAL_HEADER =
  /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey|x-auth-token)$|token|secret|api[-_]?key/i;

/** "Name: value" lines to headers; a credential header must take its value from a secret. */
export function parseHeaderLines(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 30) throw new FormError('At most 30 request headers.');
  for (const line of lines) {
    const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(.*)$/.exec(line);
    if (!m)
      throw new FormError(
        `"${line.slice(0, 40)}" is not a header; write one per line as Name: value.`,
      );
    const [, name, value] = m;
    if (/^(host|content-length|transfer-encoding|connection)$/i.test(name))
      throw new FormError(`The ${name} header is set by the agent and cannot be changed here.`);
    if (CREDENTIAL_HEADER.test(name) && value && !HAS_SECRET.test(value))
      throw new FormError(
        `The ${name} header carries a credential: keep it in a secret and write {{secret.NAME}} (for example ${name}: Bearer {{secret.API_TOKEN}}).`,
      );
    out[name] = value.slice(0, 4000);
  }
  return lines.length ? out : undefined;
}

/** What an HTTP check sends: headers, a body, and how it signs in. */
function httpRequestConfig(s: (k: string) => string, method: string): Record<string, unknown> {
  const cfg: Record<string, unknown> = {};
  const headers = parseHeaderLines(s('headers'));
  if (headers) cfg.headers = headers;
  const body = s('body');
  if (body) {
    if (method === 'GET' || method === 'HEAD')
      throw new FormError(
        'A request body goes with POST, PUT, PATCH, DELETE or OPTIONS, not with GET or HEAD.',
      );
    if (body.length > 64_000) throw new FormError('The request body is at most 64 000 characters.');
    const type = s('body_type') || 'json';
    if (!['json', 'form', 'text', 'xml'].includes(type))
      throw new FormError('Body type is JSON, form, text or XML.');
    if (type === 'json' && !HAS_SECRET.test(body)) {
      try {
        JSON.parse(body);
      } catch (e) {
        throw new FormError(`The body is not valid JSON: ${(e as Error).message}`);
      }
    }
    cfg.body = body;
    cfg.body_type = type;
  }
  if (['false', 'off', '0', 'no'].includes(s('follow_redirects').toLowerCase()))
    cfg.follow_redirects = false;
  return cfg;
}

/** How an HTTP or API check signs in: basic, a bearer token, or an OAuth 2.0 client-credentials token; every credential from a secret. An API check signs each step that has no Authorization header of its own. */
function signInConfig(s: (k: string) => string): Record<string, unknown> {
  const cfg: Record<string, unknown> = {};
  const auth = s('http_auth');
  if (auth && !['basic', 'bearer', 'oauth2'].includes(auth))
    throw new FormError('Sign-in is none, basic, bearer token or OAuth 2.0.');
  const secretOf = (k: string, label: string) => {
    const v = s(k);
    if (!SECRET_ONLY.test(v))
      throw new FormError(`${label}: keep it in a secret and write {{secret.NAME}}.`);
    return v;
  };
  if (auth === 'basic') {
    if (!s('http_user')) throw new FormError('Basic sign-in needs a username.');
    Object.assign(cfg, {
      http_auth: auth,
      http_user: s('http_user').slice(0, 200),
      http_password: secretOf('http_password', 'Password'),
    });
  }
  if (auth === 'bearer')
    Object.assign(cfg, { http_auth: auth, http_token: secretOf('http_token', 'Token') });
  if (auth === 'oauth2') {
    const url = s('oauth_token_url');
    if (!/^https?:\/\/\S+$/.test(url))
      throw new FormError('OAuth 2.0 needs the address of the token endpoint (https://…).');
    if (!s('oauth_client_id')) throw new FormError('OAuth 2.0 needs a client id.');
    Object.assign(cfg, {
      http_auth: auth,
      oauth_token_url: url,
      oauth_client_id: s('oauth_client_id').slice(0, 300),
      oauth_client_secret: secretOf('oauth_client_secret', 'Client secret'),
      ...(s('oauth_scope') ? { oauth_scope: s('oauth_scope').slice(0, 500) } : {}),
    });
  }
  return cfg;
}

/** How an HTTP or API check connects: IPv4 or IPv6 only, a fixed address in place of DNS, a client certificate, the oldest TLS allowed. */
function connectionConfig(s: (k: string) => string): Record<string, unknown> {
  const cfg: Record<string, unknown> = {};
  const ipv = s('ip_version');
  if (ipv && ipv !== '4' && ipv !== '6') throw new FormError('IP version is any, 4 or 6.');
  if (ipv) cfg.ip_version = ipv;
  const at = s('resolve');
  if (at) {
    if (!/^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:]+)$/i.test(at) || (at.includes(':') && !/:.*:/.test(at)))
      throw new FormError(
        'Connect to is an IP address (such as 203.0.113.10 or 2001:db8::10); the name in the address is still used for TLS and the Host header.',
      );
    cfg.resolve = at;
  }
  const cert = s('client_cert');
  const key = s('client_key');
  if (cert || key) {
    if (!SECRET_ONLY.test(cert) || !SECRET_ONLY.test(key))
      throw new FormError(
        'A client certificate needs both the certificate and its private key, each kept in a secret as PEM text: {{secret.CLIENT_CERT}} and {{secret.CLIENT_KEY}}.',
      );
    Object.assign(cfg, { client_cert: cert, client_key: key });
  }
  const tlsMin = s('tls_min');
  if (tlsMin && tlsMin !== '1.2' && tlsMin !== '1.3')
    throw new FormError('The oldest TLS version allowed is 1.2 or 1.3.');
  if (tlsMin) cfg.tls_min = tlsMin;
  return cfg;
}

export function buildConfig(type: string, b: Input): Record<string, unknown> {
  const s = (k: string) => String(b[`cfg_${k}`] ?? '').trim();
  const n = (k: string) => (s(k) === '' ? undefined : Number(s(k)));
  const cfg: Record<string, unknown> = {};
  const isOff = (v: string) => ['false', 'off', '0', 'no'].includes(v.toLowerCase());
  const set = (k: string, v: unknown) => {
    if (v !== undefined && v !== '' && !(typeof v === 'number' && Number.isNaN(v))) cfg[k] = v;
  };
  const retries = n('retries');
  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0 || retries > 5))
    throw new FormError('Retries must be 0 to 5.');
  set('retries', retries || undefined);
  set('retry_delay_seconds', retries ? n('retry_delay_seconds') : undefined);
  const deg = n('degraded_ms');
  if (deg !== undefined && (!Number.isFinite(deg) || deg < 1))
    throw new FormError('Degraded threshold must be a positive number of milliseconds.');
  set('degraded_ms', deg);
  if (type === 'heartbeat') {
    const g = n('grace_seconds');
    if (g !== undefined && (!Number.isInteger(g) || g < 0 || g > 86400))
      throw new FormError('Grace period is 0 to 86400 seconds.');
    set('grace_seconds', g ?? 60);
  }
  if (type === 'http') {
    // one status, or a list and ranges: 200-299, 301
    const st = s('expect_status').replace(/\s+/g, '');
    if (st && !/^[1-5]\d\d(-[1-5]\d\d)?(,[1-5]\d\d(-[1-5]\d\d)?)*$/.test(st))
      throw new FormError(
        'Expected status is a status such as 200, or a list and ranges such as 200-299, 301.',
      );
    set('expect_status', /^\d+$/.test(st) ? Number(st) : st || undefined);
    const method = s('method').toUpperCase() || 'GET';
    if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method))
      throw new FormError('Method is GET, HEAD, POST, PUT, PATCH, DELETE or OPTIONS.');
    set('method', method === 'GET' ? undefined : method);
    Object.assign(cfg, httpRequestConfig(s, method));
    set('body_contains', s('body_contains'));
    set('cert_warn_days', n('cert_warn_days'));
    const h3 = s('http3');
    if (h3 && h3 !== 'report' && h3 !== 'require')
      throw new FormError('HTTP/3 is off, report or require.');
    set('http3', h3 || undefined);
    const text = String(b.cfg_assertions ?? '');
    const list = parseAssertions(text);
    if (list.length) {
      cfg.assertions = list;
      cfg.assertions_text = text.trim();
    }
  }
  if (type === 'api') {
    const text = String(b.cfg_steps ?? '').trim();
    cfg.steps = parseApiSteps(text);
    cfg.steps_text = text;
  }
  if (type === 'ping') {
    const count = n('count') ?? 5;
    if (!Number.isInteger(count) || count < 1 || count > 50)
      throw new FormError('Ping count must be 1 to 50.');
    set('count', count);
    set('loss_threshold', n('loss_threshold') ?? 20);
    set('max_avg_ms', n('max_avg_ms'));
  }
  if (type === 'http' || type === 'api') Object.assign(cfg, signInConfig(s), connectionConfig(s));
  if (type === 'http' || type === 'api' || type === 'browser') {
    // How this check reaches the network: the agent's own proxy (blank), no proxy, or a specific
    // one. The URL may use {{secret.NAME}} for credentials.
    const proxy = s('proxy');
    if (
      proxy &&
      proxy !== 'direct' &&
      !(proxy.startsWith('@') && PROXY_NAME.test(proxy.slice(1)))
    ) {
      let ok = false;
      try {
        const u = new URL(proxy.replace(/\{\{\s*secret\.[A-Za-z0-9_]+\s*\}\}/g, 'x'));
        ok = ['http:', 'https:', 'socks5:'].includes(u.protocol) && !!u.hostname;
      } catch {
        ok = false;
      }
      if (!ok)
        throw new FormError(
          'Proxy must be blank (use the agent\'s), "direct", a saved proxy (@name), or a URL like http://proxy.corp:3128 or socks5://proxy:1080.',
        );
    }
    // a browser check's proxy is its browser setting (pw_proxy): there is one place for it
    if (type !== 'browser') set('proxy', proxy);
    if (['on', 'true'].includes(s('insecure_tls'))) cfg.insecure_tls = true;
    // The network to a proxy, and the path to it, are measured by default whenever the check goes through one: nothing to tick. Only an explicit
    // "off" is kept (the API can say it).
    for (const k of ['proxy_metrics', 'proxy_path'] as const) {
      if (['false', 'off'].includes(s(k))) cfg[k] = false;
      else if (['on', 'true'].includes(s(k))) cfg[k] = true;
    }
    if (cfg.proxy_metrics !== false) {
      const pn = n('proxy_probes');
      if (pn !== undefined) cfg.proxy_probes = Math.min(30, Math.max(3, pn));
      const pt = n('proxy_probe_timeout_ms');
      if (pt !== undefined) cfg.proxy_probe_timeout_ms = Math.min(5000, Math.max(100, pt));
    } // measure loss, latency and jitter to the proxy itself
    if (['on', 'true'].includes(s('traceparent'))) cfg.traceparent = true; // W3C trace context header on every request of the run
  }
  // The route to the destination is part of every check that has one, by default. The form says whether it was shown (so an unticked box means "off");
  // the API says it with true or false.
  if (PATH_TYPES.includes(type)) {
    const on = ['on', 'true'].includes(s('network_path'));
    if (s('network_path_set')) {
      if (!on) cfg.network_path = false;
    } else if (['false', 'off'].includes(s('network_path'))) cfg.network_path = false;
    else if (on) cfg.network_path = true;
    const every = n('network_path_every_s');
    if (every !== undefined && cfg.network_path !== false)
      cfg.network_path_every_s = Math.min(3600, Math.max(60, every));
  }
  if (PATH_TYPES.includes(type) && ['on', 'true'].includes(s('capture_on_failure')))
    cfg.capture_on_failure = true;
  if (type === 'browser') {
    const pw = Object.fromEntries(BROWSER_SETTINGS.map((x) => [x.key, s(x.key)]));
    const problem = settingsProblem(pw);
    if (problem) throw new FormError(problem);
    Object.assign(cfg, cleanSettings(pw));
  }
  if (type === 'ssl') {
    set('warn_days', n('warn_days') ?? 14);
    if (s('verify') === 'false') cfg.verify = 'false';
  }
  if (type === 'bgp') {
    const asn = s('expected_asn');
    if (asn && !/^(AS)?\d+([ ,]+(AS)?\d+)*$/i.test(asn))
      throw new FormError('Expected origin must be AS numbers, e.g. 15169 or AS15169, AS36040.');
    set('expected_asn', asn);
    set('min_visibility', n('min_visibility'));
    set('max_updates', n('max_updates'));
    set('max_path_changes', n('max_path_changes'));
    set('window_minutes', n('window_minutes'));
  }
  if (type === 'dns') {
    set('record_type', s('record_type').toUpperCase() || 'A');
    set('server', s('server'));
    set('servers', s('servers'));
    if (['overlap', 'any'].includes(s('agreement'))) cfg.agreement = s('agreement');
    set('expect', s('expect'));
    if (s('transport') === 'tcp') cfg.transport = 'tcp';
    if (s('class') === 'CH') cfg.class = 'CH';
    if (s('recursion') === 'off') cfg.recursion = false;
    const mode = s('mode');
    if (mode === 'trace') cfg.trace = true;
    if (mode === 'dnssec') {
      cfg.dnssec = true;
      set('warn_days', n('warn_days') ?? 7);
      if (s('expect_signed') === 'false') cfg.expect_signed = false;
      if (['on', 'true'].includes(s('verify_chain'))) cfg.verify_chain = true;
    }
  }
  const flag = (k: string) => ['on', 'true'].includes(s(k));
  if (type === 'smtp') {
    if (flag('starttls')) cfg.starttls = true;
    if (flag('implicit_tls')) cfg.implicit_tls = true;
    if (s('verify') === 'false') cfg.verify = false;
    set('username', s('username'));
    set('password', s('password'));
    set('warn_days', n('warn_days') ?? 14);
    const rcpt = s('rcpt_to');
    if (rcpt && !/^[^\s@]+@[^\s@]+$/.test(rcpt))
      throw new FormError('Recipient must be an email address.');
    set('rcpt_to', rcpt);
    set('mail_from', s('mail_from'));
    if (rcpt) set('expect_rcpt', s('expect_rcpt') === 'reject' ? 'reject' : 'accept');
  }
  if (type === 'ftp') {
    const t = s('tls') || 'none';
    if (!['none', 'explicit', 'implicit'].includes(t))
      throw new FormError('FTP security must be none, explicit or implicit.');
    if (t !== 'none') cfg.tls = t;
    if (s('verify') === 'false') cfg.verify = false;
    set('username', s('username'));
    set('password', s('password'));
    set('path', s('path'));
    if (flag('download')) cfg.download = true;
    set('min_bytes', n('min_bytes'));
  }
  if (type === 'ssh') {
    set('username', s('username'));
    set('password', s('password'));
    set('private_key', String(b.cfg_private_key ?? '').trim());
    set('command', s('command'));
    set('expect_output', s('expect_output'));
    set('banner_contains', s('banner_contains'));
    const hk = s('host_key_sha256');
    if (hk && !/^(SHA256:)?[A-Za-z0-9+/]{43}=?$/.test(hk))
      throw new FormError(
        'Host key must look like SHA256:… (the fingerprint ssh-keygen -lf prints).',
      );
    set('host_key_sha256', hk);
    const ex = n('expect_exit');
    if (ex !== undefined && ex !== 0) cfg.expect_exit = ex;
    if (cfg.command && !cfg.username) throw new FormError('Running a command needs a username.');
    if (cfg.username && !cfg.password && !cfg.private_key)
      throw new FormError(
        'Logging in needs a password or a private key (use {{secret.NAME}} for both).',
      );
  }
  if (type === 'domain') {
    const w = n('warn_days') ?? 30;
    if (!Number.isInteger(w) || w < 0 || w > 3650)
      throw new FormError('Warn this many days before expiry: 0 to 3650.');
    set('warn_days', w);
    const rs = s('rdap_server');
    if (rs && !/^https?:\/\/[^\s]+$/.test(rs))
      throw new FormError('The RDAP server must be an http(s) address.');
    set('rdap_server', rs);
  }
  if (['postgres', 'mysql', 'redis', 'mongodb'].includes(type)) {
    const tls = s('tls');
    if (tls && !['require', 'verify'].includes(tls))
      throw new FormError('Encryption is off, require or verify.');
    set('tls', tls);
    if (type !== 'mongodb') {
      set('username', s('username'));
      set('password', s('password'));
    }
    if (type === 'postgres' || type === 'mysql') {
      set('database', s('database'));
      set('query', String(b.cfg_query ?? '').trim());
      set('expect', s('expect'));
    }
    if (type === 'redis') {
      const d = n('database');
      if (d !== undefined && (!Number.isInteger(d) || d < 0 || d > 255))
        throw new FormError('Redis database is a number from 0 to 255.');
      set('database', d || undefined);
      set('command', s('command'));
      set('expect', s('expect'));
    }
    if (cfg.password && !cfg.username && type === 'mysql')
      throw new FormError('A password needs a username.');
  }
  if (type === 'ntp') {
    set('max_offset_ms', n('max_offset_ms') ?? 100);
    set('max_delay_ms', n('max_delay_ms'));
    set('max_stratum', n('max_stratum') ?? 15);
  }
  if (type === 'udp') {
    const hexed = s('payload_hex') === 'true';
    const payload = s('payload');
    if (!payload) throw new FormError('A UDP check needs a message to send.');
    if (payload.length > 8192) throw new FormError('The message is at most 8192 characters.');
    const isHex = (v: string) => /^([0-9a-f]{2}[\s:]*)+$/i.test(v.trim());
    if (hexed && !isHex(payload))
      throw new FormError(
        'The message is not valid hex: write bytes as pairs of hex digits, e.g. 01 00 ff.',
      );
    set('payload', payload);
    if (hexed) cfg.payload_hex = true;
    const match = s('match') || 'contains';
    if (!['contains', 'equals', 'regex'].includes(match))
      throw new FormError('The answer must contain, equal or match the expected value.');
    const expect = s('expect');
    if (expect && match === 'regex') {
      try {
        new RegExp(expect);
      } catch {
        throw new FormError('The expected pattern is not a valid regular expression.');
      }
    }
    const expectHex = s('expect_hex') === 'true' && match !== 'regex';
    if (expect && expectHex && !isHex(expect))
      throw new FormError('The expected answer is not valid hex.');
    set('expect', expect);
    if (expect) cfg.match = match;
    if (expect && expectHex) cfg.expect_hex = true;
    const rtt = n('max_rtt_ms');
    if (rtt !== undefined && (!Number.isInteger(rtt) || rtt < 1))
      throw new FormError('The longest wait for an answer is a whole number of milliseconds.');
    set('max_rtt_ms', rtt);
  }
  if (type === 'websocket') {
    set('send', s('send'));
    set('expect', s('expect'));
    set('subprotocol', s('subprotocol'));
    if (s('verify') === 'false') cfg.verify = false;
  }
  if (type === 'grpc') {
    const service = s('service');
    if (service && (service.length > 200 || /\p{Cc}/u.test(service)))
      throw new FormError(
        'The gRPC service name is at most 200 characters, with no control characters.',
      );
    set('service', service);
    const expected = s('expect_status').toUpperCase();
    if (expected && !GRPC_STATUSES.includes(expected))
      throw new FormError(`The expected gRPC status is one of ${GRPC_STATUSES.join(', ')}.`);
    set('expect_status', expected === 'SERVING' ? undefined : expected);
    if (s('tls') === 'false') cfg.tls = false;
    if (s('verify') === 'false') cfg.verify = false;
  }
  if (type === 'sip') {
    const t = s('transport') || 'udp';
    if (!['udp', 'tcp'].includes(t)) throw new FormError('SIP transport must be udp or tcp.');
    set('transport', t);
    const method = s('method') || 'options';
    if (!['options', 'register'].includes(method))
      throw new FormError('SIP test must be OPTIONS or REGISTER.');
    set('method', method === 'options' ? undefined : method);
    if (method === 'register') {
      if (!s('username')) throw new FormError('A SIP registration needs a username.');
      set('username', s('username'));
      set('password', s('password'));
      set('domain', s('domain'));
      set('expires', n('expires'));
      if (flag('keep_registered')) cfg.keep_registered = true;
    }
    if (flag('any_response')) cfg.any_response = true;
    set('expect_status', n('expect_status'));
  }
  if (type === 'snmp') {
    const ver = s('version') || '2c';
    if (!['2c', '3'].includes(ver)) throw new FormError('SNMP version must be 2c or 3.');
    set('version', ver === '2c' ? undefined : ver);
    if (ver === '3') {
      if (!s('user')) throw new FormError('SNMPv3 needs a user name.');
      set('user', s('user'));
      set('context', s('context'));
      const authProto = s('auth_protocol') || 'sha';
      if (!['md5', 'sha', 'sha224', 'sha256', 'sha384', 'sha512'].includes(authProto))
        throw new FormError('Unknown SNMPv3 authentication protocol.');
      const privProto = s('priv_protocol') || 'aes';
      if (!['aes', 'des'].includes(privProto))
        throw new FormError('Unknown SNMPv3 privacy protocol.');
      const authPass = s('auth_password');
      const privPass = s('priv_password');
      if (privPass && !authPass)
        throw new FormError('SNMPv3 privacy needs an authentication password too.');
      for (const [label, v] of [
        ['authentication', authPass],
        ['privacy', privPass],
      ] as const)
        if (v && !/^\{\{secret\.[A-Za-z0-9_]+\}\}$/.test(v) && v.length < 8)
          throw new FormError(`The SNMPv3 ${label} password must be at least 8 characters.`);
      if (authPass) {
        set('auth_protocol', authProto);
        set('auth_password', authPass);
      }
      if (privPass) {
        set('priv_protocol', privProto);
        set('priv_password', privPass);
      }
    } else set('community', s('community') || 'public');
    const preset = s('preset');
    if (preset && !['interfaces', 'system', 'neighbors'].includes(preset))
      throw new FormError('Unknown SNMP preset.');
    set('preset', preset);
    const text = String(b.cfg_oids ?? '').trim();
    const oids: Record<string, unknown>[] = [];
    if (text.startsWith('[')) {
      try {
        for (const o of JSON.parse(text))
          oids.push(typeof o === 'string' ? { oid: o, name: o } : o);
      } catch {
        throw new FormError('OIDs must be lines, or valid JSON.');
      }
    } else
      for (const line of text
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)) {
        const [oid, ...rest] = line.split(/\s+/);
        if (!/^\.?\d+(\.\d+){2,}$/.test(oid))
          throw new FormError(`"${oid}" is not an OID like 1.3.6.1.2.1.1.3.0.`);
        const o: Record<string, unknown> = { oid: oid.replace(/^\./, '') };
        const words: string[] = [];
        for (const w of rest) {
          const m = /^(min|max|equals)=(.+)$/.exec(w);
          if (m) o[m[1]] = m[1] === 'equals' ? m[2] : Number(m[2]);
          else if (w === 'rate') o.rate = true;
          else words.push(w);
        }
        if (words.length) o.name = words.join(' ');
        for (const k of ['min', 'max'])
          if (k in o && !Number.isFinite(o[k] as number))
            throw new FormError(`${k}= needs a number in "${line}".`);
        oids.push(o);
      }
    if (!oids.length && !preset) throw new FormError('Give at least one OID, or choose a preset.');
    if (oids.length) {
      cfg.oids = oids;
      cfg.oids_text = text.startsWith('[') ? undefined : text;
    }
    set('interfaces', s('interfaces'));
    set('expect_up', s('expect_up'));
    set('max_util_pct', n('max_util_pct'));
    set('max_errors_per_s', n('max_errors_per_s'));
    set('max_cpu_pct', n('max_cpu_pct'));
    set('max_discards_per_s', n('max_discards_per_s'));
    set('max_memory_pct', n('max_memory_pct'));
    set('rate_seconds', n('rate_seconds'));
    set('expect_neighbors', s('expect_neighbors'));
    const minN = n('min_neighbors');
    if (minN !== undefined && !(Number.isInteger(minN) && minN >= 1 && minN <= 1000))
      throw new FormError('The minimum number of neighbours is a whole number from 1.');
    set('min_neighbors', minN);
  }
  if (type === 'perf') {
    const m = s('mode') || 'voice';
    if (!['voice', 'latency', 'bandwidth'].includes(m))
      throw new FormError('Mode must be voice, latency or bandwidth.');
    set('mode', m);
    set('key', s('key'));
    set('seconds', n('seconds'));
    for (const k of [
      'max_loss_pct',
      'max_discard_pct',
      'max_jitter_ms',
      'max_rtt_ms',
      'min_upload_mbps',
      'min_download_mbps',
    ])
      set(k, n(k));
    const mos = n('min_mos');
    if (mos !== undefined && !(mos >= 1 && mos <= 4.5))
      throw new FormError('Minimum MOS is between 1 and 4.5.');
    set('min_mos', mos === undefined ? undefined : String(mos));
  }
  if (type === 'a2a') {
    const mode = s('peers_mode') || 'all';
    if (!['all', 'pick'].includes(mode))
      throw new FormError('Test every other agent, or pick which ones.');
    set('peers_mode', mode);
    if (mode === 'pick') {
      const ids = (
        Array.isArray(b.cfg_peer_ids) ? b.cfg_peer_ids : b.cfg_peer_ids ? [b.cfg_peer_ids] : []
      )
        .map(String)
        .filter((x) => /^[0-9a-f-]{36}$/i.test(x));
      if (!ids.length)
        throw new FormError('Pick at least one agent to test, or choose every other agent.');
      if (ids.length > 200) throw new FormError('Pick up to 200 agents.');
      cfg.peer_ids = [...new Set(ids)];
    }
    const packets = n('packets');
    if (packets !== undefined && (!Number.isInteger(packets) || packets < 10 || packets > 500))
      throw new FormError('Packets per path is 10 to 500.');
    set('packets', packets);
    const gap = n('interval_ms');
    if (gap !== undefined && (!Number.isInteger(gap) || gap < 5 || gap > 1000))
      throw new FormError('The gap between packets is 5 to 1000 ms.');
    set('interval_ms', gap);
    const loss = n('max_loss_pct');
    if (loss !== undefined && !(loss >= 0 && loss <= 100))
      throw new FormError('Packet loss limit is 0 to 100%.');
    set('max_loss_pct', loss);
    for (const k of ['max_rtt_ms', 'max_jitter_ms', 'min_mbps']) {
      const v = n(k);
      if (v !== undefined && !(v > 0))
        throw new FormError(
          `${k === 'max_rtt_ms' ? 'Round-trip' : k === 'max_jitter_ms' ? 'Jitter' : 'Throughput'} limit must be a positive number.`,
        );
      set(k, v);
    }
    if (['on', 'true'].includes(s('throughput'))) cfg.throughput = true;
  }
  if (type === 'browser') {
    const spec = s('spec');
    if (!spec) throw new FormError('Browser checks need a Playwright spec file name.');
    if (spec.includes('..') || spec.startsWith('/') || spec.startsWith('-') || /\p{Cc}/u.test(spec))
      throw new FormError('Spec must be a relative file name inside the agent tests folder.');
    set('spec', spec);
    // Team secrets this test reads as process.env.VANTAGEPROBE_SECRET_<NAME>.
    const names = s('secrets')
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((n) => n.toUpperCase());
    for (const n of names)
      if (!SECRET_NAME.test(n))
        throw new FormError(
          `"${n}" is not a valid secret name (letters, digits and underscores, starting with a letter).`,
        );
    set('secrets', [...new Set(names)].join(', '));
    if (['on', 'true'].includes(s('filmstrip')) && !cfg.pw_filmstrip) cfg.pw_filmstrip = 'always'; // the older option, still accepted
    if (['on', 'true'].includes(s('visual'))) {
      // compare the screenshots a test takes with a baseline
      cfg.visual = true;
      const tol = n('visual_tolerance');
      if (tol !== undefined) {
        if (!Number.isFinite(tol) || tol < 0 || tol > 100)
          throw new FormError('Visual tolerance is a percentage from 0 to 100.');
        cfg.visual_tolerance = tol;
      }
      if (isOff(s('visual_fail')) || (b.cfg_visual_set !== undefined && s('visual_fail') === ''))
        cfg.visual_fail = false;
    }
    if (['on', 'true'].includes(s('capture_headers'))) cfg.capture_headers = true;
    // Page quality is measured unless turned off; budgets are optional limits on it, a warning unless they are a requirement.
    if (['on', 'true'].includes(s('quality_off')) || isOff(s('quality'))) cfg.quality = false;
    const budgets: Record<string, number> = {};
    for (const [k, label, max] of BUDGET_FIELDS) {
      const raw = s(`budget_${k}`);
      if (raw === '') continue;
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > max)
        throw new FormError(`${label} budget must be a number from 0 to ${max}.`);
      budgets[k] = v;
    }
    // From the API and Terraform: config.budgets as an object (it arrives here as JSON text).
    if (s('budgets').startsWith('{')) {
      let given: Record<string, unknown>;
      try {
        given = JSON.parse(s('budgets'));
      } catch {
        throw new FormError('Budgets must be an object of numbers, such as {"page_kb": 2048}.');
      }
      for (const k of Object.keys(given))
        if (!BUDGET_FIELDS.some((f) => f[0] === k))
          throw new FormError(
            `Unknown budget "${k}". Known: ${BUDGET_FIELDS.map((f) => f[0]).join(', ')}.`,
          );
      for (const [k, label, max] of BUDGET_FIELDS) {
        const v = given[k];
        if (v === undefined || v === null || v === '') continue;
        if (typeof v !== 'number' || v < 0 || v > max)
          throw new FormError(`${label} budget must be a number from 0 to ${max}.`);
        budgets[k] = v;
      }
    }
    if (Object.keys(budgets).length) {
      cfg.budgets = budgets;
      const enforce = s('budget_enforce') || 'warn';
      if (!['warn', 'fail'].includes(enforce))
        throw new FormError('Budgets either warn or fail the run.');
      if (enforce === 'fail') cfg.budget_enforce = 'fail';
    }
    // One control, "Devices": one ticked is the single device a check always had, several run the test on each. Both stored shapes are still
    // accepted from the API; a list wins over the single device.
    const device = s('device');
    if (device && !DEVICES.includes(device))
      throw new FormError('Unknown device. Pick one from the list.');
    set('device', device);
    const raw = String(b.cfg_devices ?? '').trim();
    if (raw) {
      let list: string[];
      if (raw.startsWith('[')) {
        try {
          list = JSON.parse(raw).map(String);
        } catch {
          throw new FormError('Devices must be a list of names.');
        }
      } else
        list = raw
          .split(/[,\n]+/)
          .map((x) => x.trim())
          .filter(Boolean);
      list = [...new Set(list)];
      for (const d of list)
        if (d !== 'Desktop' && !DEVICES.includes(d))
          throw new FormError(`Unknown device "${d}". Pick from the list.`);
      if (list.length > 6) throw new FormError('Test on up to 6 devices at a time.');
      if (list.length > 1) {
        cfg.devices = list;
        delete cfg.device;
      } else if (list.length === 1) {
        // a single device is the plain setting; Desktop alone is no emulation at all
        if (list[0] === 'Desktop') delete cfg.device;
        else cfg.device = list[0];
      }
    }
  }
  if (type === 'traceroute') {
    const proto = s('protocol').toLowerCase() || 'icmp';
    if (!['icmp', 'tcp', 'udp', 'sctp'].includes(proto))
      throw new FormError('Traceroute protocol must be tcp, udp, icmp or sctp.');
    set('protocol', proto);
    set('port', n('port'));
    set('cycles', n('cycles') ?? 10);
    set('loss_threshold', n('loss_threshold') ?? 20);
    const flows = n('flows');
    if (flows !== undefined) {
      if (!Number.isInteger(flows) || flows < 1 || flows > 16)
        throw new FormError('Flows must be a whole number from 1 to 16.');
      if (flows > 1 && proto === 'icmp')
        throw new FormError(
          'Probing several flows needs the tcp or udp protocol: echo requests carry no port, so they all take the same path.',
        );
      set('flows', flows);
    }
    // how far to trace, and what the path may be before the run fails: how many hops it has, how slow the destination answers
    const range = (key: string, lo: number, hi: number, what: string) => {
      const v = n(key);
      if (v === undefined) return;
      if (!Number.isInteger(v) || v < lo || v > hi)
        throw new FormError(`${what} must be a whole number from ${lo} to ${hi}.`);
      cfg[key] = v;
    };
    range('max_ttl', 5, 64, 'Stop at hop');
    range('fail_hops_over', 1, 64, 'The longest path allowed');
    range('fail_latency_over_ms', 1, 60000, 'The slowest destination allowed');
    if (b.cfg_rdns_set !== undefined && !['on', 'true'].includes(s('rdns'))) cfg.rdns = false; // an unticked box sends nothing; only the check form sends the marker field, and it shows the box ticked by default
    if (['on', 'true'].includes(s('mtu'))) cfg.mtu = true; // measure the largest packet the path carries unfragmented
    if (
      isOff(s('fail_on_broken_path')) ||
      (b.cfg_broken_set !== undefined && s('fail_on_broken_path') === '')
    )
      cfg.fail_on_broken_path = false; // a JSON false, or an unchecked box (which sends nothing; only the check form sends the marker field, and it shows the box checked by default)
  }
  return cfg;
}

/** Playwright device profiles the agent can emulate (viewport, user agent, touch, scale) in Chromium. */
/** The budgets a browser check can set: name, label and the largest value accepted (quality.ts reads the same names). */
export const BUDGET_FIELDS: [string, string, number][] = [
  ['page_kb', 'Page weight', 1_000_000],
  ['js_kb', 'JavaScript', 1_000_000],
  ['css_kb', 'CSS', 1_000_000],
  ['image_kb', 'Images', 1_000_000],
  ['font_kb', 'Fonts', 1_000_000],
  ['third_party_kb', 'Third-party', 1_000_000],
  ['requests', 'Requests', 100_000],
  ['perf_score', 'Performance score', 100],
  ['a11y_issues', 'Accessibility', 10_000],
];

export const DEVICES = [
  'Desktop Chrome HiDPI',
  'Desktop Edge',
  'iPhone SE',
  'iPhone 13',
  'iPhone 14',
  'Pixel 5',
  'Pixel 7',
  'Galaxy S9+',
  'Moto G4',
  'iPad (gen 7)',
  'iPad Pro 11',
  'Galaxy Tab S4',
];
/** What a member limited to some groups may open: checks, runs, dashboards and reports (all filtered to their groups by the database), and their own account. */
export const RESTRICTED_PAGES = [
  '/',
  '/checks',
  '/runs',
  '/runs.csv',
  '/dashboards',
  '/sla',
  '/sla.csv',
  '/explore',
  '/explore.csv',
  '/ui/search',
  '/artifacts',
  '/assets',
  '/org/switch',
  '/logout',
  '/settings/password',
  '/settings/email',
  '/settings/2fa',
];
export const RESTRICTED_OK = (urlPath: string, method: string): boolean => {
  if (urlPath === '/checks/bulk' || /^\/checks\/[^/]+\/(versions|duplicate)/.test(urlPath))
    return true;
  if (urlPath === '/settings') return method === 'GET' || method === 'HEAD'; // their own account page; nothing under /settings/ except the account routes below
  if (method !== 'GET' && method !== 'HEAD' && urlPath === '/sla') return false;
  return RESTRICTED_PAGES.some((p) => urlPath === p || (p !== '/' && urlPath.startsWith(p + '/')));
};
export const TAG_RE = /^[a-z0-9][a-z0-9:_.-]{0,29}$/;
/** "Prod, Checkout" -> ['checkout', 'prod']: lower-case, unique, sorted, at most 10. */
export function parseTags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.join(',') : String(v ?? '');
  const tags = [
    ...new Set(
      raw
        .split(/[,\n]+/)
        .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
        .filter(Boolean),
    ),
  ].sort();
  for (const t of tags)
    if (!TAG_RE.test(t))
      throw new FormError(
        `"${t}" is not a valid tag (letters, digits, dashes, colons or dots, up to 30 characters).`,
      );
  if (tags.length > 10) throw new FormError('A check can have up to 10 tags.');
  return tags;
}

export function parseCheckForm(b: Input) {
  const name = String(b.name ?? '').trim();
  if (!name) throw new FormError('Name is required.');
  const type = String(b.type ?? '');
  if (!TYPES.includes(type)) throw new FormError('Unknown check type.');
  const slug = slugify(String(b.slug ?? '').trim() || name);
  if (!slug) throw new FormError('Slug could not be derived; enter letters or digits.');
  const target =
    String(b.target ?? '').trim() ||
    (type === 'heartbeat' ? 'heartbeat' : type === 'a2a' ? 'agents' : '');
  if (!target) throw new FormError('Target is required.');
  // the agent passes targets to tools such as mtr and ping as arguments: one that starts with "-"
  // would be read as an option
  if (/^-|\p{Cc}/u.test(target))
    throw new FormError('A target cannot start with "-" or contain control characters.');
  const templated = /\{\{\s*var\./.test(target); // shape is checked when the agent leases it, once the value is known
  if (!templated && (type === 'http' || type === 'browser')) {
    try {
      const u = new URL(target);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
    } catch {
      throw new FormError('Target must be a full http(s) URL.');
    }
  }
  if (
    !templated &&
    ['smtp', 'ftp', 'sip', 'snmp', 'ssh', 'ntp', 'grpc'].includes(type) &&
    !/^[^\s/:]+(:\d{1,5})?$/.test(target)
  )
    throw new FormError(
      `${type.toUpperCase()} target must be a host name or IP, optionally host:port.`,
    );
  if (!templated && type === 'udp' && !/^(\[[0-9a-f:.]+\]|[^\s/:]+):\d{1,5}$/i.test(target))
    throw new FormError('UDP target must be host:port, e.g. radius.example.com:1812.');
  if (!templated && type === 'websocket') {
    try {
      const u = new URL(target);
      if (!['ws:', 'wss:'].includes(u.protocol)) throw new Error();
    } catch {
      throw new FormError('WebSocket target must be a full ws:// or wss:// address.');
    }
  }
  if (!templated && type === 'perf' && !/^[^\s/:]+:\d{1,5}$/.test(target))
    throw new FormError(
      'Performance target must be host:port of an agent running the echo responder (AGENT_ECHO_LISTEN).',
    );
  if (
    !templated &&
    type === 'domain' &&
    !/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(target)
  )
    throw new FormError(
      'Domain target must be a domain name such as example.com (without http:// or a path).',
    );
  if (
    !templated &&
    ['postgres', 'mysql', 'redis', 'mongodb'].includes(type) &&
    !/^[^\s/:]+(:\d{1,5})?$/.test(target)
  )
    throw new FormError(`${type} target must be a host name or IP, optionally host:port.`);
  if (!templated && type === 'ssl' && !/^[^\s/:]+(:\d{1,5})?$/.test(target))
    throw new FormError('SSL target must be a host name, optionally host:port.');
  if (!templated && type === 'bgp' && !/^[0-9a-fA-F.:]+(\/\d{1,3})?$/.test(target))
    throw new FormError('BGP target must be an IP prefix like 203.0.113.0/24 or a single IP.');
  if (!templated && type === 'tcp' && !/^[^:\s]+:\d{1,5}$/.test(target))
    throw new FormError('TCP target must be host:port.');
  const interval = Number(b.interval_seconds);
  if (!Number.isInteger(interval) || interval < 10)
    throw new FormError('Interval must be at least 10 seconds.');
  const timeout = Number(b.timeout_seconds || 60);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600)
    throw new FormError('Timeout must be 1–600 seconds.');
  const agentIds = asArray(b.agent_ids).filter(isUuid);
  const allAgents = b.scope ? b.scope === 'all' : b.all_agents === 'on';
  const sites: { site: string; every: boolean }[] = [];
  for (const [k, v] of Object.entries(b)) {
    const m = /^site_mode__(.+)$/.exec(k);
    if (m && (v === 'one' || v === 'all')) sites.push({ site: m[1], every: v === 'all' });
  }
  const group = String(b.group_name ?? '')
    .trim()
    .slice(0, 60);
  const environmentId = isUuid(String(b.environment_id ?? '')) ? String(b.environment_id) : null;
  return {
    name,
    type,
    slug,
    target,
    interval,
    timeout,
    enabled: b.enabled === 'on',
    allAgents,
    agentIds,
    sites,
    group: group || null,
    environmentId,
    tags: parseTags(b.tags),
    config: buildConfig(type, b),
  };
}

export async function listFiles(cfg: Config, uid: string) {
  const out = { shots: [] as string[], videos: [] as string[], traces: [] as string[] };
  for (const f of await evidenceFor(cfg).list(uid)) {
    const parts = f.name.split('/');
    // `attachments` holds the copies Playwright makes of what a test attached (named with a hash): the same pictures again, not more of them
    if (
      parts.length > 5 ||
      parts.slice(0, -1).some((d) => d === 'html' || d === 'data' || d === 'attachments')
    )
      continue;
    const name = parts[parts.length - 1];
    if (/\.(png|jpe?g)$/i.test(name)) out.shots.push(f.name);
    else if (/\.webm$/i.test(name)) out.videos.push(f.name);
    else if (name === 'trace.zip') out.traces.push(f.name);
  }
  for (const k of Object.keys(out) as (keyof typeof out)[]) out[k].sort();
  return out;
}

/**
 * A copy is made with its original's slug and "-copy" (see versions.ts). When it is renamed and its slug was left as that, the slug follows the new
 * name, so alerts, the API and checks as code stop calling it after the check it was copied from. Any other slug is left alone: checks as code
 * finds checks by slug, and one set on purpose must not change with the name.
 */
async function followRename(
  db: Db,
  org: string,
  id: string,
  name: string,
  slug: string,
): Promise<string> {
  const old = (
    await db.query<{ name: string; slug: string }>(
      'SELECT name, slug FROM checks WHERE id = $1 AND org_id = $2',
      [id, org],
    )
  ).rows[0];
  if (!old || slug !== old.slug || name === old.name || !/-copy(-\d+)?$/.test(old.slug))
    return slug;
  const base = slugify(name);
  if (!base) return slug;
  let next = base;
  for (let i = 2; ; i++) {
    const taken = await db.query(
      'SELECT 1 FROM checks WHERE org_id = $1 AND slug = $2 AND id <> $3',
      [org, next, id],
    );
    if (!taken.rowCount) return next;
    next = `${base}-${i}`;
  }
}

export async function saveCheckDb(
  db: Db,
  id: string | null,
  body: Input,
  org: string,
  allowedGroups: string[] | null = null,
): Promise<string> {
  const f = parseCheckForm(body);
  if (id) f.slug = await followRename(db, org, id, f.name, f.slug);
  if (allowedGroups && (!f.group || !allowedGroups.includes(f.group)))
    throw new FormError(
      `You can manage checks in ${allowedGroups.length === 1 ? 'the group' : 'these groups'}: ${allowedGroups.join(', ')}. Set the check's Group to one of them.`,
    );
  const refs = [...secretRefs(f.target, f.config)];
  if (refs.length) {
    const have = new Set(
      (
        await db.query('SELECT name FROM secrets WHERE org_id = $1 AND name = ANY($2)', [org, refs])
      ).rows.map((r) => r.name),
    );
    const missing = refs.filter((n) => !have.has(n));
    if (missing.length)
      throw new FormError(
        `Unknown secret${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Create ${missing.length > 1 ? 'them' : 'it'} in the Library first.`,
      );
  }
  if (
    f.environmentId &&
    !(
      await db.query('SELECT 1 FROM environments WHERE id = $1 AND org_id = $2', [
        f.environmentId,
        org,
      ])
    ).rowCount
  )
    throw new FormError('Unknown environment.');
  const vrefs = [...varRefs(f.target, f.config)];
  if (vrefs.length) {
    const have = new Set(
      (
        await db.query(
          'SELECT name FROM variables WHERE org_id = $1 AND env_id IS NULL AND name = ANY($2)',
          [org, vrefs],
        )
      ).rows.map((r) => r.name),
    );
    const missing = vrefs.filter((n) => !have.has(n));
    if (missing.length)
      throw new FormError(
        `Unknown variable${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Create ${missing.length > 1 ? 'them' : 'it'} under Variables first.`,
      );
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let cid = id;
    if (id) {
      await client.query(
        `UPDATE checks SET name=$2, slug=$3, type=$4, target=$5, config=$6, interval_seconds=$7, timeout_seconds=$8,
                          enabled=$9, all_agents=$10, group_name=$11, environment_id=$13, tags=$14, ping_token = CASE WHEN $4 = 'heartbeat' THEN COALESCE(ping_token, $15) ELSE NULL END, updated_at=now() WHERE id=$1 AND org_id=$12`,
        [
          id,
          f.name,
          f.slug,
          f.type,
          f.target,
          JSON.stringify(f.config),
          f.interval,
          f.timeout,
          f.enabled,
          f.allAgents,
          f.group,
          org,
          f.environmentId,
          f.tags,
          newPingToken(),
        ],
      );
    } else {
      cid = (
        await client.query(
          `INSERT INTO checks (name, slug, type, target, config, interval_seconds, timeout_seconds, enabled, all_agents, group_name, org_id, environment_id, tags, ping_token)
                                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [
            f.name,
            f.slug,
            f.type,
            f.target,
            JSON.stringify(f.config),
            f.interval,
            f.timeout,
            f.enabled,
            f.allAgents,
            f.group,
            org,
            f.environmentId,
            f.tags,
            f.type === 'heartbeat' ? newPingToken() : null,
          ],
        )
      ).rows[0].id;
    }
    await client.query('DELETE FROM check_agents WHERE check_id = $1', [cid]);
    for (const a of f.agentIds)
      await client.query(
        'INSERT INTO check_agents (check_id, agent_id) SELECT $1, id FROM agents WHERE id = $2 AND org_id = $3 ON CONFLICT DO NOTHING',
        [cid, a, org],
      );
    await client.query('DELETE FROM check_sites WHERE check_id = $1', [cid]);
    for (const st of f.sites)
      await client.query(
        'INSERT INTO check_sites (check_id, site, every_agent) VALUES ($1,$2,$3)',
        [cid, st.site, st.every],
      );
    await client.query('COMMIT');
    return cid as string;
  } catch (e) {
    await client.query('ROLLBACK');
    if ((e as { code?: string }).code === '23505')
      throw new FormError('That slug is already used by another check.');
    throw e;
  } finally {
    client.release();
  }
}
