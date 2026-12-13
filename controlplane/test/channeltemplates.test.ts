import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/auth';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import {
  FIELDS,
  SAMPLE,
  TemplateError,
  lint,
  render,
  smsLength,
  unknownFields,
} from '../src/templating';
import {
  SMS_PRESETS,
  WEBHOOK_PRESETS,
  buildEmail,
  buildHttp,
  defaultSettings,
  lintSettings,
  readSettings,
} from '../src/channelsettings';
import { assertHas, assertLacks } from './dom';

const f = { ...SAMPLE.firing };

describe('the template language', () => {
  it('fills fields, leaves unknown ones as written, and passes secrets through', () => {
    assert.equal(render('{{check}} on {{agent}}', f), 'checkout-flow on dallas-dc-01');
    assert.equal(render('{{nope}} {{ check }}', f), '{{nope}} checkout-flow');
    assert.equal(render('key={{secret.API_KEY}}', f), 'key={{secret.API_KEY}}');
    assert.equal(
      render('key={{secret.API_KEY}}', f, { secrets: new Map([['API_KEY', 'a b']]), mode: 'form' }),
      'key=a%20b',
    );
  });
  it('makes values safe for where they go', () => {
    const v = { ...f, error: 'said "no"\nthen <left> & more' };
    assert.equal(JSON.parse(`{"e":"${render('{{error}}', v, { mode: 'json' })}"}`).e, v.error);
    assert.equal(render('{{error}}', v, { mode: 'form' }), encodeURIComponent(v.error));
    assert.equal(
      render('{{error}}', v, { mode: 'html' }),
      'said &quot;no&quot;\nthen &lt;left&gt; &amp; more',
    );
    assert.equal(render('{{error|raw}}', v, { mode: 'json' }), v.error);
    assert.equal(render('{{error|json}}', v), JSON.stringify(v.error));
  });
  it('has filters', () => {
    assert.equal(render('{{rule|upper}} {{rule|lower}}', f), 'CHECKOUT FAILING checkout failing');
    assert.equal(render('{{error|truncate:10}}', f), 'Timeout 3…');
    assert.equal(render('{{group|default:none}}', { ...f, group: '' }), 'none');
    assert.equal(render('{{rule|urlencode}}', f), 'Checkout%20failing');
    assert.equal(render('{{ rule | trim | upper }}', f), 'CHECKOUT FAILING');
  });
  it('has conditions', () => {
    assert.equal(
      render('{{#if error}}E:{{error}}{{else}}fine{{/if}}', f),
      'E:Timeout 30000ms exceeded',
    );
    assert.equal(render('{{#if error}}E{{else}}fine{{/if}}', { ...f, error: '' }), 'fine');
    assert.equal(render('{{#unless link}}no link{{/unless}}', { ...f, link: '' }), 'no link');
    assert.equal(render('{{#if state == "firing"}}A{{else}}B{{/if}}', f), 'A');
    assert.equal(render('{{#if state != "firing"}}A{{else}}B{{/if}}', f), 'B');
    assert.equal(
      render('{{#if reminder}}again{{else}}first{{/if}}', f),
      'first',
      '"false" is not a value',
    );
    assert.equal(
      render('{{#if error}}{{#if link}}both{{else}}error only{{/if}}{{/if}}', { ...f, link: '' }),
      'error only',
    );
  });
  it('says what is wrong with a template that cannot be read', () => {
    for (const [t, re] of [
      ['{{#if error}}x', /never closed/],
      ['x{{/if}}', /without a matching/],
      ['{{else}}', /without a matching/],
      ['{{#if a}}{{/unless}}', /closes/],
      ['{{error|shout}}', /Unknown filter/],
      ['{{error|truncate:x}}', /needs a number/],
      ['{{Bad Name}}', /Could not read/],
      ['{{#when x}}', /Could not read/],
    ] as const) {
      assert.throws(
        () => render(t, f),
        (e) => e instanceof TemplateError && re.test(e.message),
        t,
      );
    }
    assert.match(lint('{{chek}}')!, /Unknown field {{chek}}/);
    assert.equal(lint('{{check}} {{secret.X}}'), null);
    assert.deepEqual(unknownFields('{{a}} {{#if b}}{{check}}{{/if}} {{a}}'), ['a', 'b']);
  });
  it('lists every field with a description and an example', () => {
    assert.ok(FIELDS.length >= 25);
    for (const x of FIELDS) {
      assert.ok(x.desc && x.example !== undefined, x.name);
      assert.ok(x.name in SAMPLE.firing);
      assert.ok(x.name in SAMPLE.ok);
      assert.ok(x.name in SAMPLE.test);
    }
  });
  it('counts text messages the way phones do', () => {
    assert.deepEqual(smsLength('hello'), { chars: 5, segments: 1, unicode: false });
    assert.equal(smsLength('a'.repeat(160)).segments, 1);
    assert.equal(smsLength('a'.repeat(161)).segments, 2);
    assert.equal(smsLength('a'.repeat(307)).segments, 3);
    assert.deepEqual(smsLength('héllo ✓'), { chars: 7, segments: 1, unicode: true });
    assert.equal(smsLength('✓'.repeat(71)).segments, 2);
  });
});

