import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN,
  VIEWER,
  addCheckVia,
  done,
  enc,
  form,
  makeApp,
  runCheck,
  type TestCtx,
} from './helpers';
import { remindTick } from '../src/alertremind';
import { renderTemplate } from '../src/alertrules';
import { anomalyLimit, baselineFor } from '../src/baselines';
import { requestFor } from '../src/notify';
import { sha256 } from '../src/auth';

type Call = { url: string; headers: Record<string, string>; body: any };

describe('alerting: channels, templates, filter, remind, acknowledge, mute', () => {
  let ctx: TestCtx;
  let calls: Call[];
  let api: Record<string, string>;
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
  const fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  /** What the reminder timer does: how many reminders and escalations it made. */
  const remind = () => done(remindTick({ db: ctx.db, cfg: ctx.cfg, fetch }));
  const chan = async (name: string) =>
    (await ctx.db.query('SELECT id FROM alert_channels WHERE name = $1', [name])).rows[0].id;
  const rule = (name: string) =>
    ctx.db.query('SELECT * FROM alert_rules WHERE name = $1', [name]).then((r) => r.rows[0]);
  before(async () => {
    calls = [];
    ctx = await makeApp({}, fetch);
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'al', $1, 'admin', 'test')`,
      [sha256('cs_al')],
    );
    api = { authorization: 'Bearer cs_al' };
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    await post('/settings/secrets', { name: 'PD_KEY', value: 'routing-key-123' }).catch(() => {});
    await post('/alerts/channels', { name: 'pd', kind: 'pagerduty', url: 'routing-key-123' });
    await post('/alerts/channels', { name: 'og', kind: 'opsgenie', url: 'genie-key-456' });
    await post('/alerts/channels', {
      name: 'teams',
      kind: 'teams',
      url: 'https://outlook.office.com/webhook/abc',
    });
    await post('/alerts/channels', { name: 'hook', kind: 'webhook', url: 'https://hooks.test/a' });
  });
  after(async () => {
    await ctx.close();
  });

  it('renders templates and leaves unknown fields alone', () => {
    assert.equal(
      renderTemplate('{{state}} {{check}} {{ error }} {{nope}}', {
        state: 'FIRING',
        check: 'site',
        error: 'boom',
      }),
      'FIRING site boom {{nope}}',
    );
  });

  it('builds the PagerDuty, Opsgenie and Teams requests', () => {
    const ev = {
      state: 'firing' as const,
      rule: 'R',
      check: 'c',
      agent: 'a',
      message: 'down',
      run: 'https://x/runs/1',
      dedup: 'k',
      severity: 'warning',
    };
    const pd = requestFor({ kind: 'pagerduty', url: '', org_id: '' }, ev, 'rk');
    assert.equal(pd.url, 'https://events.pagerduty.com/v2/enqueue');
    assert.deepEqual(
      [
        JSON.parse(pd.body).routing_key,
        JSON.parse(pd.body).event_action,
        JSON.parse(pd.body).dedup_key,
        JSON.parse(pd.body).payload.severity,
      ],
      ['rk', 'trigger', 'k', 'warning'],
    );
    assert.equal(
      JSON.parse(
        requestFor({ kind: 'pagerduty', url: '', org_id: '' }, { ...ev, state: 'ok' }, 'rk').body,
      ).event_action,
      'resolve',
    );
    const og = requestFor({ kind: 'opsgenie', url: '', org_id: '' }, ev, 'gk');
    assert.equal(og.headers.authorization, 'GenieKey gk');
    assert.equal(JSON.parse(og.body).priority, 'P3');
    assert.equal(JSON.parse(og.body).alias, 'k');
    const close = requestFor(
      { kind: 'opsgenie', url: '', org_id: '' },
      { ...ev, state: 'ok' },
      'gk',
    );
    assert.match(close.url, /\/k\/close\?identifierType=alias$/);
    const tm = JSON.parse(requestFor({ kind: 'teams', url: '', org_id: '' }, ev, 'https://t').body);
    assert.equal(tm['@type'], 'MessageCard');
    assert.equal(tm.themeColor, 'D13438');
  });

  it('validates the new channel kinds, and never shows a key on the page', async () => {
    assert.match(
      (await post('/alerts/channels', { name: 'bad', kind: 'pagerduty', url: '' })).body,
      /routing/,
    );
    const page = (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body;
    assert.ok(!page.includes('routing-key-123') && !page.includes('genie-key-456'));
  });

  it('opens a PagerDuty incident with the rule severity and resolves the same dedup key', async () => {
    await post('/alerts/rules', {
      name: 'pd-rule',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: await chan('pd'),
      severity: 'error',
      message_template: '{{state}} {{check}}: {{error}}',
    });
    await runCheck(ctx, 'site', { status: 'failed', error: 'db timeout' });
    const c = calls.filter((x) => x.url.includes('pagerduty'));
    assert.equal(c.length, 1);
    assert.equal(c[0].body.event_action, 'trigger');
    assert.equal(c[0].body.payload.severity, 'error');
    assert.equal(c[0].body.payload.summary, 'FIRING site: db timeout');
    await runCheck(ctx, 'site', { status: 'passed' });
    const r = calls.filter((x) => x.url.includes('pagerduty'))[1];
    assert.equal(r.body.event_action, 'resolve');
    assert.equal(r.body.dedup_key, c[0].body.dedup_key);
  });

  it('error filter: only matching failures count', async () => {
    calls.length = 0;
    await post('/alerts/rules', {
      name: 'dns-only',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: await chan('hook'),
      error_contains: 'ENOTFOUND',
    });
    await runCheck(ctx, 'site', { status: 'failed', error: 'timeout' });
    assert.equal(
      calls.filter((c) => c.url.includes('hooks.test')).length,
      0,
      'other errors do not trip it',
    );
    await runCheck(ctx, 'site', { status: 'failed', error: 'getaddrinfo ENOTFOUND x' });
    assert.equal(calls.filter((c) => c.url.includes('hooks.test')).length, 1);
    await runCheck(ctx, 'site', { status: 'passed' });
  });

  it('muted rules record events but send nothing; unmuting works through the API', async () => {
    calls.length = 0;
    const id = (await rule('dns-only')).id;
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: `/api/v1/org/alerts/rules/${id}/mute`,
          headers: api,
          payload: { minutes: 60 },
        })
      ).statusCode,
      200,
    );
    await runCheck(ctx, 'site', { status: 'failed', error: 'ENOTFOUND again' });
    assert.equal(calls.filter((c) => c.url.includes('hooks.test')).length, 0);
    const ev = (
      await ctx.db.query(
        `SELECT delivered, delivery_error FROM alert_events WHERE rule_name = 'dns-only' ORDER BY id DESC LIMIT 1`,
      )
    ).rows[0];
    assert.deepEqual([ev.delivered, ev.delivery_error], [null, 'muted']);
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body,
      />muted</,
    );
    await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/org/alerts/rules/${id}/mute`,
      headers: api,
      payload: { minutes: 0 },
    });
    assert.equal((await rule('dns-only')).muted_until, null);
    await runCheck(ctx, 'site', { status: 'passed' });
    assert.equal(
      (await post(`/alerts/rules/${id}/mute`, { minutes: '60' }, VIEWER)).statusCode,
      403,
    );
  });

  it('reminds while unacknowledged, and stops once someone acknowledges', async () => {
    calls.length = 0;
    await ctx.db.query(`UPDATE alert_rules SET enabled = false WHERE name <> 'pd-rule'`);
    await post('/alerts/rules', {
      name: 'remind',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: await chan('hook'),
      renotify_minutes: '10',
    });
    await runCheck(ctx, 'site', { status: 'failed', error: 'x' });
    const hook = () => calls.filter((c) => c.url.includes('hooks.test'));
    assert.equal(hook().length, 1);
    await runCheck(ctx, 'site', { status: 'failed', error: 'x' });
    assert.equal(await remind(), 0, 'not yet due');
    assert.equal(hook().length, 1);
    await ctx.db.query(
      `UPDATE alert_state SET since = now() - interval '12 minutes', last_notified = now() - interval '11 minutes' WHERE state = 'firing'`,
    );
    assert.equal(await remind(), 1, 'by the clock: no new result is needed');
    assert.equal(hook().length, 2);
    assert.equal(hook()[1].body.reminder, true);
    assert.match(
      hook()[1].body.message,
      /^\[STILL FIRING\] remind: Site from local: failed\. It has lasted 12 min so far\. X\. http:\/\/cp\.test\/alerts\/state\//,
    );
    assert.equal(await remind(), 0, 'and not again before the next one is due');
    const f = (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/alerts', headers: api }))
      .json()
      .firing.find((x: any) => x.rule === 'remind');
    assert.equal(
      (
        await post('/alerts/ack', {
          rule_id: f.rule_id,
          check_id: f.check_id,
          agent_id: f.agent_id,
        })
      ).statusCode,
      302,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/org/alerts/ack',
          headers: api,
          payload: f,
        })
      ).statusCode,
      404,
      'already acknowledged',
    );
    await ctx.db.query(
      `UPDATE alert_state SET last_notified = now() - interval '2 hours', reminded_at = NULL WHERE state = 'firing'`,
    );
    assert.equal(await remind(), 0, 'acknowledged: no more reminders');
    assert.equal(hook().length, 2);
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body,
      /acknowledged by admin/,
    );
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM alert_events WHERE state = 'ack'`))
        .rows[0].n,
      1,
    );
    await runCheck(ctx, 'site', { status: 'passed' });
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM alert_state WHERE acked_at IS NOT NULL`))
        .rows[0].n,
      0,
      'cleared on recovery',
    );
  });

  it('escalates once to a second channel when nobody acknowledges, and not when someone does', async () => {
    calls.length = 0;
    await ctx.db.query(`UPDATE alert_rules SET enabled = false WHERE name <> 'esc'`);
    assert.match(
      (
        await post('/alerts/rules', {
          name: 'bad-esc',
          check_id: '',
          kind: 'consecutive_failures',
          threshold: '0',
          consecutive: '1',
          channel_id: await chan('hook'),
          escalate_after_minutes: '30',
        })
      ).body,
      /pick a channel/,
    );
    await post('/alerts/rules', {
      name: 'esc',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: await chan('hook'),
      escalate_channel_id: await chan('teams'),
      escalate_after_minutes: '30',
    });
    await runCheck(ctx, 'site', { status: 'failed', error: 'x' });
    const hook = () => calls.filter((c) => c.url.includes('hooks.test'));
    const teams = () => calls.filter((c) => c.url.includes('outlook'));
    assert.equal(teams().length, 0);
    assert.equal(await remind(), 0, 'not due yet');
    await ctx.db.query(
      `UPDATE alert_state SET since = now() - interval '31 minutes' WHERE state = 'firing'`,
    );
    assert.equal(await remind(), 1);
    assert.equal(teams().length, 1);
    assert.match(
      teams()[0].body.text,
      /^\\\[ESCALATED\\\] esc: Site from local\. It has been firing for 31 min and nobody has acknowledged it\./,
    );
    assert.equal(await remind(), 0, 'only once');
    assert.equal(hook().length, 1, 'the first channel does not hear of it');
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM alert_events WHERE state = 'escalated'`))
        .rows[0].n,
      1,
    );
    await runCheck(ctx, 'site', { status: 'passed' });
    assert.equal(teams().length, 2, 'who was called in also hears that it is over');
    assert.match(
      teams()[1].body.text,
      /^\\\[RESOLVED\\\] esc: Site from local\. It lasted 31 min\./,
    );
    // acknowledged in time: no escalation
    await runCheck(ctx, 'site', { status: 'failed', error: 'x' });
    const f = (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/alerts', headers: api }))
      .json()
      .firing.find((x: any) => x.rule === 'esc');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/alerts/ack',
      headers: api,
      payload: f,
    });
    await ctx.db.query(
      `UPDATE alert_state SET since = now() - interval '31 minutes' WHERE state = 'firing'`,
    );
    assert.equal(await remind(), 0, 'acknowledged: no second escalation');
    assert.equal(teams().length, 2);
  });
});

describe('alert rules against a baseline', () => {
  let ctx: TestCtx;
  let calls: { url: string; body: any }[];
  let checkId: string;
  let agentId: string;
  let api: Record<string, string>;
  const post = (url: string, payload: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...ADMIN, ...form }, payload: enc(payload) });
  before(async () => {
    calls = [];
    ctx = await makeApp({}, async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200 };
    });
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'bl', $1, 'admin', 'test')`,
      [sha256('cs_bl')],
    );
    api = { authorization: 'Bearer cs_bl' };
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site'`)).rows[0].id;
    agentId = (await ctx.db.query(`SELECT id FROM agents LIMIT 1`)).rows[0].id;
    await post('/alerts/channels', { name: 'hook', kind: 'webhook', url: 'https://hooks.test/bl' });
  });
  after(async () => {
    await ctx.close();
  });
  const history = (n: number) =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms) SELECT 'job-b' || i, 'r', now() - interval '3 hours' - make_interval(mins => i * 20), $1, (SELECT org_id FROM checks WHERE id = $1), $2, 'local', 'site', 'passed', $3 + (i * 7) % 21 FROM generate_series(1, $4) i`,
      [checkId, agentId, 100, n],
    );

  it('learns what is normal, with a spread, and says nothing until it has enough history', async () => {
    assert.equal(await baselineFor(ctx.db, checkId, agentId), null);
    await history(60);
    const b = (await baselineFor(ctx.db, checkId, agentId))!;
    assert.ok(
      b && b.n === 60 && b.median >= 100 && b.median <= 121 && b.mad > 0 && b.mad < 15,
      JSON.stringify(b),
    );
    assert.equal(b.basis, 'the last 14 days', 'the same hour of the week has too little history');
    assert.ok(anomalyLimit(b, 4) > b.median * 1.3 && anomalyLimit(b, 2) < anomalyLimit(b, 8));
    const j = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/checks/${checkId}/baseline`,
        headers: api,
      })
    ).json();
    assert.equal(j.agents[0].baseline.runs, 60);
    assert.ok(j.agents[0].baseline.usual_limit_ms > j.agents[0].baseline.median_ms);
  });

  it('fires when runs are far outside the usual range, not for a slightly slow run, and resolves', async () => {
    assert.match(
      String(
        (
          await post('/alerts/rules', {
            name: 'bad',
            check_id: '',
            kind: 'duration_anomaly',
            threshold: '50',
            consecutive: '2',
            channel_id: '',
          })
        ).body,
      ),
      /Sensitivity/,
    );
    await post('/alerts/rules', {
      name: 'Unusually slow',
      check_id: '',
      kind: 'duration_anomaly',
      threshold: '4',
      consecutive: '2',
      channel_id: (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id,
    });
    assert.match(
      (await ctx.app.inject({ method: 'GET', url: '/alerts', headers: ADMIN })).body,
      /slower than usual \(sensitivity 4\)/,
    );
    await runCheck(ctx, 'site', { duration_ms: 130 });
    await runCheck(ctx, 'site', { duration_ms: 135 });
    assert.equal(calls.length, 0, 'a little slower is normal variation');
    await runCheck(ctx, 'site', { duration_ms: 900 });
    assert.equal(calls.length, 0, 'one slow run is not enough');
    await runCheck(ctx, 'site', { duration_ms: 950 });
    assert.equal(calls.length, 1);
    assert.match(
      calls[0].body.message,
      /^\[FIRING\] Unusually slow: Site from local: slower than usual for 2 runs in a row \(now 950 ms; about 1\d\d ms is normal\)\./,
    );
    await runCheck(ctx, 'site', { duration_ms: 110 });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.state, 'ok');
  });

  it('a failed run is not "slow", and a rule with no baseline stays quiet', async () => {
    calls.length = 0;
    await runCheck(ctx, 'site', { status: 'failed', error: 'x', duration_ms: 9000 });
    await runCheck(ctx, 'site', { status: 'failed', error: 'x', duration_ms: 9000 });
    assert.equal(calls.length, 0);
    await ctx.db.query(`DELETE FROM runs WHERE uid LIKE 'job-b%'`);
    await runCheck(ctx, 'site', { duration_ms: 5000 });
    await runCheck(ctx, 'site', { duration_ms: 5000 });
    assert.equal(calls.length, 0, 'nothing to compare with yet');
  });
});
