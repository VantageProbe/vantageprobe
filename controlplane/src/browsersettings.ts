import type { Db } from './db';
import type { Input } from './views';

/**
 * How a browser test runs, as choices. They used to be lines in playwright.config.ts; now the team picks a default for each here, a check can
 * override any of them, and the control plane hands the result to the agent with every job. The agent applies it on top of whatever configuration
 * the tests repository has, so a repository that has none, or an old one, behaves the same.
 */

export interface Choice {
  value: string;
  label: string;
}
export interface Setting {
  key: string;
  label: string;
  help: string;
  kind: 'choice' | 'seconds' | 'text' | 'lines';
  /** For text and lines: what is wrong with a value, or null when it can be used. */
  problem?: (v: string) => string | null;
  options?: Choice[];
  /** What applies when neither the check nor the team says: the value the tests repository's own configuration has always had. */
  builtIn: string | number;
  min?: number;
  max?: number;
  placeholder?: string;
}

const HOST =
  /^(\*\.)?[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const IP = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-fA-F]*:[0-9a-fA-F:]+)$/;
const SECRET = /\{\{\s*secret\.[A-Za-z][A-Za-z0-9_]*\s*\}\}/;
const SECRET_ALONE = /^\{\{\s*secret\.[A-Za-z][A-Za-z0-9_]*\s*\}\}$/;
const CREDENTIAL_HEADER =
  /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey|x-auth-token)$|token|secret|api[-_]?key/i;
const lines = (v: string) =>
  v
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

const KEEP: Choice[] = [
  { value: 'on-failure', label: 'Only when a run fails' },
  { value: 'always', label: 'On every run' },
  { value: 'off', label: 'Never' },
];

export const BROWSERS: Choice[] = [
  { value: 'chromium', label: 'Chromium (Chrome, Edge)' },
  { value: 'firefox', label: 'Firefox' },
  { value: 'webkit', label: 'WebKit (Safari)' },
];

