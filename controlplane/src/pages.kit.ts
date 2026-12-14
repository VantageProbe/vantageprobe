/* eslint-disable @typescript-eslint/no-explicit-any */
import type { User } from './auth';
import { can, hasNeed, needFor } from './permissions';
import { sectionOf } from './sections';
import { fmtLatency, html, icon, layout, raw, type Num, type Raw } from './views';
import type { CheckRow } from './dbtypes';

export const INTERVALS = [10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];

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

/** How a kind of check is written wherever a person reads it (the stored value stays lower case). */
export const TYPE_LABEL: Record<string, string> = {
  http: 'HTTP',
  api: 'API',
  tcp: 'TCP',
  dns: 'DNS',
  ping: 'Ping',
  browser: 'Browser',
  traceroute: 'Traceroute',
  ssl: 'SSL certificate',
  bgp: 'BGP',
  smtp: 'SMTP',
  ftp: 'FTP',
  sip: 'SIP',
  snmp: 'SNMP',
  perf: 'Performance',
  ssh: 'SSH',
  ntp: 'NTP',
  udp: 'UDP',
  a2a: 'Agent mesh',
  websocket: 'WebSocket',
  grpc: 'gRPC',
  heartbeat: 'Heartbeat',
  domain: 'Domain expiry',
  postgres: 'PostgreSQL',
  mysql: 'MySQL',
  redis: 'Redis',
  mongodb: 'MongoDB',
};
export const typeLabel = (t: string): string => TYPE_LABEL[t] ?? t;

/** What each kind of check does, in plain words: what it measures, and what it means when it fails. Shown under the type picker. */
export const TYPE_ABOUT: Record<string, string> = {
  http: 'Opens a web address from each agent, the way a visitor’s browser would, and fails when it does not answer, answers with the wrong status, is too slow, or the page lacks the text you expect.',
  api: 'Calls an API step by step (for example log in, then use the token) and checks each answer. Use it for a service that needs more than one request.',
  tcp: 'Opens a connection to a port and closes it again. It fails when nothing is listening there or the network in between drops it. The simplest way to know a server is reachable.',
  dns: 'Looks up a name the way a computer would and fails when it does not resolve, resolves to something unexpected, or a resolver is slow or down.',
  ping: 'Sends small packets to a host and measures how long they take and whether any are lost. It fails on loss or delay you set. It says whether the network path works, not whether the service on it does.',
  browser:
    'Runs a real browser through a test you wrote (or built step by step) and times every step, with a video and screenshots when it fails. Use it for what a person does on a site, such as signing in or buying.',
  traceroute:
    'Maps the routers between an agent and a destination and measures loss and delay at each. Use it to tell whether a problem is at the destination or somewhere along the way.',
  ssl: 'Connects over TLS and checks the certificate: that it is trusted, matches the name, and has more than the number of days you set before it expires.',
  bgp: 'Watches how the internet announces a network (BGP) and fails when the announcing network changes or too few places can see it. It catches routing mistakes and hijacks that no other check sees.',
  smtp: 'Talks to a mail server up to the point of accepting mail for a recipient, without ever sending a message. It checks the greeting, encryption, login and that the recipient is accepted or refused as you expect.',
  ftp: 'Logs in to an FTP or FTPS server and optionally lists a folder or fetches a file. It fails when it cannot sign in or the file is missing or too small.',
  sip: 'Sends a SIP OPTIONS request to a phone system and fails when it does not answer, the way a phone would find out whether the system is up.',
  snmp: 'Asks a network device for values (CPU, interface state, traffic) and fails when one crosses a limit you set or an interface that must be up is down.',
  perf: 'Measures the quality of the path between two of your own agents: loss, jitter and delay (for voice and video), or bandwidth. One agent must run the echo responder.',
  a2a: 'Each agent measures the path to the other agents that listen for such tests, in both directions. It shows which sites can reach which, and where traffic is lost on the way there or back.',
  ssh: 'Connects to an SSH server and checks its banner and host key, and can log in and run a command. It fails when the key changes, login is refused or the command’s output is not what you expect.',
  ntp: 'Asks a time server what time it is and compares it with the agent’s clock. It fails when the offset is larger than you allow, or the server is unsynchronised.',
  udp: 'Sends a message you write to a UDP port and waits for the answer. It fails when nothing answers in time, the answer is not what you expect, or it takes longer than you allow. Use it for game servers, RADIUS, syslog relays, IoT and other services that speak UDP.',
  websocket:
    'Opens a WebSocket (a connection that stays open for live data), optionally sends a message and expects a reply.',
  grpc: 'Calls the standard health service of a gRPC server and fails unless it reports that it is serving.',
  heartbeat:
    'The other way round: your job (a backup, a scheduled task) calls an address this check gives you, and the check fails when the call does not come in time. Use it for work that runs on a schedule.',
  domain:
    'Reads when a domain registration expires and warns before it does, so a lapsed renewal never takes a site down.',
  postgres: 'Connects to a PostgreSQL database, optionally runs a query and checks the answer.',
  mysql: 'Connects to a MySQL or MariaDB database, optionally runs a query and checks the answer.',
  redis: 'Connects to Redis, optionally runs a command and checks the answer.',
  mongodb: 'Connects to MongoDB and checks that it answers.',
};

