import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, done, enc, form, makeApp, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';
import {
  breaches,
  conditionText,
  describeQuery,
  measureAlertTick,
  MeasureAlertError,
  readAlert,
} from '../src/measurealerts';

describe('alerts on a measure or a network', () => {
  let ctx: TestCtx;
  let org = '';
  let ids: Record<string, string> = {};
  let hq = '';
  let tokyo = '';
  let channel = '';
  const sent: Array<{ url: string; body: string }> = [];
  const fetchStub = async (url: string, init?: { body?: unknown }) => {
    sent.push({ url, body: String(init?.body ?? '') });
    return new Response('ok', { status: 200 });
  };
  const get = (url: string, h = ADMIN) => ctx.app.inject({ method: 'GET', url, headers: h });
  const post = (url: string, payload: Record<string, string>, h = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...h, ...form }, payload: enc(payload) });
  let n = 0;
  const run = (
    check: string,
    agent: string,
    ms: number,
    minsAgo = 1,
    status = 'passed',
    problemHop: number | null = null,
  ) =>
    ctx.db
      .query(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, test_id, agent_id, agent_uuid, status, duration_ms, problem_hop)
       VALUES ($1, $1, now() - make_interval(mins => $2), $3, $4, 'x', 'x', $5, $6, $7, $8)`,
        [`ma-${++n}`, minsAgo, check, org, agent, status, ms, problemHop],
      )
      .then(() => `ma-${n}`);
  const tick = () =>
    done(
      measureAlertTick(
        { db: ctx.db, cfg: ctx.cfg, fetch: fetchStub },
        new Date(Date.now() + ++clock * 60_000),
      ),
    );
  let clock = 0;

  before(async () => {
    ctx = await makeApp({ publicUrl: 'https://mon.example' }, fetchStub as never);
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop' });
    await addCheckVia(ctx, { name: 'Wiki', slug: 'wiki' });
    await addCheckVia(ctx, { name: 'Mail', slug: 'mail' });
    org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    ids = Object.fromEntries(
      (await ctx.db.query(`SELECT slug, id FROM checks`)).rows.map((r) => [r.slug, r.id]),
    );
    hq = (
      await ctx.db.query(`SELECT id FROM agents WHERE org_id = $1 AND NOT system LIMIT 1`, [org])
    ).rows[0].id;
    await ctx.db.query(`UPDATE agents SET site = 'London' WHERE id = $1`, [hq]);
    tokyo = (
      await ctx.db.query(
        `INSERT INTO agents (name, token_hash, org_id, site, last_seen) VALUES ('tokyo-1', $2, $1, 'Tokyo', now()) RETURNING id`,
        [org, sha256('syn_ma_tokyo')],
      )
    ).rows[0].id;
    channel = (
      await ctx.db.query(
        `INSERT INTO alert_channels (org_id, name, kind, url) VALUES ($1, 'ops hook', 'webhook', 'https://hooks.example/ops') RETURNING id`,
        [org],
      )
    ).rows[0].id;
  });
  after(() => ctx.close());

  it('reads a form: a question without its time, a limit, a period; and says what it watches', () => {
    const v = readAlert({
      name: 'Slow sites',
      query: 'measure=duration&stat=p95&by=site&range=24h&check=shop',
      threshold: '500',
      window_minutes: '15',
      channel_id: '',
    });
    assert.equal(v.kind, 'measure');
    assert.match(v.query, /^measure=duration&stat=p95&by=site&check=shop$/);
    assert.equal(describeQuery(v.query), 'Run time, 95th percentile, per site, only check shop');
    assert.equal(
      conditionText(v),
      'Run time, 95th percentile, per site, only check shop above 500 ms over the last 15 minutes',
    );
    assert.throws(() => readAlert({ name: '', threshold: '1' }), MeasureAlertError);
    assert.throws(() => readAlert({ name: 'x', threshold: '' }), /Give a limit/);
    assert.throws(
      () => readAlert({ name: 'x', threshold: '1', query: 'measure=nope' }),
      /unknown measure/,
    );
    assert.throws(
      () => readAlert({ name: 'x', threshold: '1', window_minutes: '7' }),
      /Pick a period/,
    );
    const net = readAlert({
      name: 'Provider',
      kind: 'network',
      asn: 'AS3356',
      threshold: ['', '2'],
    });
    assert.equal(net.asn, 3356);
    assert.equal(
      net.threshold,
      2,
      'without the script both limit boxes arrive; the network one is the last',
    );
    assert.equal(
      conditionText(net, 'Level3'),
      'Loss starts at Level3 (AS3356) on 2 checks or more within 15 minutes',
    );
    assert.equal(breaches({ kind: 'measure', op: 'below', threshold: 99 }, 98.5), true);
    assert.equal(breaches({ kind: 'network', op: 'above', threshold: 2 }, 2), true);
  });

  it('Explore offers it, the form shows the question and what it reads now, and saving lists it on the Alerts page', async () => {
    for (let i = 0; i < 5; i++) {
      await run(ids.shop, hq, 100);
      await run(ids.shop, tokyo, 900);
    }
    const ex = (await get('/explore?measure=duration&stat=p95&by=site&range=1h')).body;
    assert.match(
      ex,
      /href="\/alerts\/measures\/new\?query=measure%3Dduration%26stat%3Dp95%26by%3Dsite/,
    );
    assert.ok(
      !/Alert on this/.test((await get('/explore?measure=duration', VIEWER)).body),
      'a viewer may not add alerts',
    );
    const page = await get(
      '/alerts/measures/new?query=' +
        encodeURIComponent('measure=duration&stat=p95&by=site&range=1h'),
    );
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<b>Run time, 95th percentile, per site<\/b>/);
    assert.match(page.body, /Over the last hour it read Tokyo 900 ms, London 100 ms/);
    assert.match(page.body, /each group is judged on its own/);
    assert.equal((await get('/alerts/measures/new', VIEWER)).statusCode, 403);
    const bad = await post('/alerts/measures', {
      name: 'Slow sites',
      kind: 'measure',
      query: 'measure=duration&stat=p95&by=site',
      threshold: '',
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /Give a limit/);
    assert.match(bad.body, /value="Slow sites"/, 'what was typed stays');
    const ok = await post('/alerts/measures', {
      name: 'Slow sites',
      kind: 'measure',
      query: 'measure=duration&stat=p95&by=site',
      op: 'above',
      threshold: '500',
      window_minutes: '15',
      min_samples: '3',
      severity: 'critical',
      channel_id: channel,
      enabled: 'on',
    });
    assert.equal(ok.statusCode, 302);
    const dup = await post('/alerts/measures', {
      name: 'slow sites',
      kind: 'measure',
      query: 'measure=runs',
      threshold: '1',
    });
    assert.match(dup.body, /already an alert called/);
    const alerts = (await get('/alerts')).body;
    assert.match(alerts, /Alerts on a measure or a network <span class="mut">1<\/span>/);
    assert.match(
      alerts,
      /Run time, 95th percentile, per site above 500 ms over the last 15 minutes/,
    );
    const audit = await ctx.db.query(
      `SELECT action FROM audit_log WHERE action LIKE 'measure_alert.%'`,
    );
    assert.deepEqual(
      audit.rows.map((r) => r.action),
      ['measure_alert.create'],
    );
  });

  it('fires once per group that goes over, tells the channel, and tells again when it comes back', async () => {
    sent.length = 0;
    assert.equal(await tick(), 1, 'Tokyo is over, London is not');
    assert.equal(sent.length, 1);
    assert.match(sent[0].url, /hooks\.example\/ops/);
    assert.match(sent[0].body, /\[FIRING\] Slow sites: Tokyo 900 ms/);
    assert.match(
      sent[0].body,
      /https:\/\/mon\.example\/explore\?measure=duration&stat=p95&by=site&range=1h/,
    );
    const state = await ctx.db.query(`SELECT key, value FROM measure_alert_state`);
    assert.deepEqual(state.rows, [{ key: 'Tokyo', value: 900 }]);
    assert.equal(await tick(), 0, 'still over: nothing new to say');
    assert.equal(sent.length, 1);
    const alerts = (await get('/alerts')).body;
    assert.match(alerts, /1 alert on a measure or a network firing/);
    assert.match(alerts, /<b>Firing<\/b> for Tokyo 900 ms/);
    // Tokyo recovers: its slow runs leave the window and fast ones arrive
    await ctx.db.query(`DELETE FROM runs WHERE agent_uuid = $1`, [tokyo]);
    for (let i = 0; i < 5; i++) await run(ids.shop, tokyo, 120);
    assert.equal(await tick(), 1);
    assert.match(sent[1].body, /\[RESOLVED\] Slow sites: Tokyo 120 ms, back within the limit/);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM measure_alert_state`)).rows[0].n,
      0,
    );
    const ev = await ctx.db.query(
      `SELECT state, agent_name, delivered FROM alert_events WHERE rule_name = 'Slow sites' ORDER BY id`,
    );
    assert.deepEqual(ev.rows, [
      { state: 'firing', agent_name: 'Tokyo', delivered: true },
      { state: 'ok', agent_name: 'Tokyo', delivered: true },
    ]);
  });

  it('does not judge a group on too few samples, and records a question that can no longer be read', async () => {
    const id = (await ctx.db.query(`SELECT id FROM measure_alerts WHERE name = 'Slow sites'`))
      .rows[0].id;
    await ctx.db.query(`UPDATE measure_alerts SET min_samples = 50 WHERE id = $1`, [id]);
    await ctx.db.query(`DELETE FROM runs WHERE agent_uuid = $1`, [tokyo]);
    for (let i = 0; i < 5; i++) await run(ids.shop, tokyo, 5000);
    sent.length = 0;
    assert.equal(await tick(), 0, 'five runs are not enough to judge');
    await ctx.db.query(
      `UPDATE measure_alerts SET min_samples = 3, query = 'measure=gone' WHERE id = $1`,
      [id],
    );
    assert.equal(await tick(), 0);
    const a = (await ctx.db.query(`SELECT last_error FROM measure_alerts WHERE id = $1`, [id]))
      .rows[0];
    assert.match(a.last_error, /unknown measure/);
    assert.match((await get('/alerts')).body, /Could not read: unknown measure/);
    await ctx.db.query(`UPDATE measure_alerts SET enabled = false WHERE id = $1`, [id]);
  });

  it('a network alert fires when loss starts at one network on several checks, and the network page offers it', async () => {
    const hop = async (uid: string, asn: number, org2: string) => {
      await ctx.db.query(
        `INSERT INTO hops (run_uid, hop, ip, asn, org, loss_pct, sent, org_id, ts) VALUES ($1, 1, '10.0.0.1', 64500, 'Our ISP', 0, 10, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [uid],
      );
      await ctx.db.query(
        `INSERT INTO hops (run_uid, hop, ip, asn, org, loss_pct, sent, org_id, ts) VALUES ($1, 2, '203.0.113.1', $2, $3, 40, 10, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        [uid, asn, org2],
      );
    };
    // loss starts at hop 2 (AS3356) on the shop and the wiki; the mail check passes through it cleanly
    await hop(await run(ids.shop, hq, 300, 2, 'failed', 2), 3356, 'Level3');
    await hop(await run(ids.wiki, hq, 300, 2, 'failed', 2), 3356, 'Level3');
    await hop(await run(ids.mail, hq, 300, 2, 'passed', null), 3356, 'Level3');
    const np = (await get('/networks/3356')).body;
    assert.match(
      np,
      /href="\/alerts\/measures\/new\?kind=network&amp;asn=3356">Alert when loss starts here/,
    );
    const form1 = (await get('/alerts/measures/new?kind=network&asn=3356')).body;
    assert.match(form1, /name="asn"[^>]*value="3356"/);
    assert.match(form1, /<div class="hint">Level3<\/div>/);
    const saved = await post('/alerts/measures', {
      name: 'Provider loss',
      kind: 'network',
      asn: '',
      threshold: '2',
      window_minutes: '15',
      channel_id: channel,
      enabled: 'on',
    });
    assert.equal(saved.statusCode, 302);
    sent.length = 0;
    assert.equal(await tick(), 1);
    assert.equal(sent.length, 1);
    assert.match(sent[0].body, /\[WARNING\] Provider loss: Level3 \(AS3356\) on 2 checks/);
    assert.match(sent[0].body, /https:\/\/mon\.example\/networks\/3356/);
    const st = await ctx.db.query(`SELECT key, label, value FROM measure_alert_state`);
    assert.deepEqual(st.rows, [{ key: '3356', label: 'Level3', value: 2 }]);
    // three checks needed: it was two, so it comes back without a new run
    const id = (await ctx.db.query(`SELECT id FROM measure_alerts WHERE name = 'Provider loss'`))
      .rows[0].id;
    const edit = (await get(`/alerts/measures/${id}`)).body;
    assert.match(edit, /Delete alert/);
    await post(`/alerts/measures/${id}`, {
      name: 'Provider loss',
      kind: 'network',
      asn: '3356',
      threshold: '3',
      window_minutes: '15',
      enabled: 'on',
    });
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM measure_alert_state`)).rows[0].n,
      0,
      'a changed condition starts again',
    );
    sent.length = 0;
    assert.equal(await tick(), 0);
    assert.equal(sent.length, 0);
  });

  it('only this team, and a delete removes it', async () => {
    const id = (await ctx.db.query(`SELECT id FROM measure_alerts WHERE name = 'Provider loss'`))
      .rows[0].id;
    const other = (
      await ctx.db.query(`INSERT INTO orgs (name, slug) VALUES ('Other', 'other-ma') RETURNING id`)
    ).rows[0].id;
    const elsewhere = await ctx.db.query(
      `INSERT INTO measure_alerts (org_id, name, kind, threshold) VALUES ($1, 'Theirs', 'network', 1) RETURNING id`,
      [other],
    );
    assert.equal(
      (await get(`/alerts/measures/${elsewhere.rows[0].id}`)).statusCode,
      302,
      'another team’s alert is not shown',
    );
    await post(`/alerts/measures/${elsewhere.rows[0].id}/delete`, {});
    assert.equal(
      (
        await ctx.db.query(`SELECT count(*)::int AS n FROM measure_alerts WHERE org_id = $1`, [
          other,
        ])
      ).rows[0].n,
      1,
    );
    const del = await post(`/alerts/measures/${id}/delete`, {});
    assert.equal(del.statusCode, 302);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM measure_alerts WHERE id = $1`, [id]))
        .rows[0].n,
      0,
    );
  });
});
