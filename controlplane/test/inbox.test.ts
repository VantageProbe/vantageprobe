import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  AGENT_AUTH,
  VIEWER,
  addCheckVia,
  enc,
  form,
  makeApp,
  type TestCtx,
} from './helpers';
import { inboxReadKey, parseInbound, teamOfReadKey } from '../src/inbox';

describe('message inboxes', () => {
  let ctx: TestCtx;
  let org = '';
  let token = '';
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const inbound = (body: string, contentType: string) =>
    ctx.app.inject({
      method: 'POST',
      url: `/inbound/${token}`,
      headers: { 'content-type': contentType },
      payload: body,
    });
  const read = (name: string, key: string, after = 0) =>
    ctx.app.inject({
      method: 'GET',
      url: `/inbox/${name}/messages?after=${after}`,
      headers: { authorization: `Bearer ${key}` },
    });

  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://cp.test' });
    org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
  });
  after(() => ctx.close());

  it('reads what each SMS and email provider posts', () => {
    assert.deepEqual(
      parseInbound(
        'application/x-www-form-urlencoded',
        'From=%2B15551234&To=%2B1999&Body=Your+code+is+482913',
      ),
      { sender: '+15551234', subject: '', body: 'Your code is 482913' },
      'Twilio',
    );
    assert.deepEqual(
      parseInbound(
        'application/x-www-form-urlencoded',
        'sender=no-reply%40shop.test&subject=Sign-in+code&body-plain=Code%3A+7731&body-html=%3Cp%3ECode%3C%2Fp%3E',
      ),
      { sender: 'no-reply@shop.test', subject: 'Sign-in code', body: 'Code: 7731' },
      'Mailgun',
    );
    assert.deepEqual(
      parseInbound(
        'application/json',
        JSON.stringify({
          From: 'a@b.test',
          FromFull: { Email: 'a@b.test' },
          Subject: 'Code',
          TextBody: '',
          HtmlBody: '<b>991122</b>&nbsp;is yours',
        }),
      ),
      { sender: 'a@b.test', subject: 'Code', body: ' 991122  is yours' },
      'Postmark, HTML only',
    );
    const b = 'xYzZY';
    const multipart = [
      `--${b}\r\nContent-Disposition: form-data; name="from"\r\n\r\nShop <s@shop.test>\r\n`,
      `--${b}\r\nContent-Disposition: form-data; name="subject"\r\n\r\nYour code\r\n`,
      `--${b}\r\nContent-Disposition: form-data; name="text"\r\n\r\n123456\r\n`,
      `--${b}\r\nContent-Disposition: form-data; name="attachment1"; filename="x.pdf"\r\n\r\nPDF\r\n`,
      `--${b}--\r\n`,
    ].join('');
    assert.deepEqual(
      parseInbound(`multipart/form-data; boundary=${b}`, multipart),
      { sender: 'Shop <s@shop.test>', subject: 'Your code', body: '123456' },
      'SendGrid',
    );
    assert.deepEqual(parseInbound('text/plain', 'code 4455'), {
      sender: '',
      subject: '',
      body: 'code 4455',
    });
    assert.equal(
      parseInbound('text/plain', 'x'.repeat(9000)).body.length,
      4000,
      'a body is capped',
    );
    assert.throws(() => parseInbound('application/json', '{nope'), /not valid JSON/);
  });

  it('lets an editor add an inbox in the Library and shows its address', async () => {
    const r = await post('/variables/inboxes', { name: 'SMS-Login' });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.body, /Inbox sms-login added/);
    const json = { ...ADMIN, accept: 'application/json' };
    assert.match(
      (await post('/variables/inboxes', { name: 'sms-login' }, json)).json().error,
      /already an inbox/,
    );
    assert.equal((await post('/variables/inboxes', { name: 'bad name!' }, json)).statusCode, 400);
    assert.equal((await post('/variables/inboxes', { name: 'other' }, VIEWER)).statusCode, 403);
    token = (await ctx.db.query(`SELECT token FROM message_inboxes WHERE name = 'sms-login'`))
      .rows[0].token;
    assert.match(token, /^ib_[A-Za-z0-9_-]{32}$/);
    const page = (await get('/variables/connections')).body;
    assert.match(page, /Message inboxes/);
    assert.ok(
      page.includes(`https://cp.test/inbound/${token}`),
      'editors see the address to give the provider',
    );
    assert.ok(
      !(await get('/variables/connections', VIEWER)).body.includes(token),
      'viewers do not',
    );
  });

  it('keeps what a provider posts and lets a run of the team read it with its key', async () => {
    const twilio = await inbound(
      'From=%2B1555&Body=Your+code+is+482913',
      'application/x-www-form-urlencoded',
    );
    assert.equal(twilio.statusCode, 200);
    assert.equal(twilio.body, '<Response></Response>', 'Twilio sends no reply text');
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/inbound/ib_nope',
          payload: 'x',
          headers: { 'content-type': 'text/plain' },
        })
      ).statusCode,
      404,
    );

    const key = await inboxReadKey(ctx.db, org, 600);
    assert.equal(await teamOfReadKey(ctx.db, key), org);
    const first = await read('sms-login', key);
    assert.equal(first.statusCode, 200, first.body);
    const j = first.json();
    assert.equal(j.messages.length, 1);
    assert.equal(j.messages[0].text, 'Your code is 482913');
    assert.equal(j.messages[0].from, '+1555');
    assert.equal(j.latest, j.messages[0].id);
    assert.deepEqual(
      (await read('sms-login', key, j.latest)).json(),
      { latest: j.latest, messages: [] },
      'only newer messages',
    );
    assert.equal(first.headers['cache-control'], 'no-store');

    assert.equal((await read('email-login', key)).statusCode, 404);
    assert.match((await read('email-login', key)).json().error, /no inbox called email-login/);
  });

  it('refuses a read key that is forged, expired or for nothing', async () => {
    const key = await inboxReadKey(ctx.db, org, 600);
    const forged = key.slice(0, -2) + (key.endsWith('AA') ? 'BB' : 'AA');
    const otherTeam = key.replace(org, '00000000-0000-0000-0000-000000000000');
    const expired = `ik1.${org}.${Math.floor(Date.now() / 1000) - 10}.${key.split('.')[3]}`;
    for (const k of [forged, otherTeam, expired, 'nonsense', '']) {
      assert.equal(await teamOfReadKey(ctx.db, k), null, k);
      assert.equal((await read('sms-login', k)).statusCode, 401, k);
    }
  });

  it('gives each browser job a key that reads its own team’s inboxes', async () => {
    const id = (
      await addCheckVia(ctx, {
        name: 'Shop',
        type: 'browser',
        target: 'https://shop.test',
        cfg_spec: 'a.spec.ts',
      })
    )
      .split('/')
      .pop()!;
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id) SELECT $1, id FROM agents WHERE org_id = $2 LIMIT 1`,
      [id, org],
    );
    let job: { check: { id: string }; inbox_key?: string } | undefined;
    for (let i = 0; i < 20 && !job; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      });
      if (r.statusCode !== 200) break;
      const j = r.json();
      if (j.check.id === id) job = j;
    }
    assert.ok(job, 'a browser job was leased');
    assert.ok(job.inbox_key);
    assert.equal(await teamOfReadKey(ctx.db, job.inbox_key), org);
    assert.equal((await read('sms-login', job.inbox_key)).statusCode, 200);
  });

  it('keeps an hour of messages, at most 50, and deleting the inbox removes them', async () => {
    for (let i = 0; i < 55; i++) await inbound(`code ${100000 + i}`, 'text/plain');
    const n = Number(
      (await ctx.db.query(`SELECT count(*) FROM inbox_messages WHERE inbox = 'sms-login'`)).rows[0]
        .count,
    );
    assert.equal(n, 50);
    await ctx.db.query(`UPDATE inbox_messages SET received_at = now() - interval '2 hours'`);
    const key = await inboxReadKey(ctx.db, org, 600);
    assert.deepEqual(
      (await read('sms-login', key)).json().messages,
      [],
      'older than an hour is not read',
    );
    assert.match((await post('/variables/inboxes/sms-login/delete', {})).body, /Inbox deleted/);
    assert.equal(
      Number((await ctx.db.query('SELECT count(*) FROM inbox_messages')).rows[0].count),
      0,
    );
    assert.equal(
      (await inbound('code 1', 'text/plain')).statusCode,
      404,
      'its address stops working',
    );
  });
});
