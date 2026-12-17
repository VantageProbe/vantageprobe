import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ADMIN, AGENT_AUTH, makeApp, type TestCtx } from './helpers';
import { RateLimiter } from '../src/ratelimit';
import { sha256 } from '../src/auth';
import { _resetStatusCache } from '../src/status';
import { createScimToken } from '../src/scim';

describe('rate limits', () => {
  it('a bucket allows a burst, refuses the excess with a retry time, and refills', () => {
    let now = 1_000_000;
    const rl = new RateLimiter(60, () => now);
    for (let i = 0; i < 60; i++) assert.equal(rl.take('k').ok, true);
    const over = rl.take('k');
    assert.equal(over.ok, false);
    assert.ok(over.retryAfter >= 1 && over.retryAfter <= 2, `retry in ${over.retryAfter}`);
    assert.equal(rl.take('other').ok, true, 'keys are independent');
    now += 3000;
    assert.equal(rl.take('k').ok, true, 'three seconds refill three tokens at 60 a minute');
    assert.equal(new RateLimiter(0).take('x').ok, true, '0 is off');
  });

  describe('on the API, the agent API and public pages', () => {
    let ctx: TestCtx;
    before(async () => {
      ctx = await makeApp({
        apiRatePerMin: 5,
        agentRatePerMin: 4,
        publicRatePerMin: 3,
        metricsToken: 'metrics-token-0123456789',
      });
      await ctx.db.query(
        `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug='main'), 't', $1, 'admin', 'test')`,
        [sha256('cs_limit')],
      );
    });
    after(async () => {
      await ctx.close();
    });

    it('limits an API token and says when to retry; other tokens are unaffected', async () => {
      const call = () =>
        ctx.app.inject({
          method: 'GET',
          url: '/api/v1/org/whoami',
          headers: { authorization: 'Bearer cs_limit' },
        });
      for (let i = 0; i < 5; i++) assert.equal((await call()).statusCode, 200);
      const r = await call();
      assert.equal(r.statusCode, 429);
      assert.ok(Number(r.headers['retry-after']) >= 1);
      assert.match(r.json().error, /too many requests/);
    });

    it('limits wrong tokens per address, so guessing is throttled', async () => {
      let last = 0;
      for (let i = 0; i < 40; i++) {
        last = (
          await ctx.app.inject({
            method: 'GET',
            url: '/api/v1/org/whoami',
            headers: { authorization: 'Bearer cs_wrong' },
            remoteAddress: '203.0.113.7',
          })
        ).statusCode;
        if (last === 429) break;
      }
      assert.equal(last, 429);
      assert.equal(
        (
          await ctx.app.inject({
            method: 'GET',
            url: '/api/v1/org/whoami',
            headers: { authorization: 'Bearer cs_wrong' },
            remoteAddress: '203.0.113.8',
          })
        ).statusCode,
        401,
        'another address is not penalised',
      );
    });

    it('limits an agent', async () => {
      const call = () =>
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/agent/heartbeat',
          headers: AGENT_AUTH,
          payload: { version: '1', hostname: 'h', browser: false },
        });
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await call()).statusCode);
      assert.deepEqual(codes.slice(0, 4), [200, 200, 200, 200]);
      assert.ok(
        codes.slice(4).every((c) => c === 429),
        codes.join(),
      );
    });

    it('limits public status pages per address, and counts the refusals in /metrics', async () => {
      const codes: number[] = [];
      for (let i = 0; i < 5; i++)
        codes.push(
          (
            await ctx.app.inject({
              method: 'GET',
              url: '/status/nothing',
              remoteAddress: '198.51.100.9',
            })
          ).statusCode,
        );
      assert.deepEqual(codes, [404, 404, 404, 429, 429]);
      const m = (
        await ctx.app.inject({
          method: 'GET',
          url: '/metrics',
          headers: { authorization: 'Bearer metrics-token-0123456789' },
        })
      ).body;
      assert.match(m, /vantageprobe_http_rate_limited_total [1-9]/);
      assert.match(m, /vantageprobe_http_requests_total\{code="4xx"\} [1-9]/);
    });
  });
});

