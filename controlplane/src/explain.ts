/**
 * Every failed run in plain words: one sentence that says what went wrong, what that usually points at, how far it reaches (one place
 * or every place, since when) and what is different from the last run that passed, each linked to the evidence that shows it.
 *
 * It reads only what the run recorded: the error, where it stopped, the status and, for a browser test, Playwright's whole message
 * (which element it waited for, what it expected, what it found). It does not guess a cause the data does not show; when the error is
 * not one it knows, the sentence is the error itself, tidied.
 */
import { baselineFor, diffRequests, diffRuns, type RequestLite } from './runcompare';
import { SCOPE } from './changes';
import type { Db } from './db';
import type { HopRow, RunRow } from './dbtypes';

type Json = Record<string, unknown>;

export interface Plain {
  /** What went wrong, in one sentence a person who did not write the check can read. */
  headline: string;
  /** What that usually points at and where to look, a sentence or two. */
  meaning: string[];
  /** The step it stopped in, when the check has steps. */
  step?: string;
  /** The page a browser test was on when it stopped. */
  url?: string;
  /** The message as the tool wrote it, for whoever wants the exact words. */
  detail?: string;
}

const secs = (ms: number) =>
  ms >= 1000 ? `${Number.isInteger(ms / 1000) ? ms / 1000 : (ms / 1000).toFixed(1)} s` : `${ms} ms`;
const q = (s: string) => `“${s.length > 90 ? `${s.slice(0, 89)}…` : s}”`;
const firstLine = (s: string) => s.split('\n')[0].trim();
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const sentence = (s: string) => {
  const t = s.trim().replace(/^Error:\s*/i, '');
  if (!t) return t;
  const c = t[0].toUpperCase() + t.slice(1);
  return /[.!?…]$/.test(c) ? c : `${c}.`;
};

/**
 * An error of the agent's network library, said the way a person would: "dial tcp 10.0.0.5:5432: connect: connection refused" could not connect
 * to 10.0.0.5:5432, connection refused. The run keeps the exact words.
 */
const plainError = (s: string): string =>
  s
    // where it was going is said once: by the words in front of it, or by these
    .replace(/: dial (?:tcp|udp)[46]? \S+?: (?:connect(?:ex)?: )?/, ': ')
    .replace(
      /^dial (?:tcp|udp)[46]? (\S+?): (?:connect(?:ex)?: )?(?!lookup )/,
      'Could not connect to $1: ',
    )
    .replace(
      /(^|: )(?:dial (?:tcp|udp)[46]?: )?lookup (\S+?)(?: on (\S+))?: (.*)$/,
      (_m, before: string, name: string, server: string | undefined, why: string) => {
        const asked = server ? `${why} (asked ${server})` : why;
        return before ? `${before}${asked}` : `The name ${name} could not be looked up: ${asked}`;
      },
    )
    .replace(/^dial (?:tcp|udp)[46]?: /, 'Could not connect: ')
    .replace(/\bi\/o timeout\b|\bcontext deadline exceeded\b/g, 'no answer in time');