export const BROWSER_SETTINGS: Setting[] = [
  {
    key: 'pw_browser',
    label: 'Browser',
    help: 'The browser engine the test runs in: Chromium for Chrome and Edge, Firefox, or WebKit for Safari. A site that breaks in one engine only is caught by a check per engine. Host addresses and network speed are Chromium features; recording and the live browser use Chromium.',
    kind: 'choice',
    options: BROWSERS,
    builtIn: 'chromium',
  },
  {
    key: 'pw_video',
    label: 'Video',
    help: 'A recording of the browser during the run.',
    kind: 'choice',
    options: KEEP,
    builtIn: 'on-failure',
  },
  {
    key: 'pw_trace',
    label: 'Trace',
    help: 'Every step, request and screenshot of the run, for the Playwright trace viewer.',
    kind: 'choice',
    options: KEEP,
    builtIn: 'on-failure',
  },
  {
    key: 'pw_screenshots',
    label: 'Screenshots the test takes',
    help: 'The screenshot of a failure is always kept. By default the others are kept as the test asks: a step with “Screenshot after this step”, a Screenshot step, or shot() in code. Choose “Only when a run fails” to save space; it overrides what the test asks.',
    kind: 'choice',
    options: [
      { value: 'all', label: 'As the test says' },
      { value: 'failure', label: 'Only when a run fails' },
    ],
    builtIn: 'all',
  },
  {
    key: 'pw_filmstrip',
    label: 'Filmstrip',
    help: 'A small picture of the page after every step, on the run timeline. Taken only if you choose it here: it is not a screenshot the test asked for, and taking it is never part of a measurement (about 40 KB a picture). The live view of a Run now shows the page either way.',
    kind: 'choice',
    options: [
      { value: 'off', label: 'Off' },
      { value: 'manual', label: 'Runs started with Run now' },
      { value: 'always', label: 'Every run' },
    ],
    builtIn: 'off',
  },
  {
    key: 'pw_timeout_test',
    label: 'Time limit for the whole test',
    help: 'Playwright ends the test cleanly after this long, keeping its step times and screenshots. A test can set its own with test.setTimeout().',
    kind: 'seconds',
    builtIn: 150,
    min: 5,
    max: 1800,
  },
  {
    key: 'pw_timeout_action',
    label: 'Time limit for one action',
    help: 'A click, a fill, a selection.',
    kind: 'seconds',
    builtIn: 30,
    min: 1,
    max: 600,
  },
  {
    key: 'pw_timeout_navigation',
    label: 'Time limit for one page load',
    help: 'goto, reload and waiting for a navigation.',
    kind: 'seconds',
    builtIn: 45,
    min: 1,
    max: 600,
  },
  {
    key: 'pw_timeout_expect',
    label: 'Time limit for one check of a result',
    help: 'How long an expect() keeps trying.',
    kind: 'seconds',
    builtIn: 10,
    min: 1,
    max: 600,
  },
  {
    key: 'pw_locale',
    label: 'Language',
    help: 'The browser’s language, for sites that answer differently by language.',
    kind: 'text',
    builtIn: '',
    placeholder: 'en-US',
  },
  {
    key: 'pw_timezone',
    label: 'Time zone',
    help: 'The browser’s time zone.',
    kind: 'text',
    builtIn: '',
    placeholder: 'Europe/Paris',
  },
  {
    key: 'pw_network',
    label: 'Network speed',
    help: 'Slows the browser to a mobile connection, as the Chrome developer tools do: fast 4G is 9 Mbit/s down, 1.5 up and 60 ms round trip; slow 4G is 1.6 down, 0.75 up and 150 ms; slow 3G is 0.4 each way and 400 ms. Applies to browser tests made of steps, in Chromium; empty is the agent’s own connection.',
    kind: 'choice',
    options: [
      { value: 'fast-4g', label: 'Fast 4G' },
      { value: 'slow-4g', label: 'Slow 4G' },
      { value: 'slow-3g', label: 'Slow 3G' },
    ],
    builtIn: '',
  },
  {
    key: 'pw_color_scheme',
    label: 'Colour scheme',
    help: 'Whether the browser asks for light or dark pages.',
    kind: 'choice',
    options: [
      { value: 'light', label: 'Light' },
      { value: 'dark', label: 'Dark' },
      { value: 'no-preference', label: 'No preference' },
    ],
    builtIn: '',
  },
  {
    key: 'pw_geolocation',
    label: 'Location',
    help: 'Where the browser says it is, as latitude, longitude: a page that asks for the location (a store finder, a delivery area) gets this, without a prompt.',
    kind: 'text',
    builtIn: '',
    placeholder: '48.8566, 2.3522',
    problem: (v) => {
      const m = /^(-?\d+(\.\d+)?)\s*,\s*(-?\d+(\.\d+)?)$/.exec(v);
      return m && Math.abs(Number(m[1])) <= 90 && Math.abs(Number(m[3])) <= 180
        ? null
        : 'Location is latitude, longitude in degrees, such as 48.8566, 2.3522.';
    },
  },
  {
    key: 'pw_user_agent',
    label: 'User agent',
    help: 'What the browser calls itself, for a site that answers differently (or lets a monitor through) by it. A device profile sets its own.',
    kind: 'text',
    builtIn: '',
    placeholder: 'Mozilla/5.0 … VantageProbeMonitor',
    problem: (v) =>
      v.length <= 400 && !/[\r\n]/.test(v)
        ? null
        : 'The user agent is one line of up to 400 characters.',
  },
  {
    key: 'pw_headers',
    label: 'Extra request headers',
    help: 'Sent with every request the browser makes, one per line as Name: value: a header that lets the monitor past a bot wall, or marks its traffic. A credential comes from a secret: X-Api-Key: {{secret.EDGE_KEY}}.',
    kind: 'lines',
    builtIn: '',
    placeholder: 'X-Monitor: vantageprobe',
    problem: (v) => {
      for (const l of lines(v)) {
        const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s*(.*)$/.exec(l);
        if (!m) return `"${l.slice(0, 40)}" is not a header; write Name: value.`;
        if (/^(host|content-length|transfer-encoding|connection)$/i.test(m[1]))
          return `The ${m[1]} header is set by the browser.`;
        if (CREDENTIAL_HEADER.test(m[1]) && !SECRET.test(m[2]))
          return `The ${m[1]} header carries a credential: keep it in a secret and write {{secret.NAME}}.`;
      }
      return lines(v).length <= 30 ? null : 'At most 30 extra headers.';
    },
  },
  {
    key: 'pw_http_credentials',
    label: 'HTTP sign-in',
    help: 'For a site behind a browser sign-in box (basic or digest): username:password, the password from a secret.',
    kind: 'text',
    builtIn: '',
    placeholder: 'monitor:{{secret.SITE_PASSWORD}}',
    problem: (v) =>
      /^[^:\s]+:\{\{\s*secret\.[A-Za-z][A-Za-z0-9_]*\s*\}\}$/.test(v)
        ? null
        : 'HTTP sign-in is username:{{secret.NAME}}; the password is always kept in a secret.',
  },
  {
    key: 'pw_client_cert',
    label: 'Client certificate',
    help: 'For a site that asks the browser for a certificate (mutual TLS): the certificate in PEM, from a secret. It is offered to the check’s own site (the scheme, host and port of its address).',
    kind: 'text',
    builtIn: '',
    placeholder: '{{secret.CLIENT_CERT}}',
    problem: (v) =>
      SECRET_ALONE.test(v)
        ? null
        : 'The client certificate comes from a secret: write {{secret.NAME}}.',
  },
  {
    key: 'pw_client_key',
    label: 'Client certificate key',
    help: 'The private key of the client certificate, in PEM, from a secret.',
    kind: 'text',
    builtIn: '',
    placeholder: '{{secret.CLIENT_KEY}}',
    problem: (v) =>
      SECRET_ALONE.test(v) ? null : 'The private key comes from a secret: write {{secret.NAME}}.',
  },
  {
    key: 'pw_proxy',
    label: 'Proxy',
    help: 'How browser tests and recordings reach sites. Empty: the agent’s own proxy settings (HTTPS_PROXY). direct: no proxy. @name: a proxy saved in Library › Connections. Or a URL such as http://proxy.corp:3128; a password in it must be a secret: http://user:{{secret.PROXY_PASSWORD}}@proxy.corp:3128. A check’s own proxy (under Connection) beats this.',
    kind: 'text',
    builtIn: '',
    placeholder: 'http://proxy.corp:3128',
    problem: proxyProblem,
  },
  {
    key: 'pw_proxy_pac',
    label: 'Proxy auto-configuration (PAC) file',
    help: 'The address of a PAC file (proxy.pac or wpad.dat) that decides, for each address, which proxy to use: the same file your company’s browsers use. Used in Chromium and Firefox, for browser tests and recordings, unless a proxy is set above or on the check.',
    kind: 'text',
    builtIn: '',
    placeholder: 'http://wpad.corp/wpad.dat',
    problem: (v) => {
      try {
        const u = new URL(v.replace(/\{\{\s*var\.[A-Za-z0-9_]+\s*\}\}/g, 'x'));
        if (!['http:', 'https:', 'file:'].includes(u.protocol)) throw new Error();
        return v.length > 500 ? 'A PAC file address is at most 500 characters.' : null;
      } catch {
        return `"${v.slice(0, 60)}" is not the address of a PAC file: use http://, https:// or file:// (a file on the agent).`;
      }
    },
  },
  {
    key: 'pw_proxy_auth',
    label: 'Proxy sign-in',
    help: 'For a proxy that asks for a user name and password and is not given with one in its address: the proxy the PAC file picks, or the agent’s own (HTTPS_PROXY). username:password, the password from a secret. With a PAC file it works in Chromium.',
    kind: 'text',
    builtIn: '',
    placeholder: 'monitor:{{secret.PROXY_PASSWORD}}',
    problem: (v) =>
      /^[^:\s]+:\{\{\s*secret\.[A-Za-z][A-Za-z0-9_]*\s*\}\}$/.test(v)
        ? null
        : 'Proxy sign-in is username:{{secret.NAME}}; the password is always kept in a secret.',
  },
  {
    key: 'pw_proxy_bypass',
    label: 'Sites that skip the proxy',
    help: 'Hosts reached directly, not through the proxy, one per line: *.corp.example for every name under it, or an address. Added to the agent’s own NO_PROXY.',
    kind: 'lines',
    builtIn: '',
    placeholder: '*.corp.example\n10.0.0.0/8',
    problem: (v) => {
      const bad = lines(v).find((h) => !/^[A-Za-z0-9*.:/<>[\]-]+$/.test(h));
      return bad
        ? `"${bad.slice(0, 60)}" is not a host, address or range.`
        : lines(v).length <= 100
          ? null
          : 'At most 100 sites that skip the proxy.';
    },
  },
  {
    key: 'pw_block',
    label: 'Hosts to block',
    help: 'Requests to these hosts never leave the browser, one per line (*.example.com for every name under it): third-party scripts, ads and analytics, so the page is measured without them and their outages do not page you. Not applied behind a proxy, which looks names up itself.',
    kind: 'lines',
    builtIn: '',
    placeholder: '*.doubleclick.net\nwww.googletagmanager.com',
    problem: (v) => {
      const bad = lines(v).find((h) => !HOST.test(h));
      return bad
        ? `"${bad.slice(0, 60)}" is not a host name (use *.example.com for every name under it).`
        : lines(v).length <= 100
          ? null
          : 'At most 100 hosts to block.';
    },
  },
  {
    key: 'pw_hosts',
    label: 'Host addresses',
    help: 'A host and the address to use for it instead of DNS, one per line: test one server behind a load balancer, or a new site before the DNS change. Not applied behind a proxy.',
    kind: 'lines',
    builtIn: '',
    placeholder: 'shop.example.com 203.0.113.10',
    problem: (v) => {
      for (const l of lines(v)) {
        const f = l.split(/\s+/);
        if (f.length !== 2 || !HOST.test(f[0]) || !IP.test(f[1]))
          return `"${l.slice(0, 60)}" is a host and an IP address, such as shop.example.com 203.0.113.10.`;
      }
      return lines(v).length <= 50 ? null : 'At most 50 host addresses.';
    },
  },
];

