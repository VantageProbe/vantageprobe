import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { AGENT_AUTH, ADMIN, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { newToken, sha256 } from '../src/auth';
import { scheduleTick } from '../src/scheduler';

// What a buggy or hostile agent can do. An agent is trusted to run checks, not to be well-formed or honest: nothing it sends may crash
// the server or answer 500, and nothing it sends may touch a job that was given to another agent or belongs to another team.
describe('the agent protocol', () => {
  let ctx: TestCtx;
  let tokenB = '';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const agent = (token: string) => ({ authorization: `Bearer ${token}` });
  const send = (
    method: 'GET' | 'POST',
    url: string,
    headers: Record<string, string>,
    payload?: string | Buffer,
  ) => ctx.app.inject({ method, url, headers, payload });

  before(async () => {
    ctx = await makeApp();
    const orgA = (await q('SELECT id FROM orgs ORDER BY created_at LIMIT 1')).rows[0].id;
    await addCheckVia(ctx, { name: 'Shop', target: 'https://shop.test' });
    // a second agent in a second team
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/orgs',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Other' }),
    });
    const orgB = (await q(`SELECT id FROM orgs WHERE slug = 'other'`)).rows[0].id;
    tokenB = newToken();
    await q(
      `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('other-agent','x',$1,$2)`,
      [sha256(tokenB), orgB],
    );
    assert.notEqual(orgA, orgB);
  });
  after(async () => {
    await ctx.close();
  });

  const BODIES: { type: string; body: string | Buffer; encoding?: string }[] = [
    { type: 'application/json', body: '' },
    { type: 'application/json', body: '{' },
    { type: 'application/json', body: 'null' },
    { type: 'application/json', body: '[]' },
    { type: 'application/json', body: '"text"' },
    { type: 'application/json', body: '{"job_id":"abc","status":{"x":1}}' },
    {
      type: 'application/json',
      body: '{"job_id":-1,"status":"passed","duration_ms":-5,"steps":"nope"}',
    },
    { type: 'application/json', body: '{"job_id":1e308,"status":"passed","duration_ms":1e999}' },
    {
      type: 'application/json',
      body: `{"job_id":1,"status":"passed","error":"${'x'.repeat(300000)}"}`,
    },
    { type: 'application/json', body: '{"results":"not a list"}' },
    {
      type: 'application/json',
      body: '{"results":[null,1,"a",{"job_id":0},{"job_id":999999999,"status":"passed"}]}',
    },
    {
      type: 'application/json',
      body: '{"features":{"x":1},"health":"str","echo":[1,2],"hostname":{"a":1}}',
    },
    { type: 'application/json', body: '{"steps":[{"step":null,"state":{}}],"frame":12}' },
    {
      type: 'application/json',
      body: '{"wait":-1,"room":{"check":1e999,"browser":[]},"lost":[{},"check"],"held":[1e18,"1"],"recordings":[{}]}',
    },
    { type: 'application/json', body: Buffer.from('not gzip at all'), encoding: 'gzip' },
    { type: 'application/json', body: zlib.gzipSync('{'), encoding: 'gzip' },
    { type: 'application/gzip', body: Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3]) },
    { type: 'application/octet-stream', body: Buffer.alloc(2048, 7) },
    { type: 'text/plain', body: 'hello' },
  ];
  const POSTS = [
    '/api/v1/agent/heartbeat',
    '/api/v1/agent/jobs/next',
    '/api/v1/agent/results',
    '/api/v1/agent/results/batch',
    '/api/v1/agent/results/1/artifacts',
    '/api/v1/agent/jobs/1/live',
    '/api/v1/agent/results/abc/artifacts',
    '/api/v1/agent/jobs/%00/live',
  ];

  it('answers a client error, never a server error, to malformed requests', async () => {
    const bad: string[] = [];
    let n = 0;
    for (const url of POSTS) {
      for (const b of BODIES) {
        const headers: Record<string, string> = {
          ...AGENT_AUTH,
          'content-type': b.type,
          ...(b.encoding ? { 'content-encoding': b.encoding } : {}),
        };
        const res = await send('POST', url, headers, b.body);
        n++;
        if (res.statusCode >= 500)
          bad.push(
            `POST ${url} (${b.type}${b.encoding ? `, ${b.encoding}` : ''}, ${String(b.body).slice(0, 24)}) -> ${res.statusCode}`,
          );
      }
    }
    for (const url of [
      '/api/v1/agent/jobs/next?wait=abc',
      '/api/v1/agent/jobs/next?wait=-5',
      '/api/v1/agent/jobs/next?wait=1e9',
      '/api/v1/agent/tests',
      '/api/v1/agent/tests?since=%00',
    ]) {
      const res = await send('GET', url, AGENT_AUTH);
      n++;
      if (res.statusCode >= 500) bad.push(`GET ${url} -> ${res.statusCode}`);
    }
    assert.ok(n > 100, `only ${n} requests`);
    assert.deepEqual(bad, [], `${bad.length} server errors`);
  });

  it('refuses requests with a missing, wrong or disabled token', async () => {
    const attempts: Record<string, string>[] = [
      {},
      { authorization: 'Bearer nope' },
      { authorization: 'Basic abc' },
      { authorization: 'Bearer ' },
      { authorization: `Bearer ${'a'.repeat(5000)}` },
    ];
    for (const headers of attempts) {
      for (const [method, url] of [
        ['GET', '/api/v1/agent/jobs/next'],
        ['POST', '/api/v1/agent/jobs/next'],
        ['POST', '/api/v1/agent/heartbeat'],
      ] as const) {
        const res = await send(
          method,
          url,
          { ...headers, 'content-type': 'application/json' },
          method === 'POST' ? '{}' : undefined,
        );
        assert.ok(
          res.statusCode === 401 || res.statusCode === 403,
          `${method} ${url} with ${JSON.stringify(headers).slice(0, 40)} -> ${res.statusCode}`,
        );
      }
    }
  });

  it('does not let an agent answer a job it was not given, or that belongs to another team', async () => {
    // a job leased to the first team's agent
    await scheduleTick(ctx.db);
    await q(`UPDATE jobs SET status = 'queued', agent_id = NULL WHERE status = 'leased'`);
    const first = await send('GET', '/api/v1/agent/jobs/next', AGENT_AUTH);
    if (first.statusCode !== 200) return assert.fail(`no job to lease: ${first.statusCode}`);
    const jobId = first.json().job_id as number;
    const before = (await q(`SELECT status, agent_id FROM jobs WHERE id = $1`, [jobId])).rows[0];
    const runsBefore = (await q('SELECT count(*)::int AS n FROM runs')).rows[0].n;

    const stolen = await send(
      'POST',
      '/api/v1/agent/results',
      { ...agent(tokenB), 'content-type': 'application/json' },
      JSON.stringify({
        job_id: jobId,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 1,
      }),
    );
    assert.ok(
      stolen.statusCode >= 400 && stolen.statusCode < 500,
      `another team's agent answered the job: ${stolen.statusCode}`,
    );
    const live = await send(
      'POST',
      `/api/v1/agent/jobs/${jobId}/live`,
      { ...agent(tokenB), 'content-type': 'application/json' },
      JSON.stringify({ steps: [{ step: 'x', state: 'done', ms: 1 }] }),
    );
    assert.ok(
      live.statusCode < 300 || live.statusCode === 404,
      `live progress: ${live.statusCode}`,
    );
    assert.equal(
      (await q('SELECT count(*)::int AS n FROM runs')).rows[0].n,
      runsBefore,
      'a result was recorded for a job the agent was not given',
    );
    assert.deepEqual(
      (await q(`SELECT status, agent_id FROM jobs WHERE id = $1`, [jobId])).rows[0],
      before,
      'the job changed',
    );
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM job_live WHERE job_id = $1`, [jobId])).rows[0].n,
      0,
      'progress was stored for a job that is not the agent’s',
    );

    // the agent it was given to can answer it, and its first answer is the one that counts
    const ok = await send(
      'POST',
      '/api/v1/agent/results',
      { ...AGENT_AUTH, 'content-type': 'application/json' },
      JSON.stringify({
        job_id: jobId,
        status: 'passed',
        started_at: new Date().toISOString(),
        duration_ms: 12,
      }),
    );
    assert.equal(ok.statusCode, 200);
    const again = await send(
      'POST',
      '/api/v1/agent/results',
      { ...AGENT_AUTH, 'content-type': 'application/json' },
      JSON.stringify({
        job_id: jobId,
        status: 'failed',
        started_at: new Date().toISOString(),
        duration_ms: 1,
        error: 'second answer',
      }),
    );
    assert.deepEqual([again.statusCode, again.json()], [200, ok.json()]);
    assert.deepEqual(
      (await q('SELECT status, error, duration_ms FROM runs WHERE job_id = $1', [jobId])).rows,
      [{ status: 'passed', error: null, duration_ms: 12 }],
    );
    assert.equal(
      (await q(`SELECT count(*)::int AS n FROM runs WHERE error = 'second answer'`)).rows[0].n,
      0,
    );
  });
});
