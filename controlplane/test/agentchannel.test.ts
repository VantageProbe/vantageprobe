import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import WebSocket from 'ws';
import { JobWake } from '../src/wake';
import {
  CHANNEL_PATH,
  decode,
  encode,
  hint,
  parseFrame,
  slugOfTestsDir,
} from '../src/agentchannel';
import { cancelRuns } from '../src/dispatch';
import { ADMIN, AGENT_AUTH, TEST_DB, addCheckVia, makeApp, type TestCtx } from './helpers';

// a 1x1 JPEG
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);
const until = async (f: () => boolean | Promise<boolean>, ms = 4000) => {
  const t = Date.now();
  while (!(await f()) && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 20));
  return f();
};
/** kind (1 job, 2 recording), id length, id, picture */
const frameMsg = (kind: number, id: string, jpeg = JPEG) =>
  Buffer.concat([Buffer.from([kind, id.length]), Buffer.from(id, 'latin1'), jpeg]);

describe('agent channel: message formats', () => {
  it('a hint survives the trip through a notification, and nothing else is taken for one', () => {
    const agent = '0b9c6a52-8f43-4d7e-9f3e-2f6f6f0f1a2b';
    const p = encode({ agent }, { t: 'cancel', job: 7 })!;
    assert.deepEqual(decode(p), { target: { agent }, hint: { t: 'cancel', job: 7 } });
    assert.deepEqual(decode(encode({ key: 'rec:abc' }, null)!), {
      target: { key: 'rec:abc' },
      hint: null,
    });
    assert.equal(encode({ slug: 'a|b' }, { t: 'tests' }), null);
    assert.equal(decode('a:not-a-uuid|{}'), null);
    assert.equal(decode('x:whatever|{}'), null);
    assert.equal(decode(`a:${agent}|{broken`), null);
  });

  it('a picture is read only when it is a JPEG for a well-formed run or recording', () => {
    assert.deepEqual(parseFrame(frameMsg(1, '42'))?.id, '42');
    assert.equal(parseFrame(frameMsg(1, '42'))?.kind, 'job');
    const rec = '0b9c6a52-8f43-4d7e-9f3e-2f6f6f0f1a2b';
    assert.equal(parseFrame(frameMsg(2, rec))?.kind, 'rec');
    assert.equal(parseFrame(frameMsg(1, '../x')), null);
    assert.equal(parseFrame(frameMsg(2, 'not-a-uuid')), null);
    assert.equal(parseFrame(frameMsg(3, '42')), null);
    assert.equal(parseFrame(frameMsg(1, '42', Buffer.from('<html>not a picture'))), null);
    assert.equal(parseFrame(Buffer.from([1])), null);
  });

  it('a commit in a tests folder is traced back to its team', () => {
    const base = path.resolve('/srv/tests');
    assert.equal(slugOfTestsDir(base, base), 'main');
    assert.equal(slugOfTestsDir(base + '/', base), 'main');
    assert.equal(slugOfTestsDir(base, `${base}.orgs/acme`), 'acme');
    assert.equal(slugOfTestsDir(base, `${base}.orgs/acme/sub`), undefined);
    assert.equal(slugOfTestsDir(base, '/elsewhere'), undefined);
  });
});

