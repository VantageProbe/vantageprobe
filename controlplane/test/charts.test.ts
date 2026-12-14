import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { ADMIN, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { niceScale, overlayBands } from '../src/charts';
import { checkOverview } from '../src/chartdata';
import { assertHas } from './dom';

const specOf = (html: string, cls: string) => {
  const m = new RegExp(`<div class="${cls}[^"]*" data-spec="([^"]*)"`).exec(html);
  assert.ok(m, `no .${cls} on the page`);
  return JSON.parse(
    m![1]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'),
  );
};
const H = 3600_000;

describe('interactive charts and waterfall', () => {
  let ctx: TestCtx;
  let checkId: string;
  let orgId: string;
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      type: 'browser',
      cfg_spec: 'a.spec.ts',
      interval_seconds: '600',
    });
    checkId = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    orgId = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'main'`)).rows[0].id;
    const agent = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    for (let i = 0; i < 12; i++) {
      const uid = `job-${900 + i}`;
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, target, status, duration_ms)
        VALUES ($1,$1, now() - make_interval(mins => $2), $3,$4,'local','hq','checkout','Checkout','https://x.test',$5,$6)`,
        [uid, (12 - i) * 10, checkId, agent, i === 5 ? 'failed' : 'passed', 1000 + i * 10],
      );
    }
    await ctx.db
      .query(`INSERT INTO run_requests (run_uid, seq, step, url, domain, provider, method, status, resource_type, start_ms, dns_ms, connect_ms, ssl_ms, wait_ms, receive_ms, total_ms, bytes, org_id, ts)
      VALUES ('job-911',0,'s','https://x.test/a?q="<script>alert(1)</script>"','x.test','Origin','GET',200,'script',0,5,10,8,90,20,133,2048, (SELECT org_id FROM runs WHERE uid = 'job-911'), (SELECT ts FROM runs WHERE uid = 'job-911')),
             ('job-911',1,'s','https://cdn.test/b.png','cdn.test','CDN','GET',404,'image',140,0,0,0,50,10,60,10, (SELECT org_id FROM runs WHERE uid = 'job-911'), (SELECT ts FROM runs WHERE uid = 'job-911'))`);
  });
  after(async () => {
    await ctx.close();
  });

  it('serves the scripts, styles and fonts, and the scripts are valid JavaScript', async () => {
    // fonts, styles and scripts hold nothing private, and the sign-in and public status pages need them
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/assets/chart.js' })).statusCode,
      200,
    );
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/assets/app.css' })).statusCode, 200);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/assets/fonts/geist-latin.woff2' })).statusCode,
      200,
    );
    for (const f of ['chart.js', 'waterfall.js', 'shell.js']) {
      const r = await get(`/assets/${f}`);
      assert.equal(r.statusCode, 200);
      assert.match(String(r.headers['content-type']), /javascript/);
      execFileSync(process.execPath, ['--check', path.resolve(__dirname, '..', '..', 'public', f)]); // throws on a syntax error
    }
    assert.equal((await get('/assets/../package.json')).statusCode, 404);
    const page = (await get('/')).body;
    assert.match(page, /\/assets\/chart\.js\?v=/);
    assert.match(page, /\/assets\/waterfall\.js\?v=/);
    assert.match(page, /\/assets\/shell\.js\?v=/);
    assert.match(page, /\/assets\/app\.css\?v=/);
  });

  it('embeds the dashboard chart data, with failures and a static fallback', async () => {
    const body = (await get(`/dashboards?range=24h&check=${checkId}`)).body;
    const spec = specOf(body, 'ichart');
    assert.equal(spec.unit, 'ms');
    assert.equal(spec.check, checkId);
    assert.deepEqual(
      spec.series.map((s: { id: string }) => s.id),
      ['p50', 'p95'],
    );
    assert.ok(spec.series[0].points.length >= 2);
    assert.ok(
      spec.marks.some((m: { n: number }) => m.n === 1),
      'the failed run is a mark',
    );
    assertHas(body, '.ichart svg.chart', undefined, 'the static chart sits inside as the fallback');
  });

  it('draws alert and maintenance periods behind the data, for this team only', async () => {
    await ctx.db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, org_id, ts) VALUES
        ('Checkout down','checkout','local','firing','x',$1, now() - interval '5 hours'), ('Checkout down','checkout','local','ok','x',$1, now() - interval '4 hours'),
        ('Still down','checkout','local','firing','x',$1, now() - interval '30 minutes'),
        ('Elsewhere','other','local','firing','x',$1, now() - interval '3 hours')`,
      [orgId],
    );
    await ctx.db.query(
      `INSERT INTO maintenance_windows (name, check_id, starts_at, ends_at, org_id) VALUES ('Deploy', $1, now() - interval '3 hours', now() - interval '2 hours', $2)`,
      [checkId, orgId],
    );
    const now = new Date();
    const bands = await overlayBands(ctx.db, orgId, checkId, new Date(now.getTime() - 24 * H), now);
    const alerts = bands.filter((b) => b.kind === 'alert');
    assert.deepEqual(
      alerts.map((b) => b.label),
      ['Checkout down', 'Still down'],
      'only this check; labels without the check name',
    );
    assert.ok(
      Math.abs(alerts[0].to - alerts[0].from - H) < 1000,
      'firing until the matching resolved event',
    );
    assert.ok(alerts[1].to >= now.getTime() - 1000, 'an alert that has not resolved runs to now');
    assert.equal(bands.filter((b) => b.kind === 'maint').length, 1);
    const all = await overlayBands(ctx.db, orgId, null, new Date(now.getTime() - 24 * H), now);
    assert.ok(
      all.some((b) => b.label.includes('Elsewhere (other)')),
      'across all checks the check name is added',
    );
    const html = (await get(`/dashboards?range=24h&check=${checkId}`)).body;
    assert.equal(specOf(html, 'ichart').bands.length, 3);
    // another team sees none of it
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/orgs',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Other' }),
    });
    const other = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'other'`)).rows[0].id;
    assert.deepEqual(
      await overlayBands(ctx.db, other, checkId, new Date(now.getTime() - 24 * H), now),
      [],
      'a check of another team yields nothing',
    );
  });

  it('attributes an alert band to the agent that fired it, unless the rule counts agents together', async () => {
    const now = new Date();
    await ctx.db.query(`DELETE FROM alert_events WHERE org_id = $1`, [orgId]);
    await ctx.db.query(
      `INSERT INTO alert_events (rule_name, check_slug, agent_name, state, message, org_id, ts) VALUES
        ('Failing twice','checkout','paris','firing','x',$1, now() - interval '2 hours'),
        ('Failing twice','checkout','tokyo','firing','x',$1, now() - interval '1 hours'),
        ('Failing twice','checkout','tokyo','ok','x',$1, now() - interval '30 minutes')`,
      [orgId],
    );
    const bands = (
      await overlayBands(ctx.db, orgId, checkId, new Date(now.getTime() - 24 * H), now)
    ).filter((b) => b.kind === 'alert');
    assert.equal(bands.length, 2, 'one band for each agent, not one merged band');
    const paris = bands.find((b) => b.agent === 'paris');
    const tokyo = bands.find((b) => b.agent === 'tokyo');
    assert.ok(paris && tokyo);
    assert.ok(paris.to >= now.getTime() - 1000, 'paris is still firing');
    assert.ok(tokyo.to < now.getTime() - 20 * 60_000, 'tokyo resolved on its own');
  });

  it('tells the agents of a check apart on its page: one colour each and who is alerting', async () => {
    const agent = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash) VALUES ('paris','eu','x') RETURNING id`,
      )
    ).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, target, status, duration_ms)
       VALUES ('job-paris','job-paris', now() - interval '1 minute', $1,$2,'paris','eu','checkout','Checkout','https://x.test','failed',900)`,
      [checkId, agent],
    );
    const body = (await get(`/checks/${checkId}`)).body;
    const sw = body.match(/class="aswatch" style="background:var\(--s\d\)"/g) ?? [];
    assert.equal(sw.length, 2, 'each of the two agents has its colour');
    assert.equal(new Set(sw).size, 1 + 1 - 1 + (sw[0] === sw[1] ? 0 : 1), 'colours differ');
    assert.notEqual(sw[0], sw[1]);
    // the page says which agent's run is shown, and that the numbers cover them all
    assert.match(body, /Run shown from/);
    assert.match(
      body,
      /class="runbar-note[^"]*">Below: the run from <b>[^<]+<\/b>\. The numbers and the chart cover all 2 agents/,
    );
    assert.match(body, /Failing on 1 of 2|Latest run, 2 agents/);
    assert.match(body, /\(\d+ runs?, 2 agents\)/);
  });

  it('draws the strip for the whole check: one agent failing neither breaks the line nor hides which agent failed', async () => {
    const ov = (await checkOverview(ctx.db, orgId, checkId, 'total'))!;
    assert.ok(
      ov.fails.length > 0 && ov.fails.every((f) => typeof f[2] === 'string'),
      'a failure names its agent',
    );
    assert.ok(ov.fails.some((f) => f[2] === 'paris'));
    assert.ok(ov.fails.some((f) => f[2] === 'local'));
    assert.deepEqual(Object.keys(ov.hues ?? {}).sort(), ['local', 'paris']);
    assert.ok(
      ov.points.filter((p) => p[1] !== null).length >= 2,
      'the bucket with paris failing still has the other agent’s time',
    );
  });

  it('expands weekly maintenance windows into every occurrence in the range', async () => {
    const start = new Date(Date.now() - 20 * 86400_000);
    start.setUTCMinutes(0, 0, 0);
    await ctx.db.query(
      `INSERT INTO maintenance_windows (name, starts_at, ends_at, weekly, org_id) VALUES ('Sunday patching', $1, $2, true, $3)`,
      [start, new Date(start.getTime() + 2 * H), orgId],
    );
    const bands = (
      await overlayBands(ctx.db, orgId, null, new Date(Date.now() - 15 * 86400_000), new Date())
    ).filter((b) => b.label.startsWith('Sunday'));
    assert.ok(
      bands.length === 2 || bands.length === 3,
      `expected 2-3 weekly occurrences in 15 days, got ${bands.length}`,
    );
    for (const b of bands) assert.equal(b.to - b.from, 2 * H);
    assert.equal(bands[1].from - bands[0].from, 7 * 86400_000);
  });

  it('embeds the waterfall data, escaped, with the domain tables as filters', async () => {
    const body = (await get('/runs/job-911')).body;
    const spec = specOf(body, 'iwf');
    assert.equal(spec.rows.length, 2);
    assert.equal(spec.rows[0].u, 'https://x.test/a?q="<script>alert(1)</script>"');
    assert.deepEqual(spec.rows[0].ph, [5, 10, 8, 90, 20]);
    assert.equal(spec.rows[1].s, 404);
    assert.equal(spec.rows[1].p, 'CDN');
    assert.ok(
      !body.includes('<script>alert(1)</script>'),
      'a hostile URL must not reach the page as markup',
    );
    assertHas(body, '[data-iwf-domain="x.test"]');
    assertHas(body, '[data-iwf-provider="CDN"]');
    assertHas(body, '.iwf table', undefined, 'the plain table is the fallback');
  });

  it('puts bands and run links on the check page charts', async () => {
    const body = (await get(`/checks/${checkId}`)).body;
    const specs = [...body.matchAll(/<div class="ichart" data-spec="([^"]*)"/g)].map((m) =>
      JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')),
    );
    assert.ok(specs.length >= 1);
    assert.ok(
      specs.some((s) => (s.bands ?? []).length > 0),
      'alert and maintenance bands reach the check page',
    );
    assert.ok(
      specs.some((s) => (s.marks ?? []).some((m: { uid?: string }) => m.uid === 'job-905')),
      'a failed run links to itself',
    );
  });
});

