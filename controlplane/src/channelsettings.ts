import { createHmac } from 'node:crypto';
import {
  FIELDS,
  SAMPLE,
  TemplateError,
  lint,
  render,
  smsLength,
  type Fields,
  type Mode,
} from './templating';

/**
 * What a channel sends, as the person who set it up wrote it. A channel with no settings (the ones
 * made before templates existed)
 * keeps sending exactly what it always did; the editor shows its defaults and saving writes them
 * down.
 */
export interface Header {
  name: string;
  value: string;
}
export interface Auth {
  type: 'none' | 'basic' | 'bearer';
  user?: string;
  secret?: string;
}
export interface Settings {
  preset?: string;
  // webhook and SMS gateway
  method?: 'POST' | 'PUT' | 'PATCH';
  content_type?: string;
  headers?: Header[];
  body?: string;
  auth?: Auth;
  // Slack, Teams, PagerDuty, Opsgenie: the text they show
  text?: string;
  // email
  subject?: string;
  html?: boolean;
  // SMS: who gets it, and what it says
  to?: string;
  message?: string;
}

export const JSON_BODY = `{
  "state": "{{state}}",
  "rule": "{{rule}}",
  "check": "{{check}}",
  "agent": "{{agent}}",
  "severity": "{{severity}}",
  "message": "{{message}}",
  "error": "{{error}}",
  "link": "{{link}}",
  "reminder": {{reminder}},
  "time": "{{time}}"
}`;
export const EMAIL_SUBJECT = '[{{status}}] {{rule}}{{#if check}}: {{check}}{{/if}}';
export const EMAIL_BODY = `{{message}}

{{#if what}}
What happened: {{what}}
{{/if}}
{{#if error}}
Error: {{error}}
{{/if}}
{{#if why}}
Likely cause: {{why}}
{{/if}}
{{#if changes}}
Recent changes: {{changes}}
{{/if}}
{{#if link}}
Details: {{link}}
{{/if}}`;
export const SMS_MESSAGE =
  '{{status}} {{check}}{{#if agent}} from {{agent}}{{/if}}{{#if error}}: {{error|truncate:80}}{{/if}}{{#if link}} {{link}}{{/if}}';

export interface Preset {
  id: string;
  name: string;
  hint: string;
  url?: string;
  settings: Settings;
}

/** Starting points for a generic webhook. Each one is just settings, so they can be changed afterwards. */
export const WEBHOOK_PRESETS: Preset[] = [
  {
    id: 'json',
    name: 'JSON (VantageProbe default)',
    hint: 'A flat JSON object most tools can read.',
    settings: {
      method: 'POST',
      content_type: 'application/json',
      body: JSON_BODY,
      headers: [],
      auth: { type: 'none' },
    },
  },
  {
    id: 'discord',
    name: 'Discord',
    hint: 'Paste a Discord channel webhook URL.',
    url: 'https://discord.com/api/webhooks/…',
    settings: {
      method: 'POST',
      content_type: 'application/json',
      body: '{\n  "content": "{{message}}"\n}',
      headers: [],
      auth: { type: 'none' },
    },
  },
  {
    id: 'gchat',
    name: 'Google Chat',
    hint: 'Paste a Google Chat space webhook URL.',
    url: 'https://chat.googleapis.com/v1/spaces/…',
    settings: {
      method: 'POST',
      content_type: 'application/json',
      body: '{\n  "text": "{{message}}"\n}',
      headers: [],
      auth: { type: 'none' },
    },
  },
  {
    id: 'ntfy',
    name: 'ntfy (plain text)',
    hint: 'A self-hosted ntfy topic URL. Title and priority go in headers.',
    url: 'https://ntfy.example.com/vantageprobe',
    settings: {
      method: 'POST',
      content_type: 'text/plain',
      body: '{{message}}',
      headers: [
        { name: 'Title', value: '{{status}}: {{rule}}' },
        { name: 'Priority', value: '{{#if state == "firing"}}high{{else}}default{{/if}}' },
      ],
      auth: { type: 'none' },
    },
  },
  {
    id: 'form',
    name: 'Form fields',
    hint: 'application/x-www-form-urlencoded, for older systems.',
    settings: {
      method: 'POST',
      content_type: 'application/x-www-form-urlencoded',
      body: 'state={{state}}&rule={{rule}}&check={{check}}&agent={{agent}}&message={{message}}',
      headers: [],
      auth: { type: 'none' },
    },
  },
  {
    id: 'text',
    name: 'Plain text',
    hint: 'Just the message as the body.',
    settings: {
      method: 'POST',
      content_type: 'text/plain',
      body: '{{message}}',
      headers: [],
      auth: { type: 'none' },
    },
  },
];