export type BrowserSettings = Record<string, string | number>;

const KEYS = new Set(BROWSER_SETTINGS.map((s) => s.key));
const LOCALE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/;
const ZONE = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/;

/** The settings in a form or a request, cleaned: known keys only, a value that is one of the choices or inside its limits; the rest is left out (so it means "not set"). */
export function cleanSettings(input: Record<string, unknown>): BrowserSettings {
  const out: BrowserSettings = {};
  for (const s of BROWSER_SETTINGS) {
    const raw = input[s.key];
    if (raw === undefined || raw === null || String(raw).trim() === '' || raw === 'default')
      continue;
    const v = String(raw).trim();
    if (s.kind === 'choice') {
      if (s.options?.some((o) => o.value === v)) out[s.key] = v;
    } else if (s.kind === 'seconds') {
      const n = Math.round(Number(v));
      if (Number.isFinite(n) && n >= (s.min ?? 1) && n <= (s.max ?? 3600)) out[s.key] = n;
    } else if (s.problem) {
      const val = s.kind === 'lines' ? lines(String(raw)).join('\n') : v;
      if (!s.problem(val)) out[s.key] = val;
    } else if (s.key === 'pw_locale' ? LOCALE.test(v) : ZONE.test(v)) out[s.key] = v.slice(0, 64);
  }
  return out;
}

