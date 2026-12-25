/**
 * The small template language behind alert messages, webhook bodies, email and SMS text.
 *
 *   {{check}}                      a field (see FIELDS)
 *   {{error|truncate:80}}          with filters: raw, json, upper, lower, trim, truncate:N,
 * default:TEXT, urlencode, html
 *   {{#if error}}…{{else}}…{{/if}} a block that is only shown when the field has a value
 *   {{#if state == "firing"}}…     or when it equals (==) or differs from (!=) a quoted text
 *   {{#unless link}}…{{/unless}}   the opposite of #if
 *   {{secret.NAME}}                a team secret, filled in when the message is sent (never shown
 * in a preview)
 *
 * Values are made safe for where they go: inside a JSON body quotes and line breaks are escaped, in
 * a form body they are
 * percent-encoded, in an HTML email they are HTML-escaped. `|raw` turns that off, `|json` writes a
 * complete JSON value.
 */

export class TemplateError extends Error {}

export type Mode = 'text' | 'json' | 'form' | 'url' | 'html' | 'regex' | 'slack';
export type Fields = Record<string, string>;

export interface FieldDef {
  name: string;
  group: 'What happened' | 'Where' | 'Why' | 'When and links' | 'Message';
  desc: string;
  example: string;
}

/** Every field a template can use. The editor lists these; a field that is not here is reported as a typo. */
export const FIELDS: FieldDef[] = [
  {
    name: 'state',
    group: 'What happened',
    desc: 'firing, ok or test (lower case, for machines)',
    example: 'firing',
  },
  {
    name: 'status',
    group: 'What happened',
    desc: 'The same for people: FIRING, STILL FIRING, RESOLVED, ESCALATED or TEST',
    example: 'FIRING',
  },
  {
    name: 'reminder',
    group: 'What happened',
    desc: 'true when this repeats a problem that is still firing, otherwise false',
    example: 'false',
  },
  {
    name: 'severity',
    group: 'What happened',
    desc: 'critical, error, warning or info (set on the rule)',
    example: 'critical',
  },
  {
    name: 'rule',
    group: 'What happened',
    desc: 'Name of the alert rule',
    example: 'Checkout failing',
  },
  {
    name: 'condition',
    group: 'What happened',
    desc: 'The rule in words',
    example: 'failed 2 times in a row',
  },
  {
    name: 'threshold',
    group: 'What happened',
    desc: 'The rule’s threshold (ms, % or sensitivity; 0 for failure rules)',
    example: '3000',
  },
  { name: 'check', group: 'Where', desc: 'Check short name (slug)', example: 'checkout-flow' },
  { name: 'check_name', group: 'Where', desc: 'Check display name', example: 'Checkout flow' },
  { name: 'check_type', group: 'Where', desc: 'http, browser, tcp, dns…', example: 'browser' },
  {
    name: 'target',
    group: 'Where',
    desc: 'What the check tests (URL, host…). Credentials are removed',
    example: 'https://shop.example.com',
  },
  {
    name: 'group',
    group: 'Where',
    desc: 'The check’s group, if it has one',
    example: 'storefront',
  },
  { name: 'agent', group: 'Where', desc: 'The agent that saw it', example: 'dallas-dc-01' },
  {
    name: 'locations',
    group: 'Where',
    desc: 'Agents that see the problem: the one agent, or for a rule that needs several, all of them',
    example: 'dallas-dc-01, raleigh-dc',
  },
  {
    name: 'locations_failing',
    group: 'Where',
    desc: 'How many agents see the problem',
    example: '2',
  },
  {
    name: 'locations_total',
    group: 'Where',
    desc: 'How many agents reported this check recently',
    example: '4',
  },
  {
    name: 'others',
    group: 'Where',
    desc: 'How the check does from the other locations (empty when there are none, when resolved, and for a rule that needs several)',
    example: 'The other 3 locations are passing.',
  },
  { name: 'site', group: 'Where', desc: 'That agent’s site', example: 'Dallas DC' },
  { name: 'team', group: 'Where', desc: 'The team that owns the rule', example: 'Main' },
  {
    name: 'error',
    group: 'Why',
    desc: 'The latest run’s error text (empty when it passed)',
    example: 'Timeout 30000ms exceeded',
  },
  {
    name: 'duration',
    group: 'Why',
    desc: 'The latest run’s duration with its unit',
    example: '812 ms',
  },
  { name: 'duration_ms', group: 'Why', desc: 'The same as a plain number', example: '812' },
  {
    name: 'what',
    group: 'Why',
    desc: 'What went wrong, in plain words, and what it usually points at (empty when resolved)',
    example:
      'The test waited 30 s for the “Pay now” button to click it, and could not. It never appeared. The page may have changed, shown an error instead, or loaded too slowly.',
  },
  {
    name: 'why',
    group: 'Why',
    desc: 'A short explanation of what likely went wrong (empty when resolved)',
    example: 'The step “Pay” timed out waiting for #submit',
  },
  {
    name: 'changes',
    group: 'Why',
    desc: 'Recent deploys and changes that may be related',
    example: 'Deploy v2.4.1 (12 min ago)',
  },
  {
    name: 'time',
    group: 'When and links',
    desc: 'When this message was made (UTC, ISO 8601)',
    example: '2026-11-26T14:03:09Z',
  },
  {
    name: 'since',
    group: 'When and links',
    desc: 'When the problem started (UTC, ISO 8601)',
    example: '2026-11-26T13:58:31Z',
  },
  {
    name: 'lasted',
    group: 'When and links',
    desc: 'How long it has gone on, or went on for when resolved (empty when it has only just started)',
    example: '',
  },
  {
    name: 'link',
    group: 'When and links',
    desc: 'Link to the run in VantageProbe (needs PUBLIC_URL)',
    example: 'https://vantageprobe.example.com/runs/job-1234',
  },
  {
    name: 'alert_link',
    group: 'When and links',
    desc: 'Link to the alert’s own page, where it can be acknowledged (needs PUBLIC_URL)',
    example: 'https://vantageprobe.example.com/alerts/state/3f2c…/9a1b…/77de…',
  },
  { name: 'run_id', group: 'When and links', desc: 'The run’s id', example: 'job-1234' },
  {
    name: 'dedup',
    group: 'When and links',
    desc: 'A stable id per rule, check and agent; use it to match a resolve to its alert',
    example: '3f2c…:9a1b…:77de…',
  },
  {
    name: 'message',
    group: 'Message',
    desc: 'The finished message: the rule’s own message template, or the standard one',
    example:
      '[FIRING] Checkout failing: Checkout flow from dallas-dc-01: failed 2 times in a row. The test waited 30 s for the “Pay now” button to click it, and could not. The other 3 locations are passing.',
  },
];
const NAMES = new Set(FIELDS.map((f) => f.name));
const SMS_ONLY = ['to'];
export const fieldNames = (extra: string[] = []) => new Set([...NAMES, ...extra]);