export const TYPE_HELP: Record<string, string> = {
  http: 'URL, e.g. https://example.com/health',
  tcp: 'host:port, e.g. db.example.com:5432',
  dns: 'hostname, e.g. example.com',
  browser: 'Base URL of the site the Playwright spec tests, e.g. https://shop.example.com',
  traceroute: 'hostname or IP, e.g. 8.8.8.8',
  api: 'base URL; steps below (log in, then call with the token)',
  ping: 'host or IP; ICMP echo, alerts on loss or slow replies',
  ssl: 'host or host:port; alerts before the certificate expires or when it is not trusted',
  bgp: 'IP prefix, e.g. 203.0.113.0/24; alerts when it is withdrawn or announced by a different AS',
  smtp: 'mail server, host or host:port; checks the greeting, STARTTLS, login and that a recipient is accepted (or refused)',
  ftp: 'FTP/FTPS server, host or host:port; logs in and optionally lists a folder or fetches a file',
  sip: 'SIP server, host or host:port; an OPTIONS request over UDP or TCP',
  snmp: 'device, host or host:port; reads OIDs with thresholds, or interface status and utilisation (SNMPv2c)',
  ssh: 'server, host or host:port; checks the SSH banner and host key, and optionally logs in and runs a command',
  ntp: 'NTP server, host or host:port; alerts when its clock is off, unsynchronised or too far from a reference',
  udp: 'host:port, e.g. radius.example.com:1812; sends your message and checks the answer',
  websocket:
    'ws:// or wss:// address; completes the upgrade handshake and optionally exchanges a message',
  grpc: 'server, host or host:port; calls the standard gRPC health service and checks the status it reports',
  perf: 'host:port of an agent running the echo responder; voice quality (loss, jitter, MOS), latency or bandwidth',
  a2a: 'nothing to enter: each agent measures the path to the other agents that run the echo responder (loss on the way there and back, round trip, jitter)',
  heartbeat:
    'nothing to enter: your job calls the address shown after saving, and this check fails when the call does not come',
  domain: 'domain name, e.g. example.com; alerts before the registration expires',
  postgres: 'host or host:port (5432); connects, logs in and runs a query',
  mysql: 'host or host:port (3306); connects, logs in and runs a query',
  redis: 'host or host:port (6379); connects, authenticates and sends PING or a command',
  mongodb: 'host or host:port (27017); connects and asks the server for its status',
};