describe('the y axis', () => {
  it('falls on round steps, three to five of them, ending as low above the data as it can', () => {
    assert.deepEqual(niceScale(47), { top: 50, ticks: [0, 10, 20, 30, 40, 50] });
    assert.equal(niceScale(410).top, 500, 'not 600: a third of the chart would be empty');
    assert.deepEqual(niceScale(52.5), { top: 60, ticks: [0, 20, 40, 60] });
    assert.deepEqual(niceScale(26_300).ticks, [0, 10_000, 20_000, 30_000]);
    assert.deepEqual(niceScale(0), { top: 10, ticks: [0, 2.5, 5, 7.5, 10] });
    for (const m of [1, 3, 7, 13, 38, 99, 101, 777, 1234, 9999, 48_000]) {
      const { ticks } = niceScale(m);
      const step = ticks[1];
      const mant = step / 10 ** Math.floor(Math.log10(step));
      assert.ok(
        [1, 2, 2.5, 5].some((n) => Math.abs(n - mant) < 1e-9),
        `${m}: step ${step}`,
      );
      for (const [i, t] of ticks.entries()) assert.ok(Math.abs(t - i * step) < 1e-9, `${m}: ${t}`);
    }
    for (const m of [1, 13, 101, 410, 999, 1234, 48_000]) {
      const s = niceScale(m);
      assert.ok(s.top >= Math.max(m, 10) && s.ticks.length >= 4 && s.ticks.length <= 6, String(m));
      assert.ok(s.top <= 1.5 * Math.max(m, 10), `${m}: top ${s.top} leaves too much empty space`);
    }
  });
});