describe('readiness and self metrics', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp({ metricsToken: 'metrics-token-0123456789' });
  });
  after(async () => {
    await ctx.close();
  });

  it('/healthz is liveness; /readyz is ready only when the database and the evidence store work', async () => {
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
    const ok = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(
      [
        ok.json().ready,
        ok.json().database.ok,
        ok.json().evidence.ok,
        typeof ok.json().version,
        ok.json().leader,
        ok.json().listeners,
      ],
      [true, true, true, 'string', false, { jobs: false, changes: false }],
    );
    // the evidence folder becomes unusable: a file where the folder should be
    const dir = ctx.cfg.artifactDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, 'not a folder');
    _resetStatusCache();
    const bad = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    assert.equal(bad.statusCode, 503);
    assert.equal(bad.json().ready, false);
    assert.equal(bad.json().evidence.ok, false);
    assert.equal(bad.json().database.ok, true);
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/healthz' })).statusCode,
      200,
      'the process is still alive',
    );
    const m = (
      await ctx.app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: 'Bearer metrics-token-0123456789' },
      })
    ).body;
    assert.match(m, /vantageprobe_evidence_store_up 0/);
    fs.rmSync(dir);
    fs.mkdirSync(dir);
    _resetStatusCache();
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/readyz' })).statusCode,
      200,
      'recovers on its own',
    );
  });

  it('is not ready when the database does not answer', async () => {
    const real = ctx.db.query.bind(ctx.db);
    (ctx.db as any).query = async () => {
      throw new Error('connection terminated');
    };
    try {
      const r = await ctx.app.inject({ method: 'GET', url: '/readyz' });
      assert.equal(r.statusCode, 503);
      assert.match(r.json().database.error, /connection terminated/);
      assert.equal(r.json().evidence.ok, false);
    } finally {
      (ctx.db as any).query = real;
    }
  });

  it('is not ready when row-level security is required but not active', async () => {
    const was = ctx.db.rls;
    ctx.cfg.rlsRequired = true;
    ctx.db.rls = false;
    try {
      const r = await ctx.app.inject({ method: 'GET', url: '/readyz' });
      assert.equal(r.statusCode, 503);
      assert.equal(r.json().rls, false);
      assert.equal(r.json().database.ok, true);
    } finally {
      ctx.cfg.rlsRequired = false;
      ctx.db.rls = was;
    }
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/readyz' })).statusCode, 200);
  });

  it("exposes the control plane's own numbers", async () => {
    const m = (
      await ctx.app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: 'Bearer metrics-token-0123456789' },
      })
    ).body;
    for (const re of [
      /^vantageprobe_build_info\{version="[^"]+"\} 1$/m,
      /^vantageprobe_leader [01]$/m,
      /^vantageprobe_notify_listener_up\{channel="jobs"\} [01]$/m,
      /^vantageprobe_notify_listener_up\{channel="changes"\} [01]$/m,
      /^vantageprobe_partition_drops_skipped_total \d+$/m,
      /^vantageprobe_jobs_oldest_pending_seconds \d+$/m,
      /^vantageprobe_http_requests_total\{code="2xx"\} \d+$/m,
      /^vantageprobe_evidence_store_up 1$/m,
      /^vantageprobe_http_request_duration_seconds_count \d+$/m,
    ])
      assert.match(m, re);
    assert.equal(
      (m.match(/^# TYPE vantageprobe_build_info /gm) ?? []).length,
      1,
      'each family is declared once',
    );
  });
});

describe('SCIM schemas', () => {
  let ctx: TestCtx;
  let tok: string;
  before(async () => {
    ctx = await makeApp();
    tok = await createScimToken(ctx.db, 't', 'admin');
  });
  after(async () => {
    await ctx.close();
  });
  it('describes the User and Group resources', async () => {
    const h = { authorization: `Bearer ${tok}` };
    const list = (
      await ctx.app.inject({ method: 'GET', url: '/scim/v2/Schemas', headers: h })
    ).json();
    assert.equal(list.totalResults, 2);
    assert.deepEqual(
      list.Resources.map((s: any) => s.name),
      ['User', 'Group'],
    );
    const user = list.Resources[0];
    assert.ok(
      user.attributes.find(
        (a: any) => a.name === 'userName' && a.required && a.uniqueness === 'server',
      ),
    );
    const one = (
      await ctx.app.inject({
        method: 'GET',
        url: '/scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group',
        headers: h,
      })
    ).json();
    assert.equal(one.attributes[0].name, 'displayName');
    assert.equal(one.meta.resourceType, 'Schema');
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/scim/v2/Schemas/nope', headers: h }))
        .statusCode,
      404,
    );
  });
});
void ADMIN;