/** Starting points for a text-message gateway. You bring the provider (or your own gateway); the secrets hold its credentials. */
export const SMS_PRESETS: Preset[] = [
  {
    id: 'twilio',
    name: 'Twilio-compatible',
    hint: 'Needs secrets TWILIO_SID and TWILIO_TOKEN. Change the From number.',
    url: 'https://api.twilio.com/2010-04-01/Accounts/{{secret.TWILIO_SID}}/Messages.json',
    settings: {
      method: 'POST',
      content_type: 'application/x-www-form-urlencoded',
      body: 'To={{to}}&From=%2B15550100&Body={{message}}',
      headers: [],
      auth: { type: 'basic', user: '{{secret.TWILIO_SID}}', secret: 'TWILIO_TOKEN' },
    },
  },
  {
    id: 'vonage',
    name: 'Vonage-compatible',
    hint: 'Needs secrets VONAGE_KEY and VONAGE_SECRET.',
    url: 'https://rest.nexmo.com/sms/json',
    settings: {
      method: 'POST',
      content_type: 'application/x-www-form-urlencoded',
      body: 'api_key={{secret.VONAGE_KEY}}&api_secret={{secret.VONAGE_SECRET}}&to={{to}}&from=VantageProbe&text={{message}}',
      headers: [],
      auth: { type: 'none' },
    },
  },
  {
    id: 'json',
    name: 'JSON gateway',
    hint: 'Your own gateway (a modem server, an SMS appliance) that takes JSON and a bearer token.',
    url: 'https://sms-gateway.example.internal/send',
    settings: {
      method: 'POST',
      content_type: 'application/json',
      body: '{\n  "to": "{{to}}",\n  "message": "{{message}}"\n}',
      headers: [],
      auth: { type: 'bearer', secret: 'SMS_GATEWAY_TOKEN' },
    },
  },
  {
    id: 'form',
    name: 'Form gateway',
    hint: 'A gateway that takes form fields.',
    url: 'https://sms-gateway.example.internal/send',
    settings: {
      method: 'POST',
      content_type: 'application/x-www-form-urlencoded',
      body: 'to={{to}}&text={{message}}',
      headers: [],
      auth: { type: 'none' },
    },
  },
];

export const KIND_TEXT: Record<string, { text: string; label: string }> = {
  slack: { text: '{{message}}', label: 'Message' },
  teams: { text: '{{message}}', label: 'Message' },
  pagerduty: { text: '{{message}}', label: 'Summary' },
  opsgenie: { text: '{{message}}', label: 'Message' },
};

export function defaultSettings(kind: string): Settings {
  if (kind === 'webhook') return { ...WEBHOOK_PRESETS[0].settings, preset: 'json' };
  if (kind === 'email') return { subject: EMAIL_SUBJECT, body: EMAIL_BODY, html: true };
  if (kind === 'sms')
    return { ...SMS_PRESETS[0].settings, preset: 'twilio', to: '', message: SMS_MESSAGE };
  return { text: KIND_TEXT[kind]?.text ?? '{{message}}' };
}

const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const METHODS = ['POST', 'PUT', 'PATCH'];
const TYPES = [
  'application/json',
  'application/x-www-form-urlencoded',
  'text/plain',
  'application/xml',
  'text/xml',
];
export const PHONE_RE = /^\+?[0-9][0-9 ()-]{4,18}$/;
export const phonesOf = (s: string): string[] =>
  s
    .split(/[,;\n]+/)
    .map((x) => x.trim())
    .filter(Boolean);
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'content-type',
  'x-vantageprobe-signature',
  'x-vantageprobe-timestamp',
]);

export const modeOf = (contentType: string | undefined): Mode =>
  /json/i.test(contentType ?? '')
    ? 'json'
    : /x-www-form-urlencoded/i.test(contentType ?? '')
      ? 'form'
      : 'text';
const ex = (kind: string) => (kind === 'sms' ? ['to'] : []);
const sampleFor = (kind: string, f: Fields): Fields =>
  kind === 'sms' ? { ...f, to: '+15551234567' } : f;

