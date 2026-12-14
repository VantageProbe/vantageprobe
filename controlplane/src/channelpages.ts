import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import { formFoot } from './pages.kit';
import type { Db } from './db';
import { ManageError, saveChannel, validateChannel } from './manage';
import {
  KIND_TEXT,
  SMS_PRESETS,
  WEBHOOK_PRESETS,
  buildEmail,
  buildHttp,
  defaultSettings,
  lintSettings,
  readSettings,
  smsLength,
  type Settings,
} from './channelsettings';
import { requestFor, type Channel, type ChannelKind } from './notify';
import { FIELDS, SAMPLE, TemplateError, render, type Fields } from './templating';
import { html, layout, raw, type Input } from './views';
import type { AlertChannelRow } from './dbtypes';
import { param } from './input';

const KINDS: Array<{ id: string; name: string; hint: string }> = [
  {
    id: 'slack',
    name: 'Slack',
    hint: 'Any Slack-compatible incoming webhook (Slack, Mattermost, Rocket.Chat…)',
  },
  { id: 'teams', name: 'Microsoft Teams', hint: 'A Teams incoming webhook' },
  { id: 'email', name: 'Email', hint: 'Through your own SMTP relay' },
  { id: 'sms', name: 'Text message', hint: 'Through your own gateway or provider' },
  { id: 'webhook', name: 'Webhook', hint: 'Any HTTP endpoint: you write the request' },
  { id: 'pagerduty', name: 'PagerDuty', hint: 'Events API v2' },
  { id: 'opsgenie', name: 'Opsgenie', hint: 'Alert API' },
];
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const arr = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(String) : v === undefined ? [] : [String(v)];

/** The same field can appear in several kind-specific sections (only the visible one is submitted with JavaScript on); take the first one with a value. */
function flat(b: Input): Input {
  const out: Input = {};
  for (const [k, v] of Object.entries(b))
    out[k] =
      Array.isArray(v) && k !== 'hname' && k !== 'hvalue'
        ? (v.find((x) => String(x) !== '') ?? v[0] ?? '')
        : v;
  return out;
}

/** What the editor posts, as the settings object (the same one the API takes). */
export function settingsFromForm(b: Input): Record<string, unknown> {
  const names = arr(b.hname),
    values = arr(b.hvalue);
  return {
    preset: b.s_preset,
    method: b.s_method,
    content_type: b.s_content_type,
    body: b.s_body,
    text: b.s_text,
    subject: b.s_subject,
    html: b.s_html === 'on',
    to: b.s_to,
    message: b.s_message,
    headers: names
      .map((name, i) => ({ name, value: values[i] ?? '' }))
      .filter((h) => h.name.trim() || h.value.trim()),
    auth: { type: b.auth_type ?? 'none', user: b.auth_user, secret: b.auth_secret },
  };
}

interface Draft {
  id?: string;
  name: string;
  kind: string;
  url: string;
  recipients: string;
  sign: string;
  enabled: boolean;
  settings: Settings;
}

function chipFields(): string {
  const groups = [...new Set(FIELDS.map((f) => f.group))];
  return groups
    .map(
      (g) =>
        `<div class="fgroup"><div class="fh">${g}</div>${FIELDS.filter((f) => f.group === g)
          .map(
            (f) =>
              `<button type="button" class="fchip" data-field="${f.name}" title="${f.desc.replace(/"/g, '&quot;')}. Example: ${f.example.replace(/"/g, '&quot;')}"><code>${f.name}</code></button>`,
          )
          .join('')}</div>`,
    )
    .join('');
}