describe('what a channel sends', () => {
  it('has defaults that are valid for every kind and every example', () => {
    for (const k of ['webhook', 'slack', 'teams', 'email', 'sms', 'pagerduty', 'opsgenie'])
      assert.equal(
        lintSettings(
          k,
          readSettings(
            k,
            k === 'sms' ? { ...defaultSettings(k), to: '+15551234567' } : defaultSettings(k),
          ),
        ),
        null,
        k,
      );
    for (const p of WEBHOOK_PRESETS)
      assert.equal(lintSettings('webhook', readSettings('webhook', p.settings)), null, p.id);
    for (const p of SMS_PRESETS)
      assert.equal(
        lintSettings('sms', readSettings('sms', { ...p.settings, to: '+15551234567' })),
        null,
        p.id,
      );
  });
  it('builds a JSON webhook that is valid JSON whatever the error text contains', () => {
    const s = readSettings('webhook', defaultSettings('webhook'));
    const [r] = buildHttp('webhook', 'https://h.test/x', s, {
      ...f,
      error: 'he said "stop"\n\tnow \\ done',
    });
    const j = JSON.parse(r.body);
    assert.equal(j.error, 'he said "stop"\n\tnow \\ done');
    assert.equal(j.reminder, false);
    assert.equal(j.check, 'checkout-flow');
    assert.equal(r.headers['content-type'], 'application/json');
  });
  it('refuses a body that is not JSON once filled in, and says how to fix it', () => {
    const s = readSettings('webhook', {
      ...defaultSettings('webhook'),
      body: '{"message": {{message}} }',
    });
    assert.match(lintSettings('webhook', s)!, /not valid JSON.*quotes around text fields/);
  });
  it('builds a form body, plain text, headers and authentication', () => {
    const s = readSettings('webhook', {
      content_type: 'application/x-www-form-urlencoded',
      body: 'm={{message}}&c={{check}}',
      headers: [{ name: 'X-Team', value: '{{team}}' }],
      auth: { type: 'bearer', secret: 'tok' },
    });
    const [r] = buildHttp('webhook', 'https://h.test', s, f, new Map([['TOK', 's3cret']]));
    assert.equal(r.body, `m=${encodeURIComponent(f.message)}&c=checkout-flow`);
    assert.equal(r.headers['x-team'], '' + f.team);
    assert.equal(r.headers.authorization, 'Bearer s3cret');
    const basic = readSettings('webhook', {
      ...defaultSettings('webhook'),
      auth: { type: 'basic', user: '{{secret.U}}', secret: 'P' },
    });
    assert.equal(
      buildHttp(
        'webhook',
        'https://h.test',
        basic,
        f,
        new Map([
          ['U', 'ann'],
          ['P', 'pw'],
        ]),
      )[0].headers.authorization,
      'Basic ' + Buffer.from('ann:pw').toString('base64'),
    );
  });
  it('never shows a secret in a preview', () => {
    const s = readSettings('webhook', {
      ...defaultSettings('webhook'),
      headers: [{ name: 'X-Key', value: '{{secret.K}}' }],
      auth: { type: 'bearer', secret: 'tok' },
    });
    const [r] = buildHttp('webhook', 'https://h.test', s, f);
    assert.equal(r.headers['x-key'], '{{secret.K}}');
    assert.match(r.headers.authorization, /\{\{secret\.TOK\}\}/);
  });
  it('rejects headers that would break the request', () => {
    for (const h of [
      { name: 'Bad Name', value: 'x' },
      { name: 'Host', value: 'x' },
      { name: 'Content-Length', value: '1' },
      { name: 'X-VantageProbe-Signature', value: 'x' },
      { name: 'X-A', value: 'a\nb' },
    ])
      assert.throws(
        () => readSettings('webhook', { ...defaultSettings('webhook'), headers: [h] }),
        TemplateError,
        h.name,
      );
    assert.throws(
      () => readSettings('webhook', { ...defaultSettings('webhook'), method: 'GET' }),
      /POST, PUT or PATCH/,
    );
    assert.throws(
      () => readSettings('webhook', { ...defaultSettings('webhook'), auth: { type: 'bearer' } }),
      /secret/,
    );
  });
  it('sends one text message per number, with the short text in the gateway body', () => {
    const s = readSettings('sms', {
      ...SMS_PRESETS[0].settings,
      to: '+15551234567, +4915112345678',
      message: '{{status}} {{check}}',
    });
    const rs = buildHttp(
      'sms',
      'https://api.example/send',
      s,
      f,
      new Map([
        ['TWILIO_SID', 'AC1'],
        ['TWILIO_TOKEN', 't'],
      ]),
    );
    assert.equal(rs.length, 2);
    assert.equal(rs[0].to, '+15551234567');
    assert.match(rs[0].body, /^To=%2B15551234567&From=%2B15550100&Body=FIRING%20checkout-flow$/);
    assert.match(rs[1].body, /To=%2B4915112345678/);
    assert.equal(rs[0].headers.authorization, 'Basic ' + Buffer.from('AC1:t').toString('base64'));
    assert.throws(
      () => readSettings('sms', { ...SMS_PRESETS[0].settings, to: '' }),
      /phone numbers/,
    );
    assert.throws(
      () => readSettings('sms', { ...SMS_PRESETS[0].settings, to: 'call me' }),
      /phone numbers/,
    );
  });
  it('builds an email with a subject, a text body and a formatted version', () => {
    const m = buildEmail(defaultSettings('email'), f);
    assert.equal(m.subject, '[FIRING] Checkout failing: checkout-flow');
    assert.match(m.text, /Error: Timeout/);
    assert.match(m.text, /Details: https:\/\/vantageprobe/);
    assert.match(m.html!, /border-left:5px solid #d13438/);
    assertHas(m.html!, 'a[href="https://vantageprobe.example.com/runs/job-1234"]');
    const t = buildEmail(defaultSettings('email'), SAMPLE.test);
    assert.equal(t.subject, '[TEST] Test alert');
    assert.doesNotMatch(t.text, /Details:|Error:/);
    assert.equal(buildEmail({ ...defaultSettings('email'), html: false }, f).html, undefined);
    assertLacks(
      buildEmail({ subject: 's', body: '{{error}}' }, { ...f, error: '<script>x</script>' }).html!,
      'script',
    );
    assert.ok(!buildEmail({ subject: 'a\nb', body: 'x' }, f).subject.includes('\n'));
  });
});

describe('alert channels with templates, end to end', () => {
  let ctx: TestCtx;
  const hits: Array<{
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
  }> = [];
  const mails: Array<{ to: string; subject: string; text: string; html?: string }> = [];
  const post = (
    url: string,
    payload: Record<string, string | string[]>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const api = (method: 'POST' | 'PUT', url: string, payload: unknown) =>
    ctx.app.inject({
      method,
      url,
      headers: { authorization: 'Bearer cs_tpl', 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
  before(async () => {
    ctx = await makeApp(
      { publicUrl: 'http://cp.test' },
      async (url, init) => {
        hits.push({ url, method: init.method, headers: init.headers, body: init.body });
        return { ok: true, status: 200 };
      },
      async (m) => {
        mails.push(m);
      },
    );
    await addCheckVia(ctx, {
      name: 'Shop front',
      slug: 'shop',
      target: 'https://user:pw@shop.example.com/x',
    });
    await post('/settings/secrets', { name: 'GW_TOKEN', value: 'gw-secret' });
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs LIMIT 1), 't', $1, 'admin', 'x')`,
      [sha256('cs_tpl')],
    );
  });
  after(async () => {
    await ctx.close();
  });
  const idOf = async (name: string) =>
    (await ctx.db.query('SELECT id FROM alert_channels WHERE name = $1', [name])).rows[0].id;
  const rule = (name: string, channel: string) =>
    post('/alerts/rules', {
      name,
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: channel,
    });

  it('shows the editor with the field list, presets and a preview', async () => {
    const page = (await get('/alerts/channels/new?kind=webhook')).body;
    assertHas(page, '[name="s_body"]');
    assertHas(page, '[data-field="check_name"]');
    assert.match(page, /Discord/);
    assert.match(page, /channel\.js/);
    assert.match(page, /Authentication/);
    for (const k of ['sms', 'email', 'slack'])
      assert.equal((await get(`/alerts/channels/new?kind=${k}`)).statusCode, 200);
    assertHas((await get('/alerts')).body, '[href="/alerts/channels/new"]');
    assert.equal((await get('/alerts/channels/new', VIEWER)).statusCode, 403);
    assert.equal(
      (await post('/alerts/channels/preview', { kind: 'slack' }, VIEWER)).statusCode,
      403,
    );
  });

  it('previews what would be sent, with secrets hidden, and reports mistakes in place', async () => {
    const pv = async (payload: Record<string, string | string[]>) =>
      (await post('/alerts/channels/preview', payload)).json();
    const ok = await pv({
      kind: 'webhook',
      url: 'https://h.test/{{secret.GW_TOKEN}}',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{"c":"{{check_name}}","e":"{{error}}"}',
      auth_type: 'bearer',
      auth_secret: 'GW_TOKEN',
      sample: 'firing',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.requests[0].url, 'https://h.test/{{secret.GW_TOKEN}}');
    assert.equal(JSON.parse(ok.requests[0].body).c, 'Checkout flow');
    assert.doesNotMatch(JSON.stringify(ok), /gw-secret/);
    const resolved = await pv({
      kind: 'webhook',
      url: 'https://h.test',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{"s":"{{state}}","e":"{{error|default:none}}"}',
      sample: 'ok',
    });
    assert.deepEqual(JSON.parse(resolved.requests[0].body), { s: 'ok', e: 'none' });
    const typo = await pv({ kind: 'email', s_subject: '{{chek}}', s_body: 'x' });
    assert.equal(typo.ok, false);
    assert.match(typo.error, /Unknown field {{chek}}/);
    const broken = await pv({
      kind: 'webhook',
      url: 'https://h.test',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{"m": {{message}}}',
    });
    assert.equal(broken.ok, false);
    assert.match(broken.error, /not valid JSON/);
    const email = await pv({
      kind: 'email',
      s_subject: '[{{status}}] {{rule}}',
      s_body: '{{message}}',
      s_html: 'on',
    });
    assert.equal(email.subject, '[FIRING] Checkout failing');
    assertHas(email.html, 'html');
    const sms = await pv({
      kind: 'sms',
      url: 'https://gw.test/send',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{"to":"{{to}}","text":"{{message}}"}',
      s_message: '{{status}} {{check}}',
      s_to: '',
    });
    assert.equal(sms.ok, true);
    assert.equal(sms.message, 'FIRING checkout-flow');
    assert.equal(sms.sms.segments, 1);
    assert.equal(JSON.parse(sms.requests[0].body).to, '+15551234567');
    const slack = await pv({
      kind: 'slack',
      url: 'https://hooks.test/x',
      s_text: '{{check}} {{severity}}',
    });
    assert.equal(slack.text, 'checkout-flow critical');
    assert.equal(JSON.parse(slack.request.body).text, 'checkout-flow critical');
    const pd = await pv({ kind: 'pagerduty', url: 'KEY', s_text: '{{check_name}} is down' });
    assert.match(pd.request.body, /Checkout flow is down/);
    assert.doesNotMatch(pd.request.body, /KEY"/);
  });

  it('creates a webhook with a written body, headers and a bearer token, and sends exactly that', async () => {
    const r = await post('/alerts/channels', {
      name: 'custom-hook',
      kind: 'webhook',
      url: 'https://hooks.test/in',
      s_preset: 'json',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body:
        '{"text":"{{status}}: {{check_name}} ({{site}}) {{error|truncate:20}}","team":"{{team}}","host":"{{target}}"}',
      hname: ['X-Env', ''],
      hvalue: ['prod-{{severity}}', ''],
      auth_type: 'bearer',
      auth_secret: 'gw_token',
    });
    assert.equal(r.statusCode, 302, r.body);
    assert.equal((await rule('custom rule', await idOf('custom-hook'))).statusCode, 302);
    hits.length = 0;
    await runCheck(ctx, 'shop', {
      status: 'failed',
      error: 'Timeout 30000ms exceeded after a long wait',
    });
    assert.equal(hits.length, 1);
    const h = hits[0];
    assert.equal(h.url, 'https://hooks.test/in');
    assert.equal(h.headers.authorization, 'Bearer gw-secret');
    assert.equal(h.headers['x-env'], 'prod-critical');
    const j = JSON.parse(h.body);
    assert.match(j.text, /^FIRING: Shop front \(.*\) Timeout 30000ms exc…$/);
    assert.equal(j.team, 'Main');
    assert.equal(j.host, 'https://shop.example.com/x', 'credentials in the target are removed');
    await runCheck(ctx, 'shop');
    assert.match(JSON.parse(hits[1].body).text, /^RESOLVED: Shop front/);
  });

  it('lets a rule’s own message use the same language and fields', async () => {
    await post('/alerts/channels', {
      name: 'plain-hook',
      kind: 'webhook',
      url: 'https://hooks.test/plain',
    });
    const id = await idOf('plain-hook');
    await post('/alerts/rules', {
      name: 'msg rule',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: id,
      message_template:
        '{{status}} {{check_name}}{{#if error}} because {{error}}{{/if}} [{{severity}}]',
    });
    hits.length = 0;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'dns' });
    const mine = hits.filter((x) => x.url.endsWith('/plain'));
    assert.equal(mine.length, 1);
    assert.equal(JSON.parse(mine[0].body).message, 'FIRING Shop front because dns [critical]');
    await runCheck(ctx, 'shop');
  });

  it('sends email from a template, with a formatted version', async () => {
    assert.equal(
      (
        await post('/alerts/channels', {
          name: 'mail-tpl',
          kind: 'email',
          recipients: 'a@x.test',
          s_subject: '{{status|upper}} {{check_name}} @ {{site}}',
          s_body: 'Rule {{rule}}\n{{#if link}}{{link}}{{/if}}',
          s_html: 'on',
        })
      ).statusCode,
      302,
    );
    await rule('mail rule', await idOf('mail-tpl'));
    mails.length = 0;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'x' });
    const m = mails.find((x) => x.to === 'a@x.test')!;
    assert.match(m.subject, /^FIRING Shop front @ /);
    assert.match(m.text, /^Rule mail rule\nhttp:\/\/cp\.test\/runs\/job-/);
    assertHas(m.html!, 'a[href^="http://cp.test/runs/"]');
    await runCheck(ctx, 'shop');
  });

  it('sends a text message to each number through the gateway, with credentials from secrets', async () => {
    const r = await post('/alerts/channels', {
      name: 'sms-gw',
      kind: 'sms',
      url: 'https://gw.test/send',
      s_preset: 'json',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{"to":"{{to}}","text":"{{message}}"}',
      s_message: '{{status}} {{check}}{{#if error}}: {{error|truncate:30}}{{/if}}',
      s_to: '+15551234567, +4915112345678',
      auth_type: 'bearer',
      auth_secret: 'GW_TOKEN',
    });
    assert.equal(r.statusCode, 302, r.body);
    await rule('sms rule', await idOf('sms-gw'));
    hits.length = 0;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'refused' });
    const sent = hits.filter((x) => x.url === 'https://gw.test/send');
    assert.deepEqual(
      sent.map((x) => JSON.parse(x.body)),
      [
        { to: '+15551234567', text: 'FIRING shop: refused' },
        { to: '+4915112345678', text: 'FIRING shop: refused' },
      ],
    );
    assert.ok(sent.every((x) => x.headers.authorization === 'Bearer gw-secret'));
    await runCheck(ctx, 'shop');
    const cfg = (await get('/alerts')).body;
    assert.match(cfg, /sms-gw/);
    assert.match(cfg, /\+15551234567/);
  });

  it('refuses mistakes when saving, and keeps what was typed', async () => {
    const bad = await post('/alerts/channels', {
      name: 'bad-sms',
      kind: 'sms',
      url: 'https://gw.test/send',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{}',
      s_message: 'x',
      s_to: 'nope',
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /phone numbers/);
    assertHas(bad.body, '[value="nope"]');
    const typo = await post('/alerts/channels', {
      name: 'bad-tpl',
      kind: 'slack',
      url: 'https://hooks.test/y',
      s_text: '{{cheque}}',
    });
    assert.equal(typo.statusCode, 400);
    assert.match(typo.body, /Unknown field/);
    const nosecret = await post('/alerts/channels', {
      name: 'bad-sec',
      kind: 'webhook',
      url: 'https://h.test',
      s_method: 'POST',
      s_content_type: 'application/json',
      s_body: '{}',
      auth_type: 'bearer',
      auth_secret: 'MISSING_ONE',
    });
    assert.equal(nosecret.statusCode, 400);
    assert.match(nosecret.body, /Unknown secret: MISSING_ONE/);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM alert_channels WHERE name LIKE 'bad-%'`))
        .rows[0].n,
      0,
    );
  });

  it('edits a channel in place and records what changed, without recording credentials', async () => {
    const id = await idOf('custom-hook');
    const edit = (await get(`/alerts/channels/${id}`)).body;
    assert.match(edit, /prod-\{\{severity\}\}/);
    assert.match(edit, /Save channel/);
    const r = await post(`/alerts/channels/${id}`, {
      name: 'custom-hook',
      url: 'https://hooks.test/in',
      s_method: 'PUT',
      s_content_type: 'application/json',
      s_body: '{"changed":"{{check}}"}',
      hname: ['Authorization'],
      hvalue: ['Bearer pasted-literal-credential'],
      auth_type: 'none',
    });
    assert.equal(r.statusCode, 302, r.body);
    await new Promise((x) => setTimeout(x, 200));
    const e = (
      await ctx.db.query(
        `SELECT * FROM audit_log WHERE action = 'alert_channel.update' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    assert.ok(e, 'logged');
    const fields = (e.changes as Array<{ field: string }>).map((c) => c.field);
    assert.ok(
      fields.includes('settings.body') && fields.includes('settings.method'),
      fields.join(),
    );
    assert.doesNotMatch(JSON.stringify(e), /pasted-literal-credential/);
    hits.length = 0;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'z' });
    const h = hits.find((x) => x.url === 'https://hooks.test/in')!;
    assert.equal(h.method, 'PUT');
    assert.deepEqual(JSON.parse(h.body), { changed: 'shop' });
    await runCheck(ctx, 'shop');
  });

  it('takes settings through the API, and returns header names but never header values', async () => {
    const c = await api('POST', '/api/v1/org/alerts/channels', {
      name: 'api-hook',
      kind: 'webhook',
      url: 'https://hooks.test/api',
      settings: {
        content_type: 'application/json',
        body: '{"x":"{{rule}}"}',
        headers: [{ name: 'X-Token', value: 'literal-secret-value' }],
      },
    });
    assert.equal(c.statusCode, 201, c.body);
    const g = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/alerts/channels/${c.json().id}`,
        headers: { authorization: 'Bearer cs_tpl' },
      })
    ).json();
    assert.deepEqual(g.settings.headers, [{ name: 'X-Token' }]);
    assert.equal(g.settings.body, '{"x":"{{rule}}"}');
    const bad = await api('POST', '/api/v1/org/alerts/channels', {
      name: 'api-bad',
      kind: 'webhook',
      url: 'https://hooks.test/api',
      settings: { body: '{{nope}}' },
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /Unknown field/);
    const sms = await api('POST', '/api/v1/org/alerts/channels', {
      name: 'api-sms',
      kind: 'sms',
      url: 'https://gw.test',
      recipients: '+15551234567',
    });
    assert.equal(sms.statusCode, 201, sms.body);
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/api/v1/org/alerts/channels/${sms.json().id}`,
          headers: { authorization: 'Bearer cs_tpl' },
        })
      ).json().recipients,
      '+15551234567',
    );
  });

  it('still sends the standard message from channels made before templates', async () => {
    const id = (
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('legacy', 'webhook', 'https://hooks.test/legacy', (SELECT id FROM orgs LIMIT 1)) RETURNING id`,
      )
    ).rows[0].id;
    await rule('legacy rule', id);
    hits.length = 0;
    await runCheck(ctx, 'shop', { status: 'failed', error: 'old' });
    const h = hits.find((x) => x.url.endsWith('/legacy'))!;
    const j = JSON.parse(h.body);
    assert.deepEqual(Object.keys(j).sort(), [
      'agent',
      'check',
      'message',
      'reminder',
      'rule',
      'run',
      'severity',
      'state',
      'ts',
    ]);
    assert.equal(j.state, 'firing');
    await runCheck(ctx, 'shop');
  });
});