/** Reads what a form or API call sent into clean settings; throws TemplateError with a message fit to show. */
export function readSettings(kind: string, raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) =>
    typeof v === 'string' ? v.replace(/\r\n/g, '\n').slice(0, max) : undefined;
  const d = defaultSettings(kind);
  const s: Settings = {};
  if (typeof r.preset === 'string') s.preset = r.preset.slice(0, 20);
  if (kind === 'webhook' || kind === 'sms') {
    const m = String(r.method ?? d.method).toUpperCase();
    if (!METHODS.includes(m)) throw new TemplateError('The method must be POST, PUT or PATCH.');
    s.method = m as Settings['method'];
    const ct = String(r.content_type ?? d.content_type)
      .trim()
      .toLowerCase();
    if (!TYPES.includes(ct))
      throw new TemplateError(`The content type must be one of ${TYPES.join(', ')}.`);
    s.content_type = ct;
    s.body = str(r.body, 20000) ?? d.body;
    const hs = Array.isArray(r.headers) ? r.headers : [];
    if (hs.length > 20) throw new TemplateError('At most 20 headers.');
    s.headers = hs
      .map((h) => ({
        name: String((h as Header)?.name ?? '').trim(),
        value: String((h as Header)?.value ?? '').slice(0, 1000),
      }))
      .filter((h) => h.name || h.value);
    for (const h of s.headers) {
      if (!TOKEN.test(h.name)) throw new TemplateError(`“${h.name}” is not a valid header name.`);
      if (FORBIDDEN_HEADERS.has(h.name.toLowerCase()))
        throw new TemplateError(
          `The ${h.name} header is set by VantageProbe${h.name.toLowerCase() === 'content-type' ? ' (use the content type field)' : ''}.`,
        );
      if (/[\r\n]/.test(h.value)) throw new TemplateError(`Header ${h.name}: no line breaks.`);
    }
    const a = (r.auth ?? {}) as Record<string, unknown>;
    const at = String(a.type ?? 'none');
    if (!['none', 'basic', 'bearer'].includes(at))
      throw new TemplateError('Authentication must be none, basic or bearer.');
    s.auth = { type: at as Auth['type'] };
    if (at !== 'none') {
      const secret = String(a.secret ?? '')
        .trim()
        .toUpperCase();
      if (!/^[A-Z][A-Z0-9_]*$/.test(secret))
        throw new TemplateError(
          'Authentication needs the name of a team secret that holds the password or token (letters, digits, underscore).',
        );
      s.auth.secret = secret;
      if (at === 'basic') {
        s.auth.user = String(a.user ?? '').slice(0, 300);
        if (!s.auth.user)
          throw new TemplateError(
            'Basic authentication needs a username (it may be {{secret.NAME}}).',
          );
      }
    }
  }
  if (kind === 'sms') {
    s.to = String(r.to ?? '').slice(0, 600);
    s.message = str(r.message, 1000) ?? d.message;
    const nums = phonesOf(s.to);
    if (!nums.length || nums.length > 20 || !nums.every((n) => PHONE_RE.test(n)))
      throw new TemplateError(
        'Enter one to 20 phone numbers with country code, such as +15551234567, separated by commas.',
      );
  }
  if (kind === 'email') {
    s.subject = (str(r.subject, 300) ?? d.subject)!.replace(/\n/g, ' ');
    s.body = str(r.body, 20000) ?? d.body;
    s.html = r.html === undefined ? true : r.html === true || r.html === 'on' || r.html === 'true';
  }
  if (KIND_TEXT[kind]) s.text = str(r.text, 2000) ?? d.text;
  return s;
}

/** What is wrong with these settings (an unreadable template, a typo in a field name, a JSON body that is not JSON), or null. */
export function lintSettings(kind: string, s: Settings): string | null {
  const check = (label: string, tpl: string | undefined): string | null => {
    if (!tpl) return null;
    const e = lint(tpl, ex(kind));
    return e ? `${label}: ${e}` : null;
  };
  for (const [label, tpl] of [
    ['Body', s.body],
    ['Subject', s.subject],
    ['Text', s.text],
    ['Message', s.message],
    ['To', undefined],
  ] as const) {
    const e = check(label, tpl);
    if (e) return e;
  }
  for (const h of s.headers ?? []) {
    const e = check(`Header ${h.name}`, h.value);
    if (e) return e;
  }
  if (s.auth?.user) {
    const e = check('Username', s.auth.user);
    if (e) return e;
  }
  if (
    (kind === 'webhook' || kind === 'sms') &&
    s.body !== undefined &&
    /json/.test(s.content_type ?? '')
  ) {
    for (const [name, f] of Object.entries(SAMPLE)) {
      try {
        JSON.parse(
          render(s.body, sampleFor(kind, f), { mode: 'json' }).replace(
            /\{\{\s*secret\.[A-Za-z0-9_]+\s*\}\}/g,
            'x',
          ),
        );
      } catch (e) {
        return `The body is not valid JSON once filled in (${name} example): ${(e as Error).message}. Keep quotes around text fields: "message": "{{message}}".`;
      }
    }
  }
  return null;
}

