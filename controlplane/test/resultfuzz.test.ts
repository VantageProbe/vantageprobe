/**
 * H3: a result with wrong-typed fields must be refused or stored, never crash the route (no 5xx), and must leave the job usable.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, enc, form, makeApp } from './helpers';
import { scheduleTick } from '../src/scheduler';

type Ctx = Awaited<ReturnType<typeof makeApp>>;
const auth = { authorization: 'Bearer syn_testtoken_local' };

describe('malformed results', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await makeApp();
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/checks',
      headers: { ...ADMIN, ...form },
      payload: enc({
        name: 'Fuzz',
        slug: 'fuzz',
        type: 'http',
        target: 'https://example.com',
        interval_seconds: '30',
        timeout_seconds: '20',
        enabled: 'on',
        all_agents: 'on',
      }),
    });
    assert.equal(r.statusCode, 302);
  });
  after(() => ctx.close());

  const weird: unknown[] = [
    null,
    'x',
    Number.POSITIVE_INFINITY,
    -1,
    2 ** 60,
    [],
    {},
    [1, 2],
    { a: { b: [] } },
    true,
    '',
    'NaN',
    '2020-13-45',
  ];
  const fields = [
    'duration_ms',
    'started_at',
    'error',
    'data',
    'extra',
    'steps',
    'phases',
    'clock_offset_ms',
    'hops',
    'requests',
    'vitals',
    'network',
    'artifacts',
    'quality',
    'response',
    'tls',
  ];

  it('never answers 5xx for a wrong-typed field', async () => {
    await ctx.db.query(
      `UPDATE jobs SET status = 'done', finished_at = now(), scheduled_for = now() - interval '1 hour' WHERE status IN ('pending','leased','done','expired')`,
    );
    await scheduleTick(ctx.db);
    const next = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/agent/jobs/next?wait=0',
      headers: auth,
    });
    assert.equal(next.statusCode, 200);
    const jobId = next.json().job_id as number;
    const bad: string[] = [];
    for (const f of fields)
      for (const w of weird) {
        const payload = JSON.stringify({
          job_id: jobId,
          status: 'failed',
          started_at: new Date().toISOString(),
          duration_ms: 10,
          [f]: w,
        });
        const r = await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/agent/results',
          headers: { ...auth, 'content-type': 'application/json' },
          payload,
        });
        if (r.statusCode >= 500)
          bad.push(`${f}=${JSON.stringify(w)} -> ${r.statusCode} ${r.body.slice(0, 120)}`);
        // a stored result closes the job; open it again for the next try
        await ctx.db.query(`UPDATE jobs SET status = 'leased' WHERE id = $1`, [jobId]);
      }
    assert.deepEqual(bad, []);
  });
});