function editor(u: User, d: Draft, o: { err?: string; mailOk: boolean }) {
  const editing = !!d.id;
  const s = d.settings;
  const kindName = KINDS.find((k) => k.id === d.kind)?.name ?? d.kind;
  const hs = s.headers?.length ? s.headers : [];
  const presets = { webhook: WEBHOOK_PRESETS, sms: SMS_PRESETS };
  const defaults = Object.fromEntries(KINDS.map((k) => [k.id, defaultSettings(k.id)]));
  const hrow = (h: { name: string; value: string }) =>
    html`<div class="hrow"><input type="text" name="hname" value="${h.name}" placeholder="Header" aria-label="Header name" class="tpl-no"><input type="text" name="hvalue" value="${h.value}" placeholder="Value (fields and {{secret.NAME}} allowed)" aria-label="Header value" class="tpl"><button type="button" class="sm" data-rmheader aria-label="Remove header">×</button></div>`;
  const request = (kind: string) => html`
    <div class="row"><div><label>Preset <small>(fills the fields below; change anything afterwards)</small></label>
      <select name="s_preset" data-presets="${kind}"><option value="">Keep what I have</option>${(kind === 'sms' ? SMS_PRESETS : WEBHOOK_PRESETS).map((p) => html`<option value="${p.id}" ${s.preset === p.id ? raw('selected') : ''}>${p.name}</option>`)}</select></div>
      <div><label>Method</label><select name="s_method">${['POST', 'PUT', 'PATCH'].map((m) => html`<option ${s.method === m ? raw('selected') : ''}>${m}</option>`)}</select></div>
      <div><label>Content type</label><select name="s_content_type">${['application/json', 'application/x-www-form-urlencoded', 'text/plain', 'application/xml'].map((m) => html`<option ${s.content_type === m ? raw('selected') : ''}>${m}</option>`)}</select></div></div>
    <label>Headers <small>(optional)</small></label>
    <div class="hrows">${hs.map(hrow)}</div><button type="button" class="sm" data-addheader>Add header</button>
    <div class="row" style="margin-top:10px"><div><label>Authentication</label><select name="auth_type"><option value="none" ${(s.auth?.type ?? 'none') === 'none' ? raw('selected') : ''}>None</option><option value="bearer" ${s.auth?.type === 'bearer' ? raw('selected') : ''}>Bearer token</option><option value="basic" ${s.auth?.type === 'basic' ? raw('selected') : ''}>Basic (username and password)</option></select></div>
      <div data-auth="basic"><label>Username <small>(may be {{secret.NAME}})</small></label><input type="text" name="auth_user" value="${s.auth?.user ?? ''}" class="tpl"></div>
      <div data-auth="basic bearer"><label>Secret holding the <span data-authlabel>${s.auth?.type === 'basic' ? 'password' : 'token'}</span> <small>(name of a team secret)</small></label><input type="text" name="auth_secret" value="${s.auth?.secret ?? ''}" placeholder="GATEWAY_TOKEN" pattern="[A-Za-z][A-Za-z0-9_]*"></div></div>
    <label>Body <small>(text fields are made safe for the content type automatically: quotes escaped in JSON, percent-encoded in a form)</small></label>
    <textarea name="s_body" class="tpl code" rows="${kind === 'sms' ? 5 : 10}" spellcheck="false">${s.body ?? ''}</textarea>`;
  const insertHelp = html`<div class="snip"><button type="button" class="sm" data-snippet="{{#if error}}Error: {{error}}{{/if}}">+ if error</button> <button type="button" class="sm" data-snippet='{{#if state == "firing"}}…{{else}}…{{/if}}'>+ if firing</button> <button type="button" class="sm" data-snippet="{{error|truncate:80}}">+ truncate</button> <span class="mut">Click a field on the right to insert it where your cursor is.</span></div>`;
  return layout(
    editing ? `Edit ${d.name}` : 'New channel',
    u,
    '/alerts',
    html`
    <div class="head"><div><h1>${editing ? `Edit ${d.name}` : 'New alert channel'}</h1><div class="sub">Where alerts go and exactly what they say. Everything below the destination is a template you can change; the preview shows the result with example values.</div></div><a class="btn" href="/alerts">Back to alerts</a></div>
    ${o.err ? html`<div class="err" role="alert">${o.err}</div>` : ''}
    <form method="post" action="${editing ? `/alerts/channels/${d.id}` : '/alerts/channels'}" id="chform" class="chgrid" data-kind="${d.kind}">
      <div class="chmain">
        <div class="card"><h2>Channel</h2><div class="row"><div><label>Name</label><input type="text" name="name" value="${d.name}" required maxlength="80" placeholder="ops-slack"></div>
          <div><label>Kind</label>${editing ? html`<input type="hidden" name="kind" value="${d.kind}"><input type="text" value="${kindName}" disabled>` : html`<select name="kind" id="kind">${KINDS.map((k) => html`<option value="${k.id}" ${d.kind === k.id ? raw('selected') : ''}>${k.name}</option>`)}</select>`}</div></div>
          <p class="mut" id="kindhint">${KINDS.find((k) => k.id === d.kind)?.hint}</p>
          <div data-kind="slack teams webhook sms"><label>URL <small>(a credential: may be {{secret.NAME}}; only where it points is shown afterwards)</small></label><input type="text" name="url" data-url value="${d.kind === 'pagerduty' || d.kind === 'opsgenie' || d.kind === 'email' ? '' : d.url}" placeholder="https://…"></div>
          <div data-kind="pagerduty opsgenie"><label>${d.kind === 'opsgenie' ? 'API integration key' : 'Integration (routing) key'} <small>(may be {{secret.NAME}})</small></label><input type="text" name="url" data-url value="${d.kind === 'pagerduty' || d.kind === 'opsgenie' ? d.url : ''}"></div>
          <div data-kind="email"><label>Recipients <small>(comma separated, up to 20)</small></label><input type="text" name="recipients" value="${d.recipients}" placeholder="oncall@example.com, noc@example.com">${o.mailOk ? '' : html`<div class="err" style="margin-top:6px">Email is not set up on this server: set <span class="mono">SMTP_URL</span> and restart.</div>`}</div>
          <div data-kind="sms"><label>Phone numbers <small>(with country code, comma separated, up to 20; one message each)</small></label><input type="text" name="s_to" value="${s.to ?? ''}" placeholder="+15551234567, +4915112345678"></div>
          <div data-kind="webhook"><label>Sign with secret <small>(optional: adds X-VantageProbe-Signature, HMAC-SHA256 of timestamp.body)</small></label><input type="text" name="sign_secret" value="${d.sign}" placeholder="WEBHOOK_SIGNING_KEY" pattern="[A-Za-z][A-Za-z0-9_]*"></div></div>

        <div class="card"><h2>What it sends</h2>
          <div data-kind="webhook">${request('webhook')}</div>
          <div data-kind="sms">${request('sms')}<label style="margin-top:10px">Text message <small>(inside the gateway body, <code>{{message}}</code> is this text)</small></label>
            <textarea name="s_message" class="tpl" rows="3">${s.message ?? ''}</textarea><div class="mut" id="smscount"></div></div>
          <div data-kind="email"><label>Subject</label><input type="text" name="s_subject" class="tpl" value="${s.subject ?? ''}">
            <label style="margin-top:8px">Body</label><textarea name="s_body" class="tpl code" rows="9" spellcheck="false">${s.body ?? ''}</textarea>
            <label class="chk" style="margin-top:6px"><input type="checkbox" name="s_html" ${s.html === false ? '' : raw('checked')}> Also send a formatted version (coloured edge, clickable links)</label></div>
          ${['slack', 'teams', 'pagerduty', 'opsgenie'].map(
            (
              k,
            ) => html`<div data-kind="${k}"><label>${KIND_TEXT[k].label} <small>(${k === 'slack' ? 'the text of the message' : k === 'teams' ? 'the text of the card' : k === 'pagerduty' ? 'shown as the incident summary' : 'the alert message'}; the surrounding format is fixed by ${KINDS.find((x) => x.id === k)?.name})</small></label>
            <textarea name="s_text" class="tpl" rows="4">${s.text ?? ''}</textarea></div>`,
          )}
          ${insertHelp}
          <p><button type="button" class="sm" id="reset">Reset to the default for this kind</button></p></div>
        ${formFoot({
          toggle: editing
            ? { name: 'enabled', on: d.enabled, label: 'On', hint: 'sends alerts' }
            : undefined,
          del: editing
            ? {
                action: `/alerts/channels/${d.id}/delete`,
                title: 'Delete this channel?',
                text: `Delete ${d.name}? Rules that send here stop sending to it.`,
                ok: 'Delete channel',
              }
            : undefined,
          cancel: '/alerts',
          save: editing ? 'Save channel' : 'Add channel',
        })}
      </div>
      <aside class="chside">
        <div class="card" id="previewcard"><h2>Preview</h2>
          <div class="seg" role="group" aria-label="Example"><button type="button" class="sm on" data-sample="firing">Firing</button><button type="button" class="sm" data-sample="ok">Resolved</button><button type="button" class="sm" data-sample="test">Test</button></div>
          <div id="preview" aria-live="polite"><p class="mut">Filling in…</p></div></div>
        <div class="card"><h2>Fields you can use</h2><p class="mut" style="margin-top:0">Write <code>{{field}}</code>. Add a filter after a bar: <code>{{error|truncate:80}}</code>, <code>|upper</code>, <code>|default:none</code>. Blocks: <code>{{#if error}}…{{/if}}</code>. Team secrets: <code>{{secret.NAME}}</code>.</p><div id="fields">${raw(chipFields())}</div></div>
      </aside>
    </form>
    <script type="application/json" id="chdata">${raw(JSON.stringify({ presets, defaults }).replace(/</g, '\\u003c'))}</script>
    <script src="/assets/channel.js" defer></script>`,
  );
}