/** Example values for the preview and the test alert. */
export const SAMPLE: Record<'firing' | 'ok' | 'test', Fields> = (() => {
  const base: Fields = Object.fromEntries(FIELDS.map((f) => [f.name, f.example]));
  const firing: Fields = { ...base };
  return {
    firing,
    ok: {
      ...base,
      state: 'ok',
      status: 'RESOLVED',
      error: '',
      what: '',
      others: '',
      why: '',
      changes: '',
      duration: '640 ms',
      duration_ms: '640',
      lasted: '12 min',
      message: '[RESOLVED] Checkout failing: Checkout flow from dallas-dc-01. It lasted 12 min.',
    },
    test: {
      ...base,
      state: 'test',
      status: 'TEST',
      rule: 'Test alert',
      condition: '',
      threshold: '0',
      check: '',
      check_name: '',
      check_type: '',
      target: '',
      group: '',
      agent: '',
      locations: '',
      locations_failing: '',
      locations_total: '',
      others: '',
      site: '',
      error: '',
      duration: '',
      duration_ms: '',
      what: '',
      why: '',
      changes: '',
      since: '',
      link: '',
      alert_link: '',
      run_id: '',
      dedup: '',
      message: '[TEST] This is a test alert from Main.',
    },
  };
})();

type Node =
  | { t: 'text'; v: string }
  | { t: 'var'; name: string; filters: Array<[string, string]> }
  | {
      t: 'if';
      neg: boolean;
      name: string;
      op: '' | '==' | '!=';
      lit: string;
      yes: Node[];
      no: Node[];
    };

// One pass over the body, trimmed afterwards: `\s*([^{}]*?)\s*` let three parts fight over the same spaces, and `{{` followed
// by a long run of spaces with no `}}` took cubic time.
const TAG = /\{\{([^{}]*)\}\}/g;
/** Deeper than anyone writes by hand; it keeps rendering (which recurses) far from the stack limit. */
const MAX_DEPTH = 50;
const FILTERS = new Set([
  'raw',
  'json',
  'upper',
  'lower',
  'trim',
  'truncate',
  'default',
  'urlencode',
  'html',
]);
const NAME = /^[a-z][a-z0-9_]*$/;

