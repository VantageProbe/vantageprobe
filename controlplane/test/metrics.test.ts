import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { sha256 } from '../src/auth';

describe('metrics and extra API', () => {
  let ctx: TestCtx;
  let admin: Record<string, string>, viewer: Record<string, string>, other: Record<string, string>;
  let checkId: string;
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
  const tok = async (org: string, role: string) => {
    const t = `cs_m_${org}_${role}`;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = $1), $2, $3, $4, 't') ON CONFLICT DO NOTHING`,
      [org, `n-${role}`, sha256(t), role],
    );
    return { authorization: `Bearer ${t}` };
  };
  const api = (method: string, url: string, headers: Record<string, string>, payload?: unknown) =>
    ctx.app.inject({
      method: method as 'GET',
      url: `/api/v1/org${url}`,
      headers,
      payload: payload as object,
    });
  before(async () => {
    ctx = await makeApp({ metricsToken: 'metrics-token-0123456789', publicUrl: 'http://cp.test' });
    await addCheckVia(ctx, { name: 'Site "A"', slug: 'site-a', group_name: 'web' });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'site-a'`)).rows[0].id;
    await post('/alerts/channels', { name: 'hook', kind: 'webhook', url: 'https://h.test/x' });
    await post('/alerts/rules', {
      name: 'down',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id,
    });
    await runCheck(ctx, 'site-a');
    await runCheck(ctx, 'site-a', { status: 'failed', error: 'boom', duration_ms: 900 });
    await post('/settings/orgs', { name: 'Other' });
    admin = await tok('main', 'admin');
    viewer = await tok('main', 'viewer');
    other = await tok('other', 'admin');
    await ctx.db.query(
      `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('theirs', 'Theirs', 'http', 'https://t.test', 60, (SELECT id FROM orgs WHERE slug = 'other'))`,
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('counts runs and spreads their times over histogram buckets, per phase too', async () => {
    const r = await api('GET', '/metrics', viewer);
    const l = 'team="main",check="site-a",type="http",group="web",agent="local",site="hq"';
    assert.match(r.body, /# TYPE vantageprobe_check_runs_total counter/);
    assert.ok(r.body.includes(`vantageprobe_check_runs_total{${l}} 2`), r.body);
    assert.ok(r.body.includes(`vantageprobe_check_failures_total{${l}} 1`));
    assert.match(r.body, /# TYPE vantageprobe_check_run_duration_seconds histogram/);
    // 200 ms and 900 ms: one at or under 0.25 s, both at or under 1 s, cumulative
    assert.ok(r.body.includes(`vantageprobe_check_run_duration_seconds_bucket{${l},le="0.1"} 0`));
    assert.ok(r.body.includes(`vantageprobe_check_run_duration_seconds_bucket{${l},le="0.25"} 1`));
    assert.ok(r.body.includes(`vantageprobe_check_run_duration_seconds_bucket{${l},le="1"} 2`));
    assert.ok(r.body.includes(`vantageprobe_check_run_duration_seconds_bucket{${l},le="+Inf"} 2`));
    assert.ok(r.body.includes(`vantageprobe_check_run_duration_seconds_sum{${l}} 1.1`));
    assert.ok(r.body.includes(`vantageprobe_check_run_duration_seconds_count{${l}} 2`));
    // descriptions to join on
    assert.match(
      r.body,
      /vantageprobe_check_info\{team="main",check="site-a",name="Site \\"A\\"",type="http",group="web",tags="",environment=""\} 1/,
    );
    assert.match(r.body, /vantageprobe_agent_info\{team="main",agent="local",site="hq",[^}]*\} 1/);
  });

  it('keeps phase histograms, and leaves out step names a check does not standardise', async () => {
    await addCheckVia(ctx, { name: 'Phased', slug: 'phased' });
    await runCheck(ctx, 'phased', {
      duration_ms: 120,
      steps: { dns: 4, connect: 11, tls: 30, wait: 60, download: 15, 'my own step': 3 },
    });
    const r = await api('GET', '/metrics', viewer);
    const l = 'team="main",check="phased",type="http",group="",agent="local",site="hq"';
    assert.ok(
      r.body.includes(
        `vantageprobe_check_phase_duration_seconds_bucket{${l},phase="dns",le="0.005"} 1`,
      ),
      r.body,
    );
    assert.ok(
      r.body.includes(
        `vantageprobe_check_phase_duration_seconds_bucket{${l},phase="tls",le="0.025"} 0`,
      ),
    );
    assert.ok(
      r.body.includes(
        `vantageprobe_check_phase_duration_seconds_bucket{${l},phase="tls",le="0.05"} 1`,
      ),
    );
    assert.ok(
      r.body.includes(`vantageprobe_check_phase_duration_seconds_sum{${l},phase="wait"} 0.06`),
    );
    assert.ok(!r.body.includes('my own step'));
    const before = (
      await ctx.db.query(
        `SELECT n FROM metric_hist WHERE measure = 'total' AND check_id = (SELECT id FROM checks WHERE slug = 'phased')`,
      )
    ).rows[0].n;
    assert.equal(Number(before), 1);
    await ctx.db.query(
      `DELETE FROM runs WHERE check_id = (SELECT id FROM checks WHERE slug = 'phased')`,
    ); // the tests below count the team's checks and runs
    await ctx.db.query(`DELETE FROM checks WHERE slug = 'phased'`);
  });

  it('exports what real users and employee devices see', async () => {
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    const site = (
      await ctx.db.query(
        `INSERT INTO rum_sites (org_id, name, key, origins) VALUES ($1, 'Shop', 'k-metrics', '{https://shop.test}') RETURNING id`,
        [org],
      )
    ).rows[0].id;
    for (const lcp of [1000, 2000, 3000, 4000, 5000])
      await ctx.db.query(
        `INSERT INTO rum_views (site_id, org_id, ts, page, device, lcp_ms, inp_ms, cls, ttfb_ms, errors) VALUES ($1, $2, now(), '/', 'mobile', $3, 100, 0.1, 300, 1)`,
        [site, org, lcp],
      );
    const dev = (
      await ctx.db.query(
        `INSERT INTO endpoints (org_id, hostname, token_hash, interval_s, last_seen, enabled, group_name) VALUES ($1, 'laptop-7', 'x-metrics', 60, now(), true, 'Sales') RETURNING id`,
        [org],
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO endpoint_samples (endpoint_id, org_id, ts, signal_pct, rssi, gateway_ms, gateway_loss, dns_ms, vpn, cpu, mem) VALUES ($1, $2, now(), 80, -58, 3.5, 0, 12, true, 25, 50)`,
      [dev, org],
    );
    await ctx.db.query(
      `INSERT INTO endpoint_app_minutes (endpoint_id, org_id, domain, ts, requests, errors, pages, ttfb_p50, total_p50) VALUES ($1, $2, 'crm.test', now(), 10, 1, 2, 100, 300), ($1, $2, 'crm.test', now() - interval '1 minute', 30, 0, 2, 200, 500)`,
      [dev, org],
    );
    const r = (await api('GET', '/metrics', viewer)).body;
    const rl = 'team="main",site="Shop",device="mobile"';
    assert.ok(r.includes(`vantageprobe_rum_page_views{${rl},window="1h"} 5`), r);
    assert.ok(r.includes(`vantageprobe_rum_errors{${rl},window="1h"} 5`));
    assert.ok(r.includes(`vantageprobe_rum_lcp_seconds{${rl},quantile="0.75",window="1h"} 4`));
    assert.ok(r.includes(`vantageprobe_rum_cls{${rl},quantile="0.75",window="1h"} 0.1`));
    const dl = 'team="main",device="laptop-7",group="Sales"';
    assert.ok(r.includes(`vantageprobe_device_up{${dl}} 1`));
    assert.ok(r.includes(`vantageprobe_device_wifi_signal_ratio{${dl}} 0.8`));
    assert.ok(r.includes(`vantageprobe_device_gateway_latency_seconds{${dl}} 0.0035`));
    assert.ok(r.includes(`vantageprobe_device_vpn{${dl}} 1`));
    assert.ok(r.includes(`vantageprobe_device_memory_ratio{${dl}} 0.5`));
    assert.ok(r.includes(`vantageprobe_app_requests{team="main",app="crm.test",window="1h"} 40`));
    // (10 × 300 + 30 × 500) / 40 = 450 ms
    assert.ok(
      r.includes(`vantageprobe_app_response_seconds{team="main",app="crm.test",window="1h"} 0.45`),
    );
    // another team sees none of it
    assert.ok(!(await api('GET', '/metrics', other)).body.includes('laptop-7'));
  });

  it('serves Prometheus metrics for one team with a team token', async () => {
    const r = await api('GET', '/metrics', viewer);
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/plain; version=0\.0\.4/);
    assert.match(r.body, /# TYPE vantageprobe_check_up gauge/);
    assert.match(
      r.body,
      /vantageprobe_check_up\{team="main",check="site-a",type="http",group="web",agent="local",site="hq"\} 0/,
      'latest run failed',
    );
    assert.match(r.body, /vantageprobe_check_duration_seconds\{[^}]*\} 0\.9/);
    assert.match(
      r.body,
      /vantageprobe_check_availability_ratio\{team="main",check="site-a",window="24h"\} 0\.5/,
    );
    assert.match(
      r.body,
      /vantageprobe_alert_firing\{team="main",rule="down",check="site-a",agent="local"\} 1/,
    );
    assert.match(r.body, /vantageprobe_agent_up\{team="main",agent="local",site="hq"\} /);
    assert.ok(!r.body.includes('theirs'), "another team's checks are not in it");
    assert.ok(!(await api('GET', '/metrics', other)).body.includes('site-a'));
    assert.equal((await api('GET', '/metrics', {})).statusCode, 401);
  });
  it('reports the newest run of each check and agent, and leaves out disabled agents and checks', async () => {
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    const ag = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, last_seen, org_id) VALUES ('second', 'dc2', 'h-second', now(), $1) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    const run = (uid: string, status: string, ageSec: number) =>
      ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, status, org_id, duration_ms)
         VALUES ($1, $1, now() - make_interval(secs => $2), $3, $4, 'second', 'dc2', 'x', $5, $6, 120)`,
        [uid, ageSec, checkId, ag, status, org],
      );
    try {
      await run('mx-new', 'passed', 10);
      await run('mx-old', 'failed', 100); // older: must not win
      const up = async () =>
        (await ctx.app.inject({ method: 'GET', url: '/api/v1/org/metrics', headers: admin })).body;
      const mine = /vantageprobe_check_up\{[^}]*agent="second"[^}]*\} (\d)/;
      assert.equal(mine.exec(await up())?.[1], '1');
      await ctx.db.query(`UPDATE agents SET enabled = false WHERE id = $1`, [ag]);
      assert.equal(mine.exec(await up()), null, 'a disabled agent is not reported');
      await ctx.db.query(`UPDATE agents SET enabled = true WHERE id = $1`, [ag]);
      await ctx.db.query(`UPDATE checks SET enabled = false WHERE id = $1`, [checkId]);
      assert.equal(mine.exec(await up()), null, 'a disabled check is not reported');
    } finally {
      await ctx.db.query(`UPDATE checks SET enabled = true WHERE id = $1`, [checkId]);
      await ctx.db.query(`DELETE FROM runs WHERE uid IN ('mx-new', 'mx-old')`);
      await ctx.db.query(`DELETE FROM agents WHERE id = $1`, [ag]);
    }
  });

  it('serves every team on /metrics only with METRICS_TOKEN, and is off without one', async () => {
    const get = (h: Record<string, string>) =>
      ctx.app.inject({ method: 'GET', url: '/metrics', headers: h });
    assert.equal((await get({})).statusCode, 401);
    assert.equal((await get({ authorization: 'Bearer wrong-token-0123456789' })).statusCode, 401);
    assert.equal((await get(admin)).statusCode, 401, 'a team token is not the metrics token');
    const ok = await get({ authorization: 'Bearer metrics-token-0123456789' });
    assert.equal(ok.statusCode, 200);
    assert.match(ok.body, /team="main"/);
    assert.match(ok.body, /theirs/);
  });
  it('escapes label values', async () => {
    await ctx.db.query(`UPDATE checks SET slug = 'q' WHERE id = $1`, [checkId]);
    await ctx.db.query(`UPDATE agents SET name = 'a"b\\c' WHERE name = 'local'`);
    const body = (await api('GET', '/metrics', admin)).body;
    assert.match(body, /agent="a\\"b\\\\c"/);
    await ctx.db.query(`UPDATE agents SET name = 'local'`);
    await ctx.db.query(`UPDATE checks SET slug = 'site-a' WHERE id = $1`, [checkId]);
  });
  it('summarises the team', async () => {
    const s = (await api('GET', '/summary', viewer)).json();
    assert.equal(s.team, 'main');
    assert.equal(s.checks.total, 1);
    assert.equal(s.alerts_firing, 1);
    assert.equal(s.last_24h.runs, 2);
    assert.equal(s.last_24h.availability, 50);
    assert.equal((await api('GET', '/summary', other)).json().checks.total, 1);
  });
  it('lists alerts, check stats and the SLA', async () => {
    const a = (await api('GET', '/alerts', viewer)).json();
    assert.equal(a.firing.length, 1);
    assert.equal(a.firing[0].rule, 'down');
    assert.equal(a.events[0].state, 'firing');
    const st = (await api('GET', `/checks/${checkId}/stats?window=7d`, viewer)).json();
    assert.equal(st.overall.runs, 2);
    assert.equal(st.overall.availability, 50);
    assert.equal(st.by_site.hq.runs, 2);
    assert.equal((await api('GET', `/checks/${checkId}/stats?window=1y`, viewer)).statusCode, 400);
    const month = new Date().toISOString().slice(0, 7);
    const sla = (await api('GET', `/sla?month=${month}&target=99.9`, viewer)).json();
    assert.equal(sla.checks.length, 1);
    assert.equal(sla.checks[0].availability, 50);
    assert.equal(sla.checks[0].met, false);
    assert.equal((await api('GET', '/sla', viewer)).statusCode, 400);
    assert.equal(
      (await api('GET', '/sla?from=2020-01-01&to=2030-01-01', viewer)).statusCode,
      400,
      'range capped at a year',
    );
    assert.equal((await api('GET', `/sla?month=${month}&target=500`, viewer)).statusCode, 400);
    assert.equal(
      (await api('GET', `/checks/${checkId}/stats`, other)).statusCode,
      404,
      'not their check',
    );
  });
  it('opens and ends maintenance windows, which hold runs out of the numbers', async () => {
    assert.equal(
      (await api('POST', '/maintenance', viewer, { name: 'x', minutes: 30 })).statusCode,
      403,
    );
    assert.equal(
      (await api('POST', '/maintenance', admin, { name: 'x', minutes: 1 })).statusCode,
      400,
    );
    assert.equal(
      (
        await api('POST', '/maintenance', admin, {
          name: 'x',
          minutes: 30,
          check: '00000000-0000-4000-8000-000000000000',
        })
      ).statusCode,
      400,
    );
    const r = await api('POST', '/maintenance', admin, {
      name: 'Deploy 42',
      minutes: 30,
      check: checkId,
    });
    assert.equal(r.statusCode, 201);
    const id = r.json().id;
    const list = (await api('GET', '/maintenance', viewer)).json().windows;
    assert.equal(list[0].name, 'Deploy 42');
    assert.equal(list[0].active, true);
    assert.equal(list[0].check, 'site-a');
    assert.deepEqual((await api('GET', '/maintenance', other)).json().windows, []);
    assert.equal((await api('POST', `/maintenance/${id}/end`, other)).statusCode, 404);
    assert.equal((await api('POST', `/maintenance/${id}/end`, admin)).statusCode, 200);
    assert.equal(
      (await api('POST', `/maintenance/${id}/end`, admin)).statusCode,
      404,
      'already over',
    );
  });
  it('lists status pages with their URLs', async () => {
    await post('/status-pages', { title: 'Acme', slug: 'acme' });
    const p = (await api('GET', '/status-pages', viewer)).json().pages;
    assert.equal(p[0].url, 'http://cp.test/status/acme');
    assert.equal(p[0].published, false);
    assert.deepEqual((await api('GET', '/status-pages', other)).json().pages, []);
  });
  it('describes itself as OpenAPI without needing a token, and every path it lists exists', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    assert.equal(r.statusCode, 200);
    const spec = r.json();
    assert.equal(spec.openapi, '3.0.3');
    assert.ok(spec.paths['/api/v1/org/sla'] && spec.paths['/api/v1/org/metrics']);
    for (const path of Object.keys(spec.paths)) {
      const url = path.replace('{id}', checkId).replace('{name}', 'X');
      for (const method of Object.keys(spec.paths[path]).filter((m) => m !== 'parameters')) {
        const res = await ctx.app.inject({
          method: method.toUpperCase() as 'GET',
          url,
          headers: {},
        });
        assert.equal(
          res.statusCode,
          401,
          `${method} ${path} should exist and demand a token (got ${res.statusCode})`,
        );
      }
    }
  });
  it('has no all-teams endpoint without METRICS_TOKEN', async () => {
    // last on purpose: a second app resets the shared test database
    const off = await makeApp();
    try {
      assert.equal((await off.app.inject({ method: 'GET', url: '/metrics' })).statusCode, 404);
    } finally {
      await off.close();
    }
  });
});