/** What is wrong with a proxy setting: empty, direct, @name of a saved proxy, or a proxy URL whose password, if any, is a secret. */
export function proxyProblem(v: string): string | null {
  if (v === 'direct' || /^@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) return null;
  let u: URL;
  try {
    u = new URL(v.replace(/\{\{\s*(secret|var)\.[A-Za-z0-9_]+\s*\}\}/g, 'x'));
  } catch {
    return `"${v.slice(0, 60)}" is not a proxy: use direct, @name of a saved proxy, or a URL such as http://proxy.corp:3128.`;
  }
  if (!['http:', 'https:', 'socks5:'].includes(u.protocol) || !u.hostname)
    return 'A proxy URL starts with http://, https:// or socks5://.';
  const at = v.indexOf('@');
  const pass = at > 0 ? v.slice(v.indexOf('//') + 2, at).split(':')[1] : undefined;
  if (pass && !SECRET_ALONE.test(pass))
    return 'Keep the proxy password in a secret and name it: http://user:{{secret.PROXY_PASSWORD}}@proxy.corp:3128.';
  return null;
}

/** The first setting in a form that cannot be used, said so the person can fix it (cleanSettings leaves such a value out without a word). */
export function settingsProblem(input: Record<string, unknown>): string | null {
  for (const s of BROWSER_SETTINGS) {
    const raw = input[s.key];
    if (!s.problem || raw === undefined || raw === null || String(raw).trim() === '') continue;
    const val = s.kind === 'lines' ? lines(String(raw)).join('\n') : String(raw).trim();
    const p = s.problem(val);
    if (p) return p;
  }
  if (!String(input.pw_client_cert ?? '').trim() !== !String(input.pw_client_key ?? '').trim())
    return 'A client certificate needs both the certificate and its private key.';
  if (String(input.pw_proxy ?? '').trim() && String(input.pw_proxy_pac ?? '').trim())
    return 'Use a proxy or a PAC file, not both: the PAC file chooses a proxy itself.';
  if (
    String(input.pw_proxy_auth ?? '').trim() &&
    /^[a-z]+:\/\/[^/@]+@/i.test(String(input.pw_proxy ?? '').trim())
  )
    return 'The proxy address already has a user name and password: give them once, there or under Proxy sign-in.';
  const engine = String(input.pw_browser ?? '');
  if (
    engine === 'firefox' &&
    String(input.pw_proxy_pac ?? '').trim() &&
    String(input.pw_proxy_auth ?? '').trim()
  )
    return 'Proxy sign-in with a PAC file works in Chromium only. Use Chromium for this check, or give the proxy itself with its sign-in.';
  if (engine === 'webkit' && String(input.pw_proxy_pac ?? '').trim())
    return 'A PAC file works in Chromium and Firefox; WebKit cannot use one. Choose another browser, or give the proxy itself.';
  if (engine === 'firefox' || engine === 'webkit') {
    const name = engine === 'firefox' ? 'Firefox' : 'WebKit';
    if (String(input.pw_hosts ?? '').trim())
      return `Host addresses are a Chromium feature: ${name} looks every name up itself. Use Chromium for this check, or leave the host addresses empty.`;
    if (['fast-4g', 'slow-4g', 'slow-3g'].includes(String(input.pw_network ?? '')))
      return `Network speed is a Chromium feature, and ${name} cannot be slowed this way. Use Chromium for this check, or the agent's own connection.`;
  }
  return null;
}