/** A line that holds only a block tag ({{#if x}}, {{else}}, {{/if}}) disappears with its line break, so templates can be laid out readably. */
const STANDALONE =
  /^[ \t]*(\{\{\s*(?:#(?:if|unless)\b[^{}]*|(?:else|\/if|\/unless)[ \t]*)\}\})[ \t]*\r?\n/gm;

function parse(source: string): Node[] {
  const src = source.replace(STANDALONE, '$1');
  const root: Node[] = [];
  const stack: Array<{ node: Extract<Node, { t: 'if' }>; list: Node[] }> = [];
  let cur = root;
  let last = 0;
  const push = (n: Node) => cur.push(n);
  for (const m of src.matchAll(TAG)) {
    if (m.index! > last) push({ t: 'text', v: src.slice(last, m.index) });
    last = m.index! + m[0].length;
    const body = m[1].trim();
    if (/^secret\./i.test(body)) {
      push({ t: 'text', v: m[0] });
      continue;
    } // left for the sender to fill in
    const block = /^#(if|unless)\s+([a-z][a-z0-9_]*)(?:\s*(==|!=)\s*"([^"]*)")?$/.exec(body);
    if (block) {
      const node: Extract<Node, { t: 'if' }> = {
        t: 'if',
        neg: block[1] === 'unless',
        name: block[2],
        op: (block[3] as '==' | '!=') ?? '',
        lit: block[4] ?? '',
        yes: [],
        no: [],
      };
      push(node);
      if (stack.length >= MAX_DEPTH)
        throw new TemplateError(`Blocks are nested more than ${MAX_DEPTH} deep.`);
      stack.push({ node, list: cur });
      cur = node.yes;
      continue;
    }
    if (body === 'else') {
      const top = stack[stack.length - 1];
      if (!top || cur === top.node.no)
        throw new TemplateError('{{else}} without a matching {{#if}}');
      cur = top.node.no;
      continue;
    }
    if (body === '/if' || body === '/unless') {
      const top = stack.pop();
      if (!top) throw new TemplateError(`${m[0]} without a matching {{#${body.slice(1)} …}}`);
      if ((body === '/unless') !== top.node.neg)
        throw new TemplateError(`${m[0]} closes {{#${top.node.neg ? 'unless' : 'if'}}}`);
      cur = top.list;
      continue;
    }
    if (body.startsWith('#'))
      throw new TemplateError(
        `Could not read ${m[0]}. Use {{#if field}}, {{#if field == "text"}} or {{#unless field}}.`,
      );
    const [name, ...fs] = body.split('|').map((s) => s.trim());
    if (!NAME.test(name))
      throw new TemplateError(
        `Could not read ${m[0]}: a field name is lower case letters, digits and underscores.`,
      );
    const filters = fs.map((f): [string, string] => {
      const i = f.indexOf(':');
      return i < 0 ? [f, ''] : [f.slice(0, i).trim(), f.slice(i + 1)];
    });
    for (const [f, a] of filters) {
      if (!FILTERS.has(f))
        throw new TemplateError(
          `Unknown filter “${f}” in ${m[0]}. Filters: ${[...FILTERS].join(', ')}.`,
        );
      if (f === 'truncate' && !/^\d{1,4}$/.test(a.trim()))
        throw new TemplateError(`truncate needs a number, as in {{${name}|truncate:80}}.`);
    }
    push({ t: 'var', name, filters });
  }
  if (last < src.length) push({ t: 'text', v: src.slice(last) });
  if (stack.length)
    throw new TemplateError(
      `{{#${stack[stack.length - 1].node.neg ? 'unless' : 'if'} ${stack[stack.length - 1].node.name}}} is never closed with {{/${stack[stack.length - 1].node.neg ? 'unless' : 'if'}}}`,
    );
  return root;
}

const esc: Record<Mode, (s: string) => string> = {
  text: (s) => s,
  json: (s) => JSON.stringify(s).slice(1, -1),
  form: (s) => encodeURIComponent(s),
  url: (s) => encodeURIComponent(s),
  html: (s) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  // Slack reads & < > as markup (<!channel>, <https://x|label>); these three are all it asks to be escaped
  slack: (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  // inside a pattern a value is matched as it is written: it cannot add a quantifier or a group
  regex: (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'),
};
const truthy = (v: string | undefined) => !!v && v !== 'false' && v !== '0';
/** A field's value, only when the fields themselves hold it: `constructor` or `toString` are on every object but are not fields. */
const own = (fields: Fields, name: string): string | undefined =>
  Object.hasOwn(fields, name) ? fields[name] : undefined;
/** Text from outside can hold half of a surrogate pair; it would be invalid in a JSON body, an email or a text message. */
const wellFormed = (v: unknown): string =>
  (String(v ?? '') as unknown as { toWellFormed(): string }).toWellFormed();

/** Names used in a template that are not fields (typos), in order of first use. Secrets are not fields. */
export function unknownFields(src: string, extra: string[] = []): string[] {
  const known = fieldNames(extra);
  const out = new Set<string>();
  const walk = (ns: Node[]) => {
    for (const n of ns) {
      if (n.t === 'var' && !known.has(n.name)) out.add(n.name);
      if (n.t === 'if') {
        if (!known.has(n.name)) out.add(n.name);
        walk(n.yes);
        walk(n.no);
      }
    }
  };
  walk(parse(src));
  return [...out];
}

export interface RenderOpts {
  mode?: Mode;
  secrets?: Map<string, string>;
}

/** Renders a template. Throws TemplateError for a template that cannot be read. Unknown fields are left as written. */
export function render(src: string, fields: Fields, opts: RenderOpts = {}): string {
  const mode = opts.mode ?? 'text';
  const run = (ns: Node[]): string =>
    ns
      .map((n) => {
        if (n.t === 'text')
          return opts.secrets
            ? n.v.replace(/\{\{\s*secret\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}/gi, (m, k: string) =>
                opts.secrets!.has(k.toUpperCase())
                  ? esc[mode](wellFormed(opts.secrets!.get(k.toUpperCase())))
                  : m,
              )
            : n.v;
        if (n.t === 'if') {
          const v = own(fields, n.name);
          const ok = n.op === '==' ? v === n.lit : n.op === '!=' ? v !== n.lit : truthy(v);
          return run(ok !== n.neg ? n.yes : n.no);
        }
        if (!Object.hasOwn(fields, n.name))
          return `{{${n.name}${n.filters.map(([f, a]) => `|${f}${a ? `:${a}` : ''}`).join('')}}}`;
        let v = wellFormed(fields[n.name]);
        let safe = true;
        let asJson = false;
        for (const [f, a] of n.filters) {
          if (f === 'raw') safe = false;
          else if (f === 'json') asJson = true;
          else if (f === 'upper') v = v.toUpperCase();
          else if (f === 'lower') v = v.toLowerCase();
          else if (f === 'trim') v = v.trim();
          else if (f === 'truncate') {
            const k = Number(a);
            const cps = [...v]; // by character, so an emoji is never cut in half
            if (cps.length > k) v = cps.slice(0, Math.max(0, k - 1)).join('') + '…';
          } else if (f === 'default') {
            if (!v) v = a.trim();
          } else if (f === 'urlencode') {
            v = encodeURIComponent(v);
            safe = false;
          } else if (f === 'html') {
            v = esc.html(v);
            safe = false;
          }
        }
        if (asJson) return JSON.stringify(v);
        return safe ? esc[mode](v) : v;
      })
      .join('');
  return run(parse(src));
}

/** Checks that a template can be read and only uses known fields; returns what is wrong, or null. */
export function lint(src: string, extra: string[] = []): string | null {
  try {
    const bad = unknownFields(src, extra);
    if (bad.length)
      return `Unknown field ${bad.map((b) => `{{${b}}}`).join(', ')}. Pick one from the list of fields.`;
    render(src, SAMPLE.firing);
    return null;
  } catch (e) {
    return e instanceof TemplateError ? e.message : String(e);
  }
}

export const SMS_FIELDS = SMS_ONLY;

/** Characters a text message really costs: GSM-7 is 160 per message (153 when joined), anything else switches to UCS-2: 70 (67). */
export function smsLength(text: string): { chars: number; segments: number; unicode: boolean } {
  const gsm =
    /^[A-Za-z0-9 @£$¥èéùìòÇ\r\nØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà^{}\\[~\]|€]*$/.test(
      text,
    );
  const chars = [...text].length;
  const single = gsm ? 160 : 70,
    joined = gsm ? 153 : 67;
  return {
    chars,
    unicode: !gsm,
    segments: chars === 0 ? 0 : chars <= single ? 1 : Math.ceil(chars / joined),
  };
}