export const pctTxt = (v: unknown) => {
  if (v === null || v === undefined) return '–';
  const n = Number(v);
  if (n === 100 || n === 0) return `${n}%`;
  return `${(n >= 99 ? Math.floor(n * 10) / 10 : Math.round(n * 10) / 10).toFixed(1)}%`; // never round 99.97 up to a reassuring 100%
};

export const head = (title: string, sub: Raw | string, actions: Raw | string = '') =>
  html`<div class="head"><div><h1>${title}</h1>${sub ? html`<div class="sub">${sub}</div>` : ''}</div>${actions ? html`<div class="right">${actions}</div>` : ''}</div>`;

export const newCheckBtn = (u: User) =>
  can(u, 'checks.edit')
    ? html`<a class="btn pri" href="/checks/new">${icon('plus', 16)}New check</a>`
    : '';

/** "flaky 6%": runs of the last 7 days that passed only after a retry. Quiet below 1% so it only shows when it matters. */
export const flakyChip = (c: { flaky_runs?: Num; runs_7d?: Num }) => {
  const n = Number(c.flaky_runs ?? 0),
    t = Number(c.runs_7d ?? 0);
  const pc = t ? (100 * n) / t : 0;
  return pc >= 1
    ? html`<span class="chip warn" title="${n} of ${t} runs in the last 7 days passed only after a retry. The check works, but something in it, or behind it, is unreliable.">flaky ${pc >= 10 ? Math.round(pc) : pc.toFixed(1)}%</span>`
    : '';
};

/** A saved setting as text. Not escaped here: the page template escapes it once when it is written into the page. */
export const cfgv = (c: Pick<CheckRow, 'config'> | undefined, k: string, d = '') =>
  String(c?.config?.[k] ?? d);

export const nameFromHostName = (h: string) =>
  h
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 56) || 'agent';

export const quantile = (v: number[], q: number) =>
  v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(q * v.length))] : null;

/** Milliseconds with a decimal below 10, for small figures such as jitter where whole milliseconds would read as zero. */
export const fmtFine = (n: unknown) => fmtLatency(n);

/** The tab bar of a section: each page of it links to the others, and only the ones this person may open are shown. */
export const sectionTabs = (u: User, active: string) => {
  const sec = sectionOf(active);
  if (!sec) return html``;
  return html`<nav class="seg fleet-tabs" aria-label="${sec.label}">${sec.tabs
    .filter(([h]) => hasNeed(u, needFor('GET', h)))
    .map(
      ([h, l]) =>
        html`<a href="${h}" class="${h === active ? 'on' : ''}"${h === active ? ' aria-current="page"' : ''}>${l}</a>`,
    )}</nav>`;
};

/** One header for every tab of the Library, so switching tabs never moves the page: the tab's own explanation sits in its first card. */
export const libraryHead = (u: User, active: string, actions: Raw | string = '') =>
  html`${head('Library', 'What checks and tests share: the tests, plain values, credentials, and how the browser runs.', actions)}${sectionTabs(u, active)}`;

/** The parts of Settings. Most are sections of /settings itself; roles and the model connection are pages of their own, reached from the same bar. */
export const SETTINGS_TABS = [
  ['people', 'People', '/settings?tab=people'],
  ['roles', 'Roles', '/settings/roles'],
  ['tokens', 'API tokens', '/settings?tab=tokens'],
  ['storage', 'Storage', '/settings?tab=storage'],
  ['server', 'Server', '/settings/server'],
  ['certs', 'Certificates', '/settings/certificates'],
  ['model', 'Model connection', '/settings/ai'],
  ['account', 'Your account', '/settings?tab=account'],
  ['teams', 'Teams', '/settings?tab=teams'],
  ['audit', 'Audit log', '/audit'],
  ['api', 'API reference', '/api-docs'],
] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number][0];