export const settingsOf = (config: Record<string, unknown> | null | undefined): BrowserSettings =>
  cleanSettings(config ?? {});

/** What applies to a check and where each value comes from: its own choice, the team's default, or the built-in one. */
export function effectiveSettings(
  config: Record<string, unknown> | null | undefined,
  team: BrowserSettings | null | undefined,
): Record<string, { value: string | number; source: 'check' | 'team' | 'built-in' }> {
  const own = settingsOf(config);
  const out: Record<string, { value: string | number; source: 'check' | 'team' | 'built-in' }> = {};
  for (const s of BROWSER_SETTINGS) {
    if (own[s.key] !== undefined) out[s.key] = { value: own[s.key], source: 'check' };
    else if (team?.[s.key] !== undefined) out[s.key] = { value: team[s.key], source: 'team' };
    else out[s.key] = { value: s.builtIn, source: 'built-in' };
  }
  return out;
}

/** When a picture is taken after every step: off (the default), on runs started with Run now, or on every run. */
export function filmstripMode(
  config: Record<string, unknown> | null | undefined,
  team: BrowserSettings | null | undefined,
): 'off' | 'manual' | 'always' {
  return String(jobConfig('browser', config, team).pw_filmstrip ?? 'off') as
    | 'off'
    | 'manual'
    | 'always';
}