describe('agent channel', () => {
  let ctx: TestCtx;
  let wake: JobWake;
  let url: string;
  let checkId: string;
  let agentId: string;
  let orgId: string;
  const open: WebSocket[] = [];

  /** Opens a channel and collects what it is told. */
  const connect = (headers: Record<string, string> = AGENT_AUTH) =>
    new Promise<{ ws: WebSocket; got: Record<string, unknown>[] }>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      const got: Record<string, unknown>[] = [];
      open.push(ws);
      ws.on('message', (d) => got.push(JSON.parse(String(d))));
      ws.on('open', () => resolve({ ws, got }));
      ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.on('error', reject);
    });

  before(async () => {
    wake = new JobWake(TEST_DB);
    wake.start();
    assert.ok(await until(() => wake.live), 'the listener connected');
    ctx = await makeApp({}, undefined, undefined, { wake });
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    url = `ws://127.0.0.1:${(ctx.app.server.address() as AddressInfo).port}${CHANNEL_PATH}`;
    await addCheckVia(ctx, {
      name: 'Checkout',
      slug: 'checkout',
      type: 'browser',
      target: 'https://shop.example.com',
      cfg_spec: 'checkout.spec.ts',
    });
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now()`);
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    ({ id: agentId, org_id: orgId } = (
      await ctx.db.query('SELECT id, org_id FROM agents LIMIT 1')
    ).rows[0]);
  });
  after(async () => {
    for (const ws of open) ws.terminate();
    wake.stop();
    await ctx.close();
  });

  const runNow = async () => {
    const r = (
      await ctx.app.inject({
        method: 'POST',
        url: `/checks/${checkId}/run-now`,
        headers: { ...ADMIN, accept: 'application/json' },
      })
    ).json().runs as Array<{ job_id: number }>;
    const leased = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: AGENT_AUTH,
      })
    ).json();
    assert.equal(leased.job_id, r[0].job_id);
    return r[0].job_id;
  };

  it('is refused without a valid token, and says hello with one', async () => {
    await assert.rejects(connect({}), /HTTP 401/);
    await assert.rejects(connect({ authorization: 'Bearer nope' }), /HTTP 401/);
    const { got } = await connect();
    assert.ok(await until(() => got.length > 0));
    assert.deepEqual(got[0], { t: 'hello', v: 1 });
  });

  it('only the channel path is upgraded', async () => {
    const other = url.replace(CHANNEL_PATH, '/api/v1/agent/jobs/next');
    await assert.rejects(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(other, { headers: AGENT_AUTH });
        ws.on('open', resolve);
        ws.on('unexpected-response', (_q, res) => reject(new Error(`HTTP ${res.statusCode}`)));
        ws.on('error', reject);
      }),
      /HTTP 404/,
    );
  });

  it('a disabled agent cannot open one', async () => {
    await ctx.db.query('UPDATE agents SET enabled = false WHERE id = $1', [agentId]);
    try {
      await assert.rejects(connect(), /HTTP 403/);
    } finally {
      await ctx.db.query('UPDATE agents SET enabled = true WHERE id = $1', [agentId]);
    }
  });

  it('tells the agent the moment its on-demand run is cancelled, through Postgres like any other replica', async () => {
    const { got } = await connect();
    const job = await runNow();
    assert.deepEqual(await cancelRuns(ctx.db, orgId, [job]), [job]);
    assert.ok(
      await until(() => got.some((m) => m.t === 'cancel' && m.job === job)),
      JSON.stringify(got),
    );
  });

  it("tells the agent once when someone opens a scheduled run's page, not on every refresh", async () => {
    const { got } = await connect();
    const job = Number(
      (
        await ctx.db.query(
          `INSERT INTO jobs (check_id, agent_id, status, leased_at) VALUES ($1, $2, 'leased', now()) RETURNING id`,
          [checkId, agentId],
        )
      ).rows[0].id,
    );
    const look = () =>
      ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${job}`,
        headers: ADMIN,
      });
    assert.equal((await look()).statusCode, 200);
    assert.ok(await until(() => got.some((m) => m.t === 'watch' && m.job === job)));
    await look();
    await look();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(got.filter((m) => m.t === 'watch' && m.job === job).length, 1);
    await ctx.db.query(`UPDATE jobs SET status = 'expired' WHERE id = $1`, [job]);
  });

  it('team-wide hints reach every agent of the team, and only them', async () => {
    const { got } = await connect();
    await hint(ctx.db, { org: orgId }, { t: 'trust' });
    await hint(ctx.db, { org: '0b9c6a52-8f43-4d7e-9f3e-2f6f6f0f1a2b' }, { t: 'tests' });
    assert.ok(await until(() => got.some((m) => m.t === 'trust')));
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!got.some((m) => m.t === 'tests'));
  });

  it('pictures and steps sent on the channel are what the live page shows, and nothing is written to the run tables', async () => {
    const { ws } = await connect();
    const job = await runNow();
    ws.send(frameMsg(1, String(job)));
    ws.send(
      JSON.stringify({ t: 'live', job, steps: [{ step: 'Open the shop', state: 'running' }] }),
    );
    assert.ok(
      await until(
        async () =>
          (
            await ctx.app.inject({
              method: 'GET',
              url: `/checks/${checkId}/live-frame?job=${job}`,
              headers: ADMIN,
            })
          ).statusCode === 200,
      ),
      'the picture is there',
    );
    const pic = await ctx.app.inject({
      method: 'GET',
      url: `/checks/${checkId}/live-frame?job=${job}`,
      headers: ADMIN,
    });
    assert.deepEqual(pic.rawPayload, JPEG);
    const data = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${checkId}/live-data?jobs=${job}`,
        headers: ADMIN,
      })
    ).json();
    assert.ok(
      await until(async () => {
        const d = (
          await ctx.app.inject({
            method: 'GET',
            url: `/checks/${checkId}/live-data?jobs=${job}`,
            headers: ADMIN,
          })
        ).json();
        return d.live[job]?.steps?.[0]?.step === 'Open the shop';
      }),
    );
    assert.ok(data.live[job].frame > 0);
    const row = (await ctx.db.query('SELECT frame FROM job_live WHERE job_id = $1', [job])).rows[0];
    assert.equal(row.frame, null, 'the picture is not in job_live');
    const kind = (
      await ctx.db.query(`SELECT relpersistence FROM pg_class WHERE relname = 'live_frames'`)
    ).rows[0].relpersistence;
    assert.equal(kind, 'u', 'pictures are kept in an unlogged table');
    // cancelling ends the live view and forgets the picture
    await cancelRuns(ctx.db, orgId, [job]);
    assert.equal(
      (
        await ctx.db.query('SELECT count(*)::int AS n FROM live_frames WHERE key = $1', [
          `job:${job}`,
        ])
      ).rows[0].n,
      0,
    );
  });

  it("a picture for another agent's run, or a run nobody watches, is dropped", async () => {
    const { ws } = await connect();
    const other = Number(
      (
        await ctx.db.query(
          `INSERT INTO jobs (check_id, agent_id, status, leased_at) VALUES ($1, $2, 'leased', now()) RETURNING id`,
          [checkId, agentId],
        )
      ).rows[0].id,
    ); // leased by this agent, but scheduled and unwatched
    ws.send(frameMsg(1, String(other)));
    ws.send(frameMsg(1, '999999'));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(
      (
        await ctx.db.query(
          `SELECT count(*)::int AS n FROM live_frames WHERE key IN ($1, 'job:999999')`,
          [`job:${other}`],
        )
      ).rows[0].n,
      0,
    );
    await ctx.db.query(`UPDATE jobs SET status = 'expired' WHERE id = $1`, [other]);
  });

  it('a garbage message does not close the channel', async () => {
    const { ws, got } = await connect();
    ws.send('not json');
    ws.send(Buffer.from([9, 9, 9]));
    await hint(ctx.db, { agent: agentId }, { t: 'tests' });
    assert.ok(await until(() => got.some((m) => m.t === 'tests')));
    assert.equal(ws.readyState, WebSocket.OPEN);
  });
});