/** Which parts of Settings a person may open: a member limited to some groups sees only their own account. */
export const settingsTabsFor = (u: User): SettingsTab[] => {
  const team = !u.groups;
  const may: Record<SettingsTab, boolean> = {
    people: team && can(u, 'members.view'),
    roles: team && can(u, 'members.view') && hasNeed(u, needFor('GET', '/settings/roles')),
    tokens: team && can(u, 'members.edit'),
    storage: team && u.perms.has('*'),
    server: team && u.perms.has('*'),
    certs: team,
    model: can(u, '*'),
    account: true,
    teams: !!u.superadmin,
    audit: hasNeed(u, needFor('GET', '/audit')),
    api: hasNeed(u, needFor('GET', '/api-docs')),
  };
  return SETTINGS_TABS.filter(([id]) => may[id]).map(([id]) => id);
};

/** The bar at the top of every Settings page, with the part on screen marked. */
export const settingsTabs = (u: User, active: SettingsTab) => {
  const mine = settingsTabsFor(u);
  if (mine.length < 2) return html``;
  return html`<nav class="seg fleet-tabs" aria-label="Settings">${SETTINGS_TABS.filter(([id]) =>
    mine.includes(id),
  ).map(([id, l, h]) =>
    id === active
      ? html`<a href="${h}" class="on" aria-current="page">${l}</a>`
      : html`<a href="${h}">${l}</a>`,
  )}</nav>`;
};

/** The one way an editor ends: a footer pinned to the bottom of the form, with its on/off switch (when it has one) at the left, then a note, Delete, Cancel and Save. */
export function formFoot(o: {
  save: string;
  cancel?: string;
  del?: { action: string; title: string; text: string; ok: string; label?: string };
  toggle?: { name: string; on: boolean; label: string; hint?: string };
  note?: Raw | string;
}) {
  return html`<div class="formfoot">
    ${o.toggle ? html`<label class="switch"><input type="checkbox" role="switch" name="${o.toggle.name}" ${o.toggle.on ? raw('checked') : ''}><span class="knob" aria-hidden="true"></span><span><b>${o.toggle.label}</b>${o.toggle.hint ? html` <span class="mut">${o.toggle.hint}</span>` : ''}</span></label>` : ''}
    ${o.note ? html`<span class="mut ffnote">${o.note}</span>` : ''}
    <span class="grow"></span>
    ${o.del ? html`<button class="dng" formaction="${o.del.action}" formnovalidate data-confirm-title="${o.del.title}" data-confirm="${o.del.text}" data-confirm-ok="${o.del.ok}">${o.del.label ?? o.del.ok}</button>` : ''}
    ${o.cancel ? html`<a class="btn" href="${o.cancel}">Cancel</a>` : ''}
    <button class="pri">${o.save}</button>
  </div>`;
}

/** What a person sees for a link that leads nowhere, or somewhere their role does not reach: the app around it, what happened, and a way on. */
export function missingPage(u: User, code: number, said: string): string {
  const gone = code === 404;
  const title = gone ? 'Not found' : 'Not allowed';
  const text =
    said.trim() && !/^not found$/i.test(said.trim())
      ? said.trim()
      : gone
        ? 'There is nothing at this address.'
        : 'Your role does not include this.';
  return layout(
    title,
    u,
    '',
    html`${head(title, gone ? 'It may have been deleted, or the link is from before it was renamed or moved.' : 'Ask a team admin if you need it.')}
    <div class="card empty" role="status"><p><b>${text}</b></p>
      <p><a class="btn pri" href="/">Go to the overview</a> <a class="btn" href="/checks">Checks</a></p></div>`,
  );
}

/** The choices every proxy field offers: no proxy, or one of the proxies saved in Library › Connections. Any URL can still be typed. */
export const proxyChoices = (names: string[] = []) =>
  html`<datalist id="proxychoices"><option value="direct">No proxy</option>${names.map((n) => html`<option value="@${n}">Saved proxy</option>`)}</datalist>`;