/** Every secret a channel's settings refer to, so they can be checked and loaded. */
export function secretsIn(s: Settings): string[] {
  const out = new Set<string>();
  const scan = (t: string | undefined) => {
    for (const m of (t ?? '').matchAll(/\{\{\s*secret\.([A-Za-z][A-Za-z0-9_]*)\s*\}\}/gi))
      out.add(m[1].toUpperCase());
  };
  scan(s.body);
  scan(s.auth?.user);
  for (const h of s.headers ?? []) scan(h.value);
  if (s.auth?.secret) out.add(s.auth.secret);
  return [...out];
}

export interface BuiltRequest {
  to?: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The HTTP request(s) a webhook or SMS gateway channel makes for one alert. One per phone number for SMS. */
export function buildHttp(
  kind: 'webhook' | 'sms',
  url: string,
  s: Settings,
  f: Fields,
  secrets?: Map<string, string>,
): BuiltRequest[] {
  const mode = modeOf(s.content_type);
  const targets = kind === 'sms' ? phonesOf(s.to ?? '') : [undefined];
  return targets.map((to) => {
    const fields = to ? { ...f, to } : f;
    const message =
      kind === 'sms' ? render(s.message ?? SMS_MESSAGE, fields).slice(0, 1000) : undefined;
    const withMsg = message !== undefined ? { ...fields, message } : fields; // in an SMS gateway body, {{message}} is the short text
    const headers: Record<string, string> = {
      'content-type': s.content_type ?? 'application/json',
    };
    for (const h of s.headers ?? [])
      headers[h.name.toLowerCase()] = render(h.value, withMsg, { secrets }).replace(
        /[\r\n]+/g,
        ' ',
      );
    if (s.auth && s.auth.type !== 'none') {
      const pw = secrets?.get(s.auth.secret ?? '') ?? '';
      headers.authorization =
        s.auth.type === 'bearer'
          ? `Bearer ${secrets ? pw : '{{secret.' + s.auth.secret + '}}'}`
          : `Basic ${secrets ? Buffer.from(`${render(s.auth.user ?? '', withMsg, { secrets })}:${pw}`).toString('base64') : '<base64 of username:{{secret.' + s.auth.secret + '}}>'}`;
    }
    const body = render(s.body ?? '', withMsg, { mode, secrets });
    return { ...(to ? { to } : {}), method: s.method ?? 'POST', url, headers, body };
  });
}

export function buildEmail(
  s: Settings,
  f: Fields,
): { subject: string; text: string; html?: string } {
  const subject = render(s.subject ?? EMAIL_SUBJECT, f)
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 300);
  const text =
    render(s.body ?? EMAIL_BODY, f)
      .replace(/\n{3,}/g, '\n\n')
      .trimEnd() + '\n';
  return { subject, text, ...(s.html === false ? {} : { html: htmlFromText(text, f.state) }) };
}

const ACCENT: Record<string, string> = { firing: '#d13438', ok: '#2e7d32', test: '#0078d4' };
const escapeHtml = (t: string) =>
  t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** A plain, readable HTML version of the text: a coloured edge for the state, links made clickable, line breaks kept. */
export function htmlFromText(text: string, state: string): string {
  const body = escapeHtml(text)
    .replace(/(https?:\/\/[^\s<]+)/g, (u) => `<a href="${u}" style="color:#0b5cd5">${u}</a>`)
    .replace(/\n/g, '<br>');
  return `<!doctype html><html><body style="margin:0;padding:16px;background:#f4f5f7;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif"><div style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #dfe1e6;border-left:5px solid ${ACCENT[state] ?? '#6b778c'};border-radius:6px;padding:18px 20px;color:#172b4d;font-size:14px;line-height:1.55">${body}</div><div style="max-width:620px;margin:8px auto 0;color:#7a869a;font-size:12px">Sent by VantageProbe</div></body></html>`;
}

/** Hex HMAC for the optional webhook signature. */
export const hmac = (secret: string, data: string) =>
  createHmac('sha256', secret).update(data).digest('hex');

export { FIELDS, smsLength };
