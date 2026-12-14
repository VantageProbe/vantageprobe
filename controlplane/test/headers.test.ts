import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, type TestCtx } from './helpers';
import { cleanHeaders } from '../src/headers';
import { assertHas } from './dom';

describe('header redaction', () => {
  it('keeps the names of credentials and drops their values', () => {
    const h = cleanHeaders({
      Authorization: 'Bearer abc.def.ghi',
      Cookie: 'sid=SECRET; theme=dark',
      'Set-Cookie': 'sid=SECRET; Path=/; HttpOnly\nlast=1; Secure',
      'X-Api-Key': 'k-123',
      'x-custom-token': 'zzz',
      'Content-Type': 'text/html',
      'X-Session-Id': 's1',
    })!;
    assert.equal(h.authorization, '[redacted, 18 characters]');
    assert.equal(h.cookie, 'sid=[redacted]; theme=[redacted]');
    assert.equal(h['set-cookie'], 'sid=[redacted]; Path=/; HttpOnly\nlast=[redacted]; Secure');
    assert.equal(h['x-api-key'], '[redacted, 5 characters]');
    assert.equal(h['x-custom-token'], '[redacted, 3 characters]');
    assert.equal(h['x-session-id'], '[redacted, 2 characters]');
    assert.equal(h['content-type'], 'text/html');
    assert.ok(!JSON.stringify(h).includes('SECRET'));
  });
  it('bounds what it keeps and ignores what is not headers', () => {
    const many = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`h${i}`, 'x'.repeat(1000)]),
    );
    const h = cleanHeaders(many)!;
    assert.equal(Object.keys(h).length, 60);
    assert.equal(h.h0.length, 600);
    for (const bad of [null, undefined, 'x', [1], 5, {}, { a: 1 }])
      assert.equal(cleanHeaders(bad), null);
    assert.equal(
      cleanHeaders({ authorization: '[redacted, 9 characters]' })!.authorization,
      '[redacted, 9 characters]',
      'already redacted by the agent',
    );
  });
});

describe("headers of a run's requests", () => {
  let ctx: TestCtx;
  let checkId: string;
  let uid: string;
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, {
      name: 'Shop',
      slug: 'shop',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'x.spec.ts',
      cfg_capture_headers: 'on',
    });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    await ctx.db
      .query(
        `INSERT INTO secrets (org_id, name, value_enc) SELECT id, 'API_TOK', 'x' FROM orgs LIMIT 0`,
      )
      .catch(() => undefined);
    // the scheduler leases the job; the agent reports requests with headers, one of them carrying a credential the agent failed to redact
    await ctx.db.query(
      `INSERT INTO jobs (check_id, agent_id, status) SELECT $1, id, 'pending' FROM agents`,
      [checkId],
    );
    const job = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    assert.equal(job.live, undefined, 'a scheduled run is not streamed live');
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: AGENT_AUTH,
      payload: {
        job_id: job.job_id,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 500,
        requests: [
          {
            url: 'https://shop.example.com/',
            method: 'GET',
            status: 200,
            resourceType: 'document',
            startMs: 0,
            totalMs: 100,
            reqHeaders: {
              Accept: 'text/html',
              Authorization: 'Bearer LEAKED-TOKEN-VALUE',
              Cookie: 'sid=LEAKED',
            },
            resHeaders: {
              'Content-Type': 'text/html',
              'Set-Cookie': 'sid=LEAKED; HttpOnly',
              Server: 'nginx',
            },
          },
          {
            url: 'https://shop.example.com/a.js',
            method: 'GET',
            status: 200,
            resourceType: 'script',
            startMs: 10,
            totalMs: 20,
          },
        ],
      },
    });
    uid = `job-${job.job_id}`;
  });
  after(async () => {
    await ctx.close();
  });

  it('stores headers with credentials removed even if the agent sent them, and serves them one request at a time', async () => {
    const stored = JSON.stringify(
      (
        await ctx.db.query(`SELECT req_headers, res_headers FROM run_requests WHERE run_uid = $1`, [
          uid,
        ])
      ).rows,
    );
    assert.ok(!stored.includes('LEAKED'), 'no credential reached the database');
    const r = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/request-headers?uid=${uid}&seq=0`,
        headers: ADMIN,
      })
    ).json();
    assert.equal(r.request.accept, 'text/html');
    assert.equal(r.request.cookie, 'sid=[redacted]');
    assert.match(r.request.authorization, /^\[redacted, \d+ characters\]$/);
    assert.equal(r.response['set-cookie'], 'sid=[redacted]; HttpOnly');
    assert.equal(r.response.server, 'nginx');
    assert.equal(r.method, 'GET');
    assert.equal(r.status, 200);
    const none = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/request-headers?uid=${uid}&seq=1`,
        headers: ADMIN,
      })
    ).json();
    assert.equal(none.request, null);
    assert.equal(none.response, null);
  });

  it("flags which requests have headers in the run view, and refuses another check's or a bad request", async () => {
    const v = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/run-view?uid=${uid}`,
        headers: ADMIN,
      })
    ).json();
    assert.deepEqual(
      v.requests.map((x: { q: number; hh: boolean }) => [x.q, x.hh]),
      [
        [0, true],
        [1, false],
      ],
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${checkId}/request-headers?uid=${uid}&seq=99`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/${checkId}/request-headers?uid=nope&seq=0`,
          headers: ADMIN,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: `/checks/00000000-0000-0000-0000-000000000000/request-headers?uid=${uid}&seq=0`,
          headers: ADMIN,
        })
      ).statusCode,
      404,
    );
    assertHas(
      (await ctx.app.inject({ method: 'GET', url: `/checks/${checkId}/edit`, headers: ADMIN }))
        .body,
      '[name="cfg_capture_headers"][checked]',
    );
  });
});
