import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { signBody } from '../src/notify';

type Hit = { url: string; headers: Record<string, string>; body: string };

describe('alert channels: email and signed webhooks', () => {
  let ctx: TestCtx;
  const hits: Hit[] = [];
  const mails: { to: string; subject: string; text: string }[] = [];
  let webhookStatus = 200;
  let failMail = false;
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
  before(async () => {
    ctx = await makeApp(
      { publicUrl: 'http://cp.test' },
      async (url, init) => {
        hits.push({ url, headers: init.headers, body: init.body });
        return { ok: webhookStatus < 400, status: webhookStatus };
      },
      async (m) => {
        if (failMail) throw new Error('relay refused');
        mails.push(m);
      },
    );
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    await post('/settings/secrets', { name: 'HOOK_KEY', value: 'shared-signing-key' });
    await post('/settings/secrets', { name: 'SLACK_PATH', value: 'T000/B000/xyz' });
  });
  after(async () => {
    await ctx.close();
  });
  const channel = async (name: string) =>
    (await ctx.db.query('SELECT id FROM alert_channels WHERE name = $1', [name])).rows[0].id;

  it('validates email channels and refuses unknown secrets', async () => {
    assert.equal(
      (await post('/alerts/channels', { name: 'bad', kind: 'email', recipients: 'not-an-address' }))
        .statusCode,
      400,
    );
    assert.equal(
      (await post('/alerts/channels', { name: 'bad', kind: 'email', recipients: '' })).statusCode,
      400,
    );
    const unknown = await post('/alerts/channels', {
      name: 'bad2',
      kind: 'webhook',
      url: 'https://h.test/x',
      sign_secret: 'NOPE',
    });
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.body, /Unknown secret: NOPE/);
    assert.equal(
      (
        await post('/alerts/channels', {
          name: 'ok-mail',
          kind: 'email',
          recipients: 'a@x.test, b@x.test',
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (await ctx.db.query(`SELECT url FROM alert_channels WHERE name = 'ok-mail'`)).rows[0].url,
      'a@x.test, b@x.test',
    );
    assert.equal(
      (
        await post(
          '/alerts/channels',
          { name: 'viewer', kind: 'email', recipients: 'a@x.test' },
          VIEWER,
        )
      ).statusCode,
      403,
    );
  });

  it('sends a test message by email and shows failures', async () => {
    const id = await channel('ok-mail');
    const r = await post(`/alerts/channels/${id}/test`, {});
    assert.match(r.body, /Test sent to ok-mail/);
    assert.equal(mails.length, 1);
    assert.equal(mails[0].to, 'a@x.test, b@x.test');
    assert.match(mails[0].subject, /^\[TEST\]/);
    failMail = true;
    assert.match((await post(`/alerts/channels/${id}/test`, {})).body, /failed: relay refused/);
    failMail = false;
  });

  it('emails when a rule fires and when it recovers', async () => {
    const id = await channel('ok-mail');
    assert.equal(
      (
        await post('/alerts/rules', {
          name: 'Site down',
          check_id: '',
          kind: 'consecutive_failures',
          threshold: '0',
          consecutive: '1',
          channel_id: id,
        })
      ).statusCode,
      302,
    );
    mails.length = 0;
    await runCheck(ctx, 'site', { status: 'failed', error: 'boom' });
    assert.equal(mails.length, 1);
    assert.equal(mails[0].subject, '[FIRING] Site down: Site');
    assert.match(mails[0].text, /http:\/\/cp\.test\/runs\/job-/);
    await runCheck(ctx, 'site');
    assert.equal(mails.length, 2);
    assert.equal(mails[1].subject, '[RESOLVED] Site down: Site');
    const ev = (await ctx.db.query(`SELECT delivered FROM alert_events ORDER BY id DESC LIMIT 1`))
      .rows[0];
    assert.equal(ev.delivered, true);
  });

  it('signs webhooks so the receiver can verify them, and fills secrets into the URL', async () => {
    assert.equal(
      (
        await post('/alerts/channels', {
          name: 'signed',
          kind: 'webhook',
          url: 'https://h.test/{{secret.SLACK_PATH}}',
          sign_secret: 'hook_key',
        })
      ).statusCode,
      302,
    );
    hits.length = 0;
    const r = await post(`/alerts/channels/${await channel('signed')}/test`, {});
    assert.match(r.body, /Test sent to signed/);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].url, 'https://h.test/T000%2FB000%2Fxyz');
    const ts = hits[0].headers['x-vantageprobe-timestamp'];
    assert.equal(
      hits[0].headers['x-vantageprobe-signature'],
      'sha256=' + signBody('shared-signing-key', ts, hits[0].body),
    );
    assert.notEqual(
      hits[0].headers['x-vantageprobe-signature'],
      'sha256=' + signBody('wrong', ts, hits[0].body),
    );
    assert.ok(
      !(await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body.includes(
        'shared-signing-key',
      ),
    );
  });

  it('retries a failing webhook once, but not when the receiver refuses it', async () => {
    const id = await channel('signed');
    webhookStatus = 503;
    hits.length = 0;
    assert.match((await post(`/alerts/channels/${id}/test`, {})).body, /failed: HTTP 503/);
    assert.equal(hits.length, 2, 'one retry after a 5xx');
    webhookStatus = 404;
    hits.length = 0;
    assert.match((await post(`/alerts/channels/${id}/test`, {})).body, /failed: HTTP 404/);
    assert.equal(hits.length, 1, 'no retry for a 4xx');
    webhookStatus = 200;
  });

  it('reports a deleted secret instead of sending to a broken URL', async () => {
    await post('/settings/secrets/SLACK_PATH/delete', {});
    hits.length = 0;
    assert.match(
      (await post(`/alerts/channels/${await channel('signed')}/test`, {})).body,
      /secret SLACK_PATH is not defined/,
    );
    assert.equal(hits.length, 0);
  });

  it('keeps channels of other teams out of reach', async () => {
    await post('/settings/orgs', { name: 'Other' });
    const other = { ...ADMIN, cookie: 'cs_org=other' };
    const id = await channel('ok-mail');
    mails.length = 0;
    const r = await post(`/alerts/channels/${id}/test`, {}, other);
    assert.equal(r.statusCode, 302, 'unknown to that team: just redirected');
    assert.equal(mails.length, 0, "nothing was sent through another team's channel");
  });

  it('refuses an email channel when the server has no mail relay', async () => {
    const c2 = await makeApp();
    try {
      const r = await c2.app.inject({
        method: 'POST',
        url: '/alerts/channels',
        headers: { ...ADMIN, ...form },
        payload: enc({ name: 'm', kind: 'email', recipients: 'a@x.test' }),
      });
      assert.equal(r.statusCode, 400);
      assert.match(r.body, /SMTP_URL/);
    } finally {
      await c2.close();
    }
  });
});