describe('template layout', () => {
  it('drops lines that hold only a block tag, so templates can be laid out readably', () => {
    assert.equal(
      render('a\n{{#if error}}\nE: {{error}}\n{{/if}}\nz', f),
      'a\nE: Timeout 30000ms exceeded\nz',
    );
    assert.equal(
      render('a\n  {{#if error}}  \n{{else}}\nnone\n{{/if}}\nz', { ...f, error: '' }),
      'a\nnone\nz',
    );
    assert.equal(
      render('x {{#if error}}inline{{/if}} y', f),
      'x inline y',
      'a tag in the middle of a line is left alone',
    );
  });
});

describe('editing a channel from a tool that knows nothing about templates', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs LIMIT 1), 't', $1, 'admin', 'x')`,
      [sha256('cs_keep')],
    );
  });
  after(async () => {
    await ctx.close();
  });
  const api = (method: 'POST' | 'PUT', url: string, payload: unknown) =>
    ctx.app.inject({
      method,
      url,
      headers: { authorization: 'Bearer cs_keep', 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });
  it('keeps the templates when a PUT (Terraform) does not mention them, and replaces them when it does', async () => {
    const id = (
      await api('POST', '/api/v1/org/alerts/channels', {
        name: 'kept',
        kind: 'webhook',
        url: 'https://h.test/x',
        settings: { content_type: 'application/json', body: '{"mine":"{{check}}"}' },
      })
    ).json().id;
    assert.equal(
      (
        await api('PUT', `/api/v1/org/alerts/channels/${id}`, {
          name: 'kept',
          kind: 'webhook',
          url: 'https://h.test/y',
        })
      ).statusCode,
      200,
    );
    const row = (await ctx.db.query('SELECT url, settings FROM alert_channels WHERE id = $1', [id]))
      .rows[0];
    assert.equal(row.url, 'https://h.test/y');
    assert.equal(row.settings.body, '{"mine":"{{check}}"}');
    await api('PUT', `/api/v1/org/alerts/channels/${id}`, {
      name: 'kept',
      kind: 'webhook',
      url: 'https://h.test/y',
      settings: { content_type: 'application/json', body: '{"new":"{{rule}}"}' },
    });
    assert.equal(
      (await ctx.db.query('SELECT settings FROM alert_channels WHERE id = $1', [id])).rows[0]
        .settings.body,
      '{"new":"{{rule}}"}',
    );
  });
});