const draftOf = (b: Input, existing?: AlertChannelRow): Draft => {
  const kind = String(b.kind ?? existing?.kind ?? 'slack');
  let settings: Settings;
  try {
    settings =
      b.s_method !== undefined ||
      b.s_body !== undefined ||
      b.s_text !== undefined ||
      b.s_subject !== undefined
        ? readSettings(kind, settingsFromForm(b))
        : ((existing?.settings as Settings | null) ?? defaultSettings(kind));
  } catch {
    settings = { ...defaultSettings(kind), ...(settingsFromForm(b) as Settings) };
  } // keep what was typed so the error can be fixed in place
  return {
    id: existing?.id as string | undefined,
    name: String(b.name ?? existing?.name ?? ''),
    kind,
    url: String(b.url ?? existing?.url ?? ''),
    recipients: String(b.recipients ?? (kind === 'email' ? (existing?.url ?? '') : '')),
    sign: String(b.sign_secret ?? existing?.sign_secret ?? ''),
    enabled: existing ? existing.enabled !== false : true,
    settings,
  };
};

export function registerChannels(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
  deps: { mail?: unknown },
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const mailOk = !!deps.mail;

  ui.get('/alerts/channels/new', async (req, reply) => {
    const kind = String((req.query as Input).kind ?? 'slack');
    const k = KINDS.some((x) => x.id === kind) ? kind : 'slack';
    return page(
      reply,
      editor(
        U(req),
        {
          name: '',
          kind: k,
          url: '',
          recipients: '',
          sign: '',
          enabled: true,
          settings: defaultSettings(k),
        },
        { mailOk },
      ),
    );
  });
  ui.get('/alerts/channels/:id', async (req, reply) => {
    const id = param(req, 'id');
    const ch = isUuid(id)
      ? (
          await db.query('SELECT * FROM alert_channels WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    if (!ch) return reply.redirect('/alerts');
    const d = draftOf({}, ch);
    d.recipients = ch.kind === 'email' ? ch.url : '';
    return page(reply, editor(U(req), d, { mailOk }));
  });

  // a post that carries none of the editor's fields (a script, an older form) leaves the channel on
  // the standard message
  const hasSettings = (b: Input) =>
    ['s_method', 's_body', 's_text', 's_subject', 's_message', 's_to', 'auth_type'].some(
      (k) => b[k] !== undefined,
    );
  const toApi = (b: Input): Input => ({
    name: b.name,
    kind: b.kind,
    url: b.url,
    recipients: b.recipients,
    sign_secret: b.sign_secret,
    ...(hasSettings(b) ? { settings: settingsFromForm(b) } : {}),
  });
  ui.post('/alerts/channels', async (req, reply) => {
    const b = flat(req.body as Input);
    try {
      await saveChannel(
        db,
        U(req).orgId,
        await validateChannel(db, U(req).orgId, toApi(b), mailOk),
      );
    } catch (e) {
      if (e instanceof ManageError)
        return page(reply.code(400), editor(U(req), draftOf(b), { err: e.message, mailOk }));
      throw e;
    }
    return reply.redirect('/alerts');
  });
  ui.post('/alerts/channels/:id', async (req, reply) => {
    const id = param(req, 'id');
    const b = flat(req.body as Input);
    const ch = isUuid(id)
      ? (
          await db.query('SELECT * FROM alert_channels WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    if (!ch) return reply.redirect('/alerts');
    b.kind = ch.kind; // a channel's kind does not change; make a new one instead
    try {
      await saveChannel(
        db,
        U(req).orgId,
        await validateChannel(db, U(req).orgId, toApi(b), mailOk),
        id,
      );
    } catch (e) {
      if (e instanceof ManageError)
        return page(reply.code(400), editor(U(req), draftOf(b, ch), { err: e.message, mailOk }));
      throw e;
    }
    return reply.redirect('/alerts');
  });

  /** What the channel would send for an example alert, without sending anything. Secrets stay as {{secret.NAME}}. */
  ui.post('/alerts/channels/preview', async (req, reply) => {
    const b = flat(req.body as Input);
    const kind = String(b.kind ?? 'slack');
    const sampleKey = (
      ['firing', 'ok', 'test'].includes(String(b.sample)) ? String(b.sample) : 'firing'
    ) as 'firing' | 'ok' | 'test';
    const fields: Fields = { ...SAMPLE[sampleKey], team: U(req).orgName };
    try {
      if (!KINDS.some((k) => k.id === kind)) throw new TemplateError('Pick a kind.');
      // a preview is tolerant about what is not filled in yet (no phone number, no secret name);
      // only the templates must be sound
      const raw0 = settingsFromForm(b);
      const probe =
        kind === 'sms' && !String(raw0.to ?? '').trim() ? { ...raw0, to: '+15551234567' } : raw0;
      const s = readSettings(
        kind,
        kind === 'webhook' || kind === 'sms'
          ? {
              ...probe,
              auth:
                probe.auth && (probe.auth as Input).type !== 'none' && !(probe.auth as Input).secret
                  ? { ...(probe.auth as Input), secret: 'EXAMPLE' }
                  : probe.auth,
            }
          : probe,
      );
      const bad = lintSettings(kind, s);
      if (bad) throw new TemplateError(bad);
      const url = String(b.url ?? '').trim() || 'https://example.invalid/…';
      if (kind === 'email') {
        const m = buildEmail(s, fields);
        return { ok: true, kind: 'email', ...m };
      }
      if (kind === 'webhook' || kind === 'sms') {
        const reqs = buildHttp(kind, url, s, fields);
        const sms =
          kind === 'sms'
            ? smsLength(render(s.message ?? '', { ...fields, to: reqs[0]?.to ?? '' }))
            : undefined;
        return {
          ok: true,
          kind,
          requests: reqs,
          ...(sms ? { sms, message: render(s.message ?? '', fields) } : {}),
        };
      }
      const text = s.text ? render(s.text, fields).slice(0, 2000) : fields.message;
      const r = requestFor(
        { kind: kind as ChannelKind, url, org_id: '' } as Channel,
        {
          state: sampleKey === 'ok' ? 'ok' : sampleKey,
          rule: fields.rule,
          check: fields.check,
          agent: fields.agent,
          message: text,
          run: fields.link || undefined,
          severity: fields.severity,
          dedup: fields.dedup,
        },
        kind === 'pagerduty' || kind === 'opsgenie' ? '{{secret.KEY}}' : url,
      );
      return {
        ok: true,
        kind: 'text',
        text,
        request: {
          method: 'POST',
          url: r.url,
          headers: Object.fromEntries(
            Object.entries(r.headers).filter(([k]) => k !== 'authorization'),
          ),
          body: (() => {
            try {
              return JSON.stringify(JSON.parse(r.body), null, 2);
            } catch {
              return r.body;
            }
          })(),
        },
      };
    } catch (e) {
      return reply.send({
        ok: false,
        error:
          e instanceof TemplateError || e instanceof ManageError ? e.message : (e as Error).message,
      });
    }
  });
}