export async function teamBrowserSettings(
  db: Pick<Db, 'query'>,
  org: string,
): Promise<BrowserSettings> {
  const { rows } = await db.query<{ settings: Record<string, unknown> }>(
    'SELECT settings FROM browser_defaults WHERE org_id = $1',
    [org],
  );
  return cleanSettings(rows[0]?.settings ?? {});
}

export async function saveTeamBrowserSettings(
  db: Db,
  org: string,
  form: Input,
  by: string,
): Promise<BrowserSettings> {
  const settings = cleanSettings(form);
  await db.query(
    `INSERT INTO browser_defaults (org_id, settings, updated_by) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET settings = EXCLUDED.settings, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [org, JSON.stringify(settings), by],
  );
  return settings;
}

// ---- what a job carries ----

/** Check types that have a route to a host worth tracing. */
export const PATH_TYPES = [
  'http',
  'api',
  'browser',
  'tcp',
  'ssl',
  'websocket',
  'ping',
  'dns',
  'ssh',
  'smtp',
  'ftp',
  'grpc',
  'sip',
  'snmp',
  'ntp',
  'udp',
  'postgres',
  'mysql',
  'redis',
  'mongodb',
];
const PROXY_TYPES = ['http', 'api', 'browser'];

/**
 * The configuration a job is leased with. A check's own words are kept; what it does not say is filled in: the network path and the measurement of
 * a proxy are on for every type that has them (the agent finds out whether a proxy is in use, so there is nothing to tick), and a browser test
 * gets the team's defaults for the settings above.
 */
export function jobConfig(
  type: string,
  config: Record<string, unknown> | null | undefined,
  team: BrowserSettings | null | undefined,
): Record<string, unknown> {
  const c: Record<string, unknown> = { ...(config ?? {}) };
  if (PATH_TYPES.includes(type) && c.network_path === undefined) c.network_path = true;
  if (PROXY_TYPES.includes(type)) {
    if (c.proxy_metrics === undefined) c.proxy_metrics = true;
    if (c.proxy_path === undefined) c.proxy_path = true;
  }
  if (type === 'browser') {
    // the older per-check Filmstrip option meant every run: it is the check's own choice, so the team's default does not replace it
    if (c.filmstrip === true && (c.pw_filmstrip === undefined || c.pw_filmstrip === ''))
      c.pw_filmstrip = 'always';
    for (const [k, v] of Object.entries(team ?? {}))
      if (KEYS.has(k) && (c[k] === undefined || c[k] === '')) c[k] = v;
    // the browser settings' proxy, when the check names none of its own under Connection: the agent reads one proxy field
    if ((c.proxy === undefined || c.proxy === '') && typeof c.pw_proxy === 'string' && c.pw_proxy)
      c.proxy = c.pw_proxy;
  } else if (type === 'http' || type === 'api') {
    // the team's proxy is the team's, for web checks of every kind: a check's own proxy wins, and "direct" is a choice like any other
    const t = team?.pw_proxy;
    if ((c.proxy === undefined || c.proxy === '') && typeof t === 'string' && t) c.proxy = t;
  }
  return c;
}