/** A Playwright locator, said the way a person would: getByRole('button', { name: 'Pay' }) is the “Pay” button. */
export function describeLocator(loc: string): string {
  const s = loc.trim().replace(/^(?:page|frame|locator)\./, '');
  const str = `'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)"|\\/((?:[^/\\\\]|\\\\.)*)\\/[a-z]*`;
  const arg = (m: RegExpMatchArray, i: number) => m[i] ?? m[i + 1] ?? m[i + 2] ?? '';
  let m = s.match(
    new RegExp(`^getByRole\\(\\s*(?:${str})\\s*(?:,\\s*\\{[^}]*name:\\s*(?:${str})[^}]*\\})?`),
  );
  if (m) {
    const role = arg(m, 1);
    const name = arg(m, 4);
    const kind: Record<string, string> = {
      button: 'button',
      link: 'link',
      textbox: 'field',
      checkbox: 'checkbox',
      radio: 'option',
      heading: 'heading',
      tab: 'tab',
      menuitem: 'menu item',
      combobox: 'list',
      option: 'option',
      img: 'image',
      dialog: 'dialog',
      row: 'row',
      cell: 'cell',
    };
    const k = kind[role] ?? role;
    return name ? `the ${q(name)} ${k}` : `a ${k}`;
  }
  const one = (fn: string) => {
    const r = s.match(new RegExp(`^${fn}\\(\\s*(?:${str})`));
    return r ? arg(r, 1) : null;
  };
  const kinds: [string, (v: string) => string][] = [
    ['getByText', (v) => `the text ${q(v)}`],
    ['getByLabel', (v) => `the ${q(v)} field`],
    ['getByPlaceholder', (v) => `the field marked ${q(v)}`],
    ['getByTestId', (v) => `the element with test id ${q(v)}`],
    ['getByAltText', (v) => `the image ${q(v)}`],
    ['getByTitle', (v) => `the element titled ${q(v)}`],
    ['locator', (v) => `the element ${q(v)}`],
  ];
  for (const [fn, say] of kinds) {
    const v = one(fn);
    if (v !== null) return say(v);
  }
  m = s.match(/^internal:(?:text|label)=["']?([^"'\]]+)/);
  if (m) return `the text ${q(m[1])}`;
  return `the element ${q(s)}`;
}

/** What a step was trying to do to an element, as a verb phrase with the element in it. */
const actionWords: Record<string, string> = {
  click: 'click {x}',
  dblclick: 'double-click {x}',
  fill: 'type into {x}',
  type: 'type into {x}',
  pressSequentially: 'type into {x}',
  press: 'press a key in {x}',
  check: 'tick {x}',
  uncheck: 'untick {x}',
  selectOption: 'choose an option in {x}',
  hover: 'point at {x}',
  focus: 'focus {x}',
  setInputFiles: 'attach a file to {x}',
  waitFor: 'find {x}',
  scrollIntoViewIfNeeded: 'scroll to {x}',
  tap: 'tap {x}',
  dragTo: 'drag {x}',
  innerText: 'read {x}',
  textContent: 'read {x}',
  inputValue: 'read {x}',
  getAttribute: 'read {x}',
};

/** Browser errors as the browser engines word them (Chromium, Firefox, WebKit), with what each means. */
const NAV: [RegExp, string, string][] = [
  [
    /ERR_NAME_NOT_RESOLVED|NS_ERROR_UNKNOWN_HOST|hostname could not be found/i,
    'the address of {host} could not be found (the name did not resolve)',
    'Look at DNS for the site, or the resolver the agent uses.',
  ],
  [
    /ERR_CONNECTION_REFUSED|NS_ERROR_CONNECTION_REFUSED|Could not connect to (the )?server/i,
    '{host} refused the connection',
    'The server is reachable but nothing answers on that port, or a firewall turns the connection away.',
  ],
  [
    /ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT|NS_ERROR_NET_TIMEOUT/i,
    'the connection to {host} timed out',
    'Nothing answered: packet loss, a firewall that drops traffic, or a server that is down.',
  ],
  [
    /ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|NS_ERROR_NET_RESET|ERR_EMPTY_RESPONSE/i,
    'the connection to {host} was cut',
    'A load balancer, proxy or the server closed it part-way.',
  ],
  [
    /ERR_CERT_|SEC_ERROR_|SSL_ERROR_|certificate/i,
    'the browser did not trust the certificate of {host}',
    'The certificate may have expired, name another site or come from an issuer the browser does not trust, or a proxy is intercepting the connection.',
  ],
  [
    /ERR_SSL_PROTOCOL_ERROR|ERR_SSL_VERSION|NS_ERROR_NET_INADEQUATE_SECURITY/i,
    'the secure connection to {host} could not be set up',
    'The server and the browser could not agree on TLS: look at the server’s TLS settings or a proxy in between.',
  ],
  [
    /ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|NS_ERROR_PROXY/i,
    'the proxy could not be reached, or would not open a connection to {host}',
    'Look at the proxy the test is set to use and whether it allows this site.',
  ],
  [
    /ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE|NS_ERROR_OFFLINE/i,
    'the agent had no working network to reach {host}',
    'Look at the agent’s own network.',
  ],
  [
    /ERR_HTTP2_PROTOCOL_ERROR|ERR_QUIC_PROTOCOL_ERROR/i,
    '{host} broke off the connection in the middle of the answer (an HTTP/2 or HTTP/3 error)',
    'Often a server or proxy fault: it may answer other clients over HTTP/1.1.',
  ],
  [
    /ERR_TOO_MANY_REDIRECTS|NS_ERROR_REDIRECT_LOOP/i,
    '{host} sent the browser round in a loop of redirects',
    'Usually a sign-in or cookie setting on the site.',
  ],
  [
    /ERR_BLOCKED_BY_CLIENT/i,
    'the address was blocked by the test’s own settings',
    'The check’s list of blocked hosts includes it.',
  ],
];

const hostOf = (s: string) => {
  const m = s.match(/https?:\/\/([^/\s:]+)/);
  return m ? m[1] : 'the site';
};

/** What a Playwright error says, in plain words. */
function browserPlain(detail: string, stepName?: string): Plain {
  const lines = detail.replace(/\r/g, '').split('\n');
  const head = firstLine(detail).replace(/^Error:\s*/i, '');
  const field = (name: string) => {
    const l = lines.find((x) => new RegExp(`^\\s*${name}:`, 'i').test(x));
    return l ? l.replace(new RegExp(`^\\s*${name}:\\s*`, 'i'), '').trim() : null;
  };
  const unquote = (s: string | null) =>
    s === null
      ? null
      : s
          .replace(/^(?:string|pattern)?\s*/i, '')
          .replace(/^"(.*)"$/s, '$1')
          .replace(/^'(.*)'$/s, '$1');
  const waiting = (() => {
    for (const l of lines) {
      const m = l.match(
        /waiting for (?:locator\()?\s*((?:getBy\w+|locator|internal:)[^\n]*?)\)?\s*(?:to be \w+)?\s*$/,
      );
      if (m) return m[1].replace(/\)\s*$/, ')').trim();
      const n = l.match(/waiting for ((?:getBy\w+|locator)\(.*\))/);
      if (n) return n[1];
    }
    return null;
  })();
  const timeout = (() => {
    const m = detail.match(/Timeout:?\s*(\d+)\s*ms|(\d+)ms exceeded|Timed out (\d+)ms/i);
    return m ? Number(m[1] ?? m[2] ?? m[3]) : null;
  })();
  const loc = field('Locator') ?? waiting;
  const what = loc ? describeLocator(loc) : 'an element';
  const within = timeout ? ` within ${secs(timeout)}` : '';

  // The whole test ran out of time
  const tt = head.match(/^Test timeout of (\d+)ms exceeded/i);
  if (tt)
    return {
      headline: `The test ran past its time limit of ${secs(Number(tt[1]))}${stepName ? `, in the step ${q(stepName)}` : ''}.`,
      meaning: [
        'A page or an element took longer than the whole test allows. The screenshot taken when it stopped shows how far it got; the step times show which part was slow.',
      ],
    };

  // A navigation that failed at the network level
  for (const [re, text, mean] of NAV)
    if (re.test(detail) && /goto|navigat|net::|NS_ERROR|could not|hostname/i.test(detail))
      return {
        headline: sentence(
          `The browser could not open the page: ${text.replace('{host}', hostOf(detail))}`,
        ),
        meaning: [mean],
      };
  const nav = head.match(
    /^page\.(goto|reload|waitForURL|waitForNavigation|goBack|goForward): Timeout (\d+)ms exceeded/i,
  );
  if (nav)
    return {
      headline: `The page did not finish loading within ${secs(Number(nav[2]))}.`,
      meaning: [
        'The server was slow to answer, or something on the page (a script, a font, a third-party tag) kept it from finishing. The requests on the run show which ones were slow or never ended.',
      ],
    };

  // More than one element matched
  const strict = detail.match(/strict mode violation:\s*(.+?) resolved to (\d+) elements/i);
  if (strict)
    return {
      headline: `${strict[2]} elements on the page match ${describeLocator(strict[1])}, so the test could not tell which one to use.`,
      meaning: [
        'The page now shows the same thing more than once (a new banner, a repeated button). Make the step’s target more precise in the editor.',
      ],
    };

  // An assertion: expect(...)
  const ex = detail.match(/expect\((?:locator|page|received)\)\.(not\.)?(\w+)\(/);
  if (ex) {
    const neg = !!ex[1];
    const matcher = ex[2];
    const expected = unquote(field('Expected(?: string| pattern| value)?'));
    const received = unquote(field('Received(?: string| value)?'));
    const custom = /^Error:\s/.test(firstLine(detail)) && !/expect\(/.test(head) ? head : '';
    const lead = custom ? `${sentence(custom)} ` : '';
    const notFound =
      /element\(s\) not found|<element\(s\) not found>|not found/i.test(received ?? '') ||
      /element\(s\) not found/i.test(detail);
    let h = '';
    let mean =
      'The page is different from what the test expects. Compare the screenshot taken when it failed with one from the last good run.';
    switch (matcher) {
      case 'toBeVisible':
      case 'toBeAttached':
      case 'toBeInViewport':
        if (neg) h = `${cap(what)} should have gone away${within}, and it was still there`;
        else if (notFound || received === null) {
          h = `${cap(what)} never appeared${within}`;
          mean =
            'The page may have changed (a renamed or moved element, a new layout), shown an error instead, or loaded too slowly. The screenshot taken when it failed shows what was there.';
        } else
          h = `${cap(what)} was on the page but ${received === 'hidden' ? 'hidden' : `not visible (${received})`}`;
        break;
      case 'toBeHidden':
        h = `${cap(what)} was still showing after${within ? within.replace(' within', '') : ' waiting'}`;
        break;
      case 'toHaveText':
      case 'toContainText':
        if (notFound) h = `${cap(what)} was not on the page, so its text could not be checked`;
        else if (expected !== null && received !== null)
          h = `${cap(what)} said ${q(received)}; the test expected ${matcher === 'toContainText' ? 'it to contain ' : ''}${q(expected)}`;
        else h = `The text of ${what} was not what the test expected`;
        break;
      case 'toHaveValue':
        h =
          received !== null && expected !== null
            ? `${cap(what)} held ${q(received)}; the test expected ${q(expected)}`
            : `The value of ${what} was not what the test expected`;
        break;
      case 'toHaveURL':
        h =
          received !== null && expected !== null
            ? `The browser ended up at ${received}; the test expected ${expected}`
            : 'The browser ended up at a different address than the test expected';
        mean =
          'A redirect went somewhere else: often a sign-in page, an error page or a changed link.';
        break;
      case 'toHaveTitle':
        h =
          received !== null && expected !== null
            ? `The page title was ${q(received)}; the test expected ${q(expected)}`
            : 'The page title was not what the test expected';
        break;
      case 'toHaveCount':
        h =
          received !== null && expected !== null
            ? `The page had ${received} of ${what}; the test expected ${expected}`
            : `The number of ${what} was not what the test expected`;
        break;
      case 'toBeEnabled':
      case 'toBeEditable':
        h = `${cap(what)} was there but could not be used (it was disabled)`;
        break;
      case 'toBeChecked':
        h = `${cap(what)} was ${neg ? 'ticked' : 'not ticked'}`;
        break;
      case 'toHaveScreenshot':
        h = 'The page looked different from its saved picture';
        mean = 'The visual comparison on the run shows what changed.';
        break;
      default:
        h =
          expected !== null && received !== null
            ? `The test expected ${q(expected)} and got ${q(received)}`
            : custom
              ? ''
              : `A check in the test did not pass (${matcher})`;
    }
    return { headline: (lead + (h ? sentence(h) : '')).trim(), meaning: [mean] };
  }

  // An action on an element that never became ready
  const act = head.match(
    /^(?:locator|page|frame|elementHandle)\.(\w+): (?:Timeout (\d+)ms exceeded|Target (?:page, context or browser|closed)|.*)/i,
  );
  if (act && /Timeout \d+ms exceeded/i.test(head)) {
    const ms = Number(head.match(/Timeout (\d+)ms/i)?.[1]);
    const doing = (actionWords[act[1]] ?? `${act[1]} {x}`).replace('{x}', what);
    const stuck = /element is not visible/i.test(detail)
      ? ': it was on the page but hidden'
      : /element is not enabled|element is disabled/i.test(detail)
        ? ': it was on the page but disabled'
        : /intercepts pointer events/i.test(detail)
          ? ': something else was on top of it (a banner, a dialog or a cookie notice)'
          : /element is not stable/i.test(detail)
            ? ': it kept moving (an animation)'
            : / resolved to <|locator resolved to/i.test(detail)
              ? ''
              : ', and it never appeared';
    return {
      headline: sentence(`The test waited ${secs(ms)} to ${doing}${stuck || ', and could not'}`),
      meaning: [
        stuck.includes('on top')
          ? 'A new pop-up or notice covers the page: the test needs a step to close it.'
          : stuck.includes('never appeared')
            ? 'The page may have changed (a renamed or moved element, a new layout), shown an error instead, or loaded too slowly. The screenshot taken when it failed shows what was there.'
            : 'The page was there but not ready for the step. The screenshot taken when it failed shows its state.',
      ],
    };
  }
  if (
    /Target (page, context or browser )?(has been )?closed|frame was detached|Execution context was destroyed/i.test(
      detail,
    )
  )
    return {
      headline: 'The page closed or navigated away while the step was still working on it.',
      meaning: [
        'A redirect or a new window came sooner than the test expected; the step may need to wait for the new page.',
      ],
    };
  if (/^no metrics produced/i.test(head))
    return {
      headline: 'The browser test did not get as far as starting.',
      meaning: [
        'Playwright stopped before the test ran: the test file may not compile, or the browser could not start on the agent. The log of the run has its own words.',
      ],
    };

  // The author's own words (expect(x, 'Checkout button should be available'), throw new Error(...))
  return { headline: sentence(head), meaning: [] };
}

const STATUS_TEXT: Record<number, [string, string]> = {
  400: [
    'Bad Request',
    'The server did not accept the request as it was sent: the body, a parameter or a header.',
  ],
  401: [
    'Unauthorized',
    'The sign-in was refused or missing: look at the check’s credentials, or a token that has expired.',
  ],
  403: [
    'Forbidden',
    'The server understood who was asking and refused: permissions, an IP allow-list or a firewall rule.',
  ],
  404: [
    'Not Found',
    'The address is not there: a moved page, a renamed path or a release that removed it.',
  ],
  405: ['Method Not Allowed', 'The server does not take this kind of request at that address.'],
  408: ['Request Timeout', 'The server gave up waiting for the request.'],
  409: ['Conflict', 'The server refused because of the state of what the request touches.'],
  410: ['Gone', 'The address was removed on purpose.'],
  413: ['Payload Too Large', 'The request body is bigger than the server takes.'],
  415: ['Unsupported Media Type', 'The server does not take the body in that format.'],
  422: ['Unprocessable Content', 'The server read the request and refused what it said.'],
  429: [
    'Too Many Requests',
    'The server is limiting how often it can be asked: run the check less often, or ask for a higher limit.',
  ],
  500: ['Internal Server Error', 'The application failed while answering: its own logs say why.'],
  501: ['Not Implemented', 'The server does not do what was asked.'],
  502: [
    'Bad Gateway',
    'A gateway or load balancer could not get an answer from the application behind it: the application may be down or restarting.',
  ],
  503: [
    'Service Unavailable',
    'The service is overloaded, down for maintenance, or has no healthy servers behind its load balancer.',
  ],
  504: [
    'Gateway Timeout',
    'A gateway or load balancer waited too long for the application behind it.',
  ],
};

/** What an HTTP status answer means. */
export function statusMeaning(code: number): [string, string] {
  if (STATUS_TEXT[code]) return STATUS_TEXT[code];
  if (code >= 500)
    return ['a server error', 'The server or a gateway in front of it failed while answering.'];
  if (code >= 400) return ['a refusal', 'The server is reachable and refused this request.'];
  if (code >= 300)
    return [
      'a redirect',
      'The address moved, and the check does not follow redirects or expects another status.',
    ];
  return ['', ''];
}

const PHASE_MEANING: Record<string, string> = {
  dns: 'Look at DNS for the name, or the resolver the agent uses.',
  connect:
    'Nothing accepted the connection: the server may be down, the port closed, or a firewall in the way.',
  tunnel: 'The proxy could not reach the server, or would not let the connection through.',
  tls: 'The secure handshake failed: the certificate, the TLS settings, or a proxy intercepting the connection.',
  send: 'The connection was cut as the request went out.',
  wait: 'The server accepted the request and sent nothing back in time: the application behind it is slow or stuck.',
  download:
    'The answer started and did not finish: the connection broke or the server stopped sending.',
  reply: 'The question went out and no answer came back: the server, or the path to it.',
  login:
    'The database refused the sign-in: the user, the password, the login method or the database name.',
  query: 'The database accepted the sign-in and the query then failed.',
};

/** The words of a failure for checks that are not browser tests: their agents already write plain sentences, so mostly this adds the meaning. */
function requestPlain(error: string, data: Json): Plain {
  const phase = typeof data.failed_phase === 'string' ? data.failed_phase : '';
  const code = Number(data.status_code);
  const status = error.match(/unexpected HTTP status (\d{3})|status (\d{3})\b/i);
  const sc = status ? Number(status[1] ?? status[2]) : code >= 100 ? code : 0;
  if (status || (sc >= 300 && /status/i.test(error))) {
    const [name, mean] = statusMeaning(sc);
    return {
      headline: `The server answered ${sc}${name ? ` (${name})` : ''} instead of the answer the check expects.`,
      meaning: [mean],
    };
  }
  const contains = error.match(
    /(?:response|answer|body|message|command output|server banner)[^"]*? does not contain (?:the expected )?"([^"]*)"/i,
  );
  if (contains)
    return {
      headline: `It answered, but without ${q(contains[1])}, which the check looks for.`,
      meaning: [
        'The content changed: an error page with a success status, a new wording, or other data.',
      ],
    };
  const meaning: string[] = [];
  if (phase && PHASE_MEANING[phase]) meaning.push(PHASE_MEANING[phase]);
  else {
    const e = error.toLowerCase();
    if (
      /no such host|nxdomain|enotfound|eai_again|could not be looked up|not resolve|unknown host/.test(
        e,
      )
    )
      meaning.push(PHASE_MEANING.dns);
    else if (/refused|port is closed/.test(e))
      meaning.push(
        'The host is reachable, but nothing is listening on that port, or a firewall turns the connection away.',
      );
    else if (/x509|certificate|tls/.test(e)) meaning.push(PHASE_MEANING.tls);
    else if (/no route|unreach/.test(e))
      meaning.push(
        'There is no route to the host from this agent: a network or routing problem on the way.',
      );
    else if (/timed? ?out|deadline/.test(e))
      meaning.push(
        'Nothing answered in time: packet loss, a firewall dropping traffic, or a server that is down or overloaded.',
      );
    else if (/reset|broken pipe|eof/.test(e))
      meaning.push('The connection was cut part-way: a load balancer, proxy or server dropped it.');
    else if (/packet loss/.test(e))
      meaning.push('Packets are lost on the way: the network path shows where loss starts.');
    else if (/expir/.test(e))
      meaning.push('Renew it before the date, and check that the renewal reaches every server.');
  }
  const to = firstLine(error).match(/^time(?:d)? ?out (?:after )?(\d+) ?ms\.?$/i);
  return {
    headline: to
      ? `Nothing came back within ${secs(Number(to[1]))}.`
      : sentence(plainError(firstLine(error))),
    meaning,
  };
}

/** The plain words for one failed run. */
export function plainFailure(
  type: string,
  error: string | null | undefined,
  data: Json | null | undefined,
): Plain {
  const d = data ?? {};
  const err = String(error ?? '').trim();
  if (type === 'browser' && /^(?:[^:\n]{1,40}: )?Over budget: /.test(err) && !d.failure) {
    // The test itself passed; the check's budgets are a requirement and the pages went over them (tests/quality.ts).
    const over = err
      .replace(/^(?:[^:\n]{1,40}: )?Over budget: /, '')
      .split(/;\s*/)
      .filter(Boolean);
    return {
      headline:
        over.length === 1
          ? `The test passed, but the pages went over a budget: ${over[0]}.`
          : `The test passed, but the pages went over ${over.length} budgets.`,
      meaning: [
        ...(over.length > 1 ? [`Over: ${over.join('; ')}.`] : []),
        'Every step worked. The check treats its budgets as a requirement, so a run over them fails. The page quality section of this run shows what made up the number.',
      ],
    };
  }
  if (type === 'browser') {
    const f = (d.failure ?? {}) as Json;
    const detail = typeof f.detail === 'string' && f.detail ? f.detail : err;
    const step = typeof f.step === 'string' && f.step ? f.step : undefined;
    // a device matrix prefixes the device: "Pixel 7: locator.click: ..."
    const dev = !f.detail
      ? err.match(
          /^(?!(?:locator|page|frame|expect|elementHandle|Error|Test)\b)([^:\n.]{1,40}): ((?:locator|page|expect|Error|Test timeout)[\s\S]*)$/,
        )
      : null;
    const p = browserPlain(dev ? dev[2] : detail || 'The test failed without a message.', step);
    return {
      ...p,
      headline: dev
        ? `On ${dev[1]}: ${p.headline[0].toLowerCase()}${p.headline.slice(1)}`
        : p.headline,
      ...(step ? { step } : {}),
      ...(typeof f.url === 'string' && f.url ? { url: f.url } : {}),
      ...(detail && detail.split('\n').length > 1 ? { detail } : {}),
    };
  }
  if (type === 'api') {
    const m = err.match(/^step "((?:[^"\\]|\\.)*)": ([\s\S]*)$/);
    if (m) {
      const inner = requestPlain(m[2], d);
      return {
        ...inner,
        step: m[1],
        headline: `In the step ${q(m[1])}: ${inner.headline[0].toLowerCase()}${inner.headline.slice(1)}`,
      };
    }
  }
  if (!err) return { headline: 'The run failed without a message.', meaning: [] };
  return requestPlain(err, d);
}

export interface FailureStory extends Plain {
  /** How far it reaches right now: every place that runs it, or only some. */
  scope: string | null;
  /** Since when, and how many runs in a row. */
  streak: string | null;
  /** What is different from the last good run, the biggest differences first; with no good run to compare, the changes made in the hour before. */
  changed: string[];
  /** The last run that passed, to compare with. */
  lastGood: { uid: string; ts: Date } | null;
  /** Where to see it for yourself. */
  evidence: { label: string; href: string }[];
}

const agoText = (ms: number) => {
  const m = Math.round(ms / 60_000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 && h < 10 ? ` ${m % 60} min` : ''}`;
  return `${Math.round(h / 24)} days`;
};

/**
 * The plain words for a failed run, with what surrounds it: who else fails now, how long it has failed from this agent, and what
 * differs from the run before it that passed. Null for a run that passed.
 */
export async function failureStory(
  db: Db,
  orgId: string,
  run: RunRow,
  type: string,
  files?: { shots: string[]; traces: string[]; videos: string[] },
): Promise<FailureStory | null> {
  if (run.status === 'passed') return null;
  const data = ((run.extra as Json | null)?.data ?? {}) as Json;
  const plain = plainFailure(type, run.error, data);

  const [places, streakRow, good] = await Promise.all([
    run.check_id
      ? db.query<{ name: string; status: string }>(
          `SELECT a.name, r.status FROM run_latest r JOIN agents a ON a.id = r.agent_uuid AND NOT a.system
            WHERE r.check_id = $1 AND NOT r.maintenance AND r.ts > now() - interval '1 hour' ORDER BY a.name`,
          [run.check_id],
        )
      : Promise.resolve({ rows: [] as { name: string; status: string }[] }),
    run.check_id
      ? db.query<{ n: string; first: Date | null; last_pass: Date | null }>(
          // the run's own time is read here, not passed in: a JavaScript date drops the microseconds and would leave the run out
          `WITH me AS (SELECT ts FROM runs WHERE uid = $3),
                lp AS (SELECT max(r.ts) AS t FROM runs r, me WHERE r.check_id = $1 AND r.agent_uuid IS NOT DISTINCT FROM $2
                         AND r.status = 'passed' AND r.ts <= me.ts AND NOT r.maintenance AND r.ts > me.ts - interval '30 days'),
                f AS (SELECT r.ts FROM runs r, me, lp WHERE r.check_id = $1 AND r.agent_uuid IS NOT DISTINCT FROM $2 AND r.status <> 'passed'
                        AND NOT r.maintenance AND r.ts <= me.ts AND r.ts > coalesce(lp.t, me.ts - interval '30 days'))
           SELECT (SELECT count(*) FROM f) AS n, (SELECT min(ts) FROM f) AS first, lp.t AS last_pass FROM lp`,
          [run.check_id, run.agent_uuid, run.uid],
        )
      : Promise.resolve({ rows: [] }),
    baselineFor(db, run).catch(() => undefined),
  ]);

  // how far it reaches
  let scope: string | null = null;
  const pl = places.rows;
  if (pl.length > 1) {
    const bad = pl.filter((p) => p.status !== 'passed');
    if (bad.length === pl.length)
      scope = `It fails from every place that runs it (${pl.length} of ${pl.length}): the problem is at or near the service, not one agent's network.`;
    else if (bad.length)
      scope = `It fails from ${bad.length} of ${pl.length} places (${bad.map((p) => p.name).join(', ')}) while the others pass: look at the network between ${bad.length === 1 ? 'that place' : 'those places'} and the service.`;
    else scope = `It passes again from every place now (${pl.length} of ${pl.length}).`;
  }

  // since when
  let streak: string | null = null;
  const s = streakRow.rows[0];
  const n = Number(s?.n ?? 0);
  if (s?.last_pass) {
    const since = s.first ? new Date(s.first) : new Date(run.ts);
    streak =
      n <= 1
        ? `The first failure after it last passed ${agoText(new Date(run.ts).getTime() - new Date(s.last_pass).getTime())} before.`
        : `${n} failed runs in a row from this agent, for ${agoText(new Date(run.ts).getTime() - since.getTime())}; it last passed ${agoText(new Date(run.ts).getTime() - new Date(s.last_pass).getTime())} before this run.`;
  } else if (n > 1)
    streak = `It has not passed from this agent in the last 30 days (${n} failed runs).`;

  // what is different from the last good run
  const changed: string[] = [];
  if (good) {
    const [sa, sb, ha, hb, ev] = await Promise.all([
      db.query<{ step: string; ms: number }>('SELECT step, ms FROM run_steps WHERE run_uid = $1', [
        run.uid,
      ]),
      db.query<{ step: string; ms: number }>('SELECT step, ms FROM run_steps WHERE run_uid = $1', [
        good.uid,
      ]),
      db.query<HopRow>('SELECT hop, ip, rdns, loss_pct FROM hops WHERE run_uid = $1 ORDER BY hop', [
        run.uid,
      ]),
      db.query<HopRow>('SELECT hop, ip, rdns, loss_pct FROM hops WHERE run_uid = $1 ORDER BY hop', [
        good.uid,
      ]),
      run.check_id
        ? db.query<{ ts: Date; kind: string; title: string }>(
            `SELECT e.ts, e.kind, e.title FROM change_events e JOIN checks c ON c.id = $2
              WHERE e.org_id = $1 AND e.ts > $3 AND e.ts <= $4 AND ${SCOPE} ORDER BY e.ts DESC LIMIT 3`,
            [orgId, run.check_id, good.ts, run.ts],
          )
        : Promise.resolve({ rows: [] as { ts: Date; kind: string; title: string }[] }),
    ]);
    for (const e of ev.rows)
      changed.push(
        `${e.kind} ${q(e.title)} ${agoText(new Date(run.ts).getTime() - new Date(e.ts).getTime())} before this run`,
      );
    const diff = diffRuns(
      run,
      good,
      sa.rows.map((r) => ({ step: r.step, ms: Number(r.ms) })),
      sb.rows.map((r) => ({ step: r.step, ms: Number(r.ms) })),
      ha.rows,
      hb.rows,
    );
    const version = diff.facts.find((f) => f.label === 'Check version' && f.changed);
    if (version)
      changed.push(`the check's settings were changed (version ${version.b} → ${version.a})`);
    // which agent ran it is not a difference in the service: the last good run may come from another agent when this one has none
    for (const line of diff.summary) if (!/^(check version|agent) /.test(line)) changed.push(line);
    // the requests that fail now and did not before (browser and API runs keep every request)
    const [qa, qb] = await Promise.all([
      db.query<RequestLite>(
        'SELECT method, url, status FROM run_requests WHERE run_uid = $1 LIMIT 2000',
        [run.uid],
      ),
      db.query<RequestLite>(
        'SELECT method, url, status FROM run_requests WHERE run_uid = $1 LIMIT 2000',
        [good.uid],
      ),
    ]);
    if (qa.rows.length && qb.rows.length) changed.unshift(...diffRequests(qa.rows, qb.rows, 2)); // first: the most specific
  } else if (run.check_id) {
    const ev = await db.query<{ ts: Date; kind: string; title: string }>(
      `SELECT e.ts, e.kind, e.title FROM change_events e JOIN checks c ON c.id = $2
        WHERE e.org_id = $1 AND e.ts <= (SELECT ts FROM runs WHERE uid = $3) AND e.ts > (SELECT ts FROM runs WHERE uid = $3) - interval '60 minutes'
          AND ${SCOPE} ORDER BY e.ts DESC LIMIT 3`,
      [orgId, run.check_id, run.uid],
    );
    for (const e of ev.rows)
      changed.push(
        `${e.kind} ${q(e.title)} ${agoText(new Date(run.ts).getTime() - new Date(e.ts).getTime())} before this run`,
      );
  }

  // where to see it
  const evidence: FailureStory['evidence'] = [];
  const shot = files?.shots.find((f) => /99-failure\.png$/.test(f)) ?? null;
  if (shot)
    evidence.push({ label: 'The page when it failed', href: `/artifacts/${run.uid}/${shot}` });
  if (files?.traces[0])
    evidence.push({
      label: 'Trace (every step, request and picture)',
      href: `/artifacts/${run.uid}/${files.traces[0]}`,
    });
  if (files?.videos[0])
    evidence.push({ label: 'Video', href: `/artifacts/${run.uid}/${files.videos[0]}` });
  if (good)
    evidence.push({
      label: 'Compare with the last good run',
      href: `/runs/${encodeURIComponent(run.uid)}/compare`,
    });
  if (data.pcap || data.capture)
    evidence.push({ label: 'Packets from the failure', href: '#packets' });
  return {
    ...plain,
    scope,
    streak,
    changed: changed.slice(0, 4),
    lastGood: good ? { uid: good.uid, ts: good.ts } : null,
    evidence,
  };
}

/** The text of a failure for an alert or a message: the sentence, what it points at, and how far it reaches. */
export function storyText(s: FailureStory): string {
  return [
    s.headline,
    ...s.meaning,
    s.scope ?? '',
    s.changed.length ? `Since the last good run: ${s.changed.join('; ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}
