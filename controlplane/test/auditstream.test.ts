import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { ADMIN, makeApp, type TestCtx } from './helpers';
import {
  auditSettled,
  auditWrite,
  makeSender,
  parseTarget,
  startAuditStream,
  streamOnce,
  streamStatus,
  syslogFrame,
  type StreamTarget,
} from '../src/audit';
import { retentionTick } from '../src/scheduler';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A receiver that keeps what it is sent, and can be told to fail. */
function receiver() {
  const bodies: { body: string; sig: string | undefined }[] = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (status === 200)
        bodies.push({
          body: b,
          sig: req.headers['x-vantageprobe-signature'] as string | undefined,
        });
      res.writeHead(status).end();
    });
  });
  return {
    bodies,
    fail: (s: number) => (status = s),
    events: () =>
      bodies.flatMap((x) => (JSON.parse(x.body).events as { id: number; hash: string }[]) ?? []),
    anchors: () =>
      bodies
        .map((x) => JSON.parse(x.body).anchor as { id: number; hash: string } | undefined)
        .filter((a) => a !== undefined),
    async start() {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/audit`;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const target = (url: string) => parseTarget(url) as StreamTarget;

describe('audit stream', () => {
  let ctx: TestCtx;
  const rx = receiver();
  let url = '';
  before(async () => {
    ctx = await makeApp();
    url = await rx.start();
    for (let i = 0; i < 5; i++)
      await auditWrite(ctx.db, { actor: 'admin', action: 'check.update', target: `c${i}` });
  });
  after(async () => {
    await rx.close();
    await ctx.close();
  });

  it('reads the receiver from AUDIT_STREAM_URL and refuses what it cannot send to', () => {
    assert.equal(parseTarget(''), null);
    assert.deepEqual(
      [
        'https://siem.example/in',
        'http://relay:8080/x',
        'syslog+tls://siem:6514',
        'syslog://10.0.0.5:514',
      ].map((u) => {
        const t = target(u);
        return [t.kind, t.tls];
      }),
      [
        ['webhook', true],
        ['webhook', false],
        ['syslog', true],
        ['syslog', false],
      ],
    );
    assert.match((parseTarget('syslog://siem') as { error: string }).error, /port/);
    assert.match((parseTarget('ftp://x') as { error: string }).error, /must start/);
    assert.match((parseTarget('not a url') as { error: string }).error, /not a URL/);
    assert.equal(
      target('https://user:pass@siem.example/in?token=x').label,
      'https://siem.example/in',
      'the label never carries credentials',
    );
  });

  it('sends every event once, in order, signed, then carries on from where it stopped', async () => {
    const t = target(url);
    const send = makeSender(t, 'shh');
    const r = await streamOnce(ctx.db, t, send, { anchorDue: false });
    const all = (await ctx.db.query('SELECT id FROM audit_log ORDER BY id')).rows.map((x) =>
      Number(x.id),
    );
    assert.equal(r.sent, all.length);
    assert.deepEqual(
      rx.events().map((e) => e.id),
      all,
    );
    for (const { body, sig } of rx.bodies) {
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig ?? '');
      assert.ok(m, `signature header: ${sig}`);
      assert.equal(m[2], createHmac('sha256', 'shh').update(`${m[1]}.${body}`).digest('hex'));
    }
    assert.equal(
      (await streamOnce(ctx.db, t, send, { anchorDue: false })).sent,
      0,
      'nothing twice',
    );
    await auditWrite(ctx.db, { actor: 'admin', action: 'check.delete', target: 'c9' });
    assert.equal((await streamOnce(ctx.db, t, send, { anchorDue: false })).sent, 1);
    const ids = rx.events().map((e) => e.id);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('keeps the events while the receiver is down and delivers them, none lost, when it is back', async () => {
    const t = target(url);
    const send = makeSender(t, 'shh');
    const before_ = rx.events().length;
    rx.fail(503);
    for (let i = 0; i < 3; i++)
      await auditWrite(ctx.db, { actor: 'admin', action: 'role.update', target: `r${i}` });
    await assert.rejects(streamOnce(ctx.db, t, send, { anchorDue: false }), /503/);
    const st = await streamStatus(ctx.db);
    assert.equal(st!.behind, 3);
    assert.match(st!.last_error!, /503/);
    assert.ok(st!.failing_since);
    rx.fail(200);
    assert.equal((await streamOnce(ctx.db, t, send, { anchorDue: false })).sent, 3);
    assert.equal(rx.events().length, before_ + 3);
    const ok = await streamStatus(ctx.db);
    assert.equal(ok!.behind, 0);
    assert.equal(ok!.last_error, null);
  });

  it('anchors the verified head, and the anchor proves later that nothing up to it was changed', async () => {
    const t = target(url);
    const send = makeSender(t, 'shh');
    const r = await streamOnce(ctx.db, t, send, { anchorDue: true });
    const head = (await ctx.db.query('SELECT id, hash FROM audit_log ORDER BY id DESC LIMIT 1'))
      .rows[0];
    assert.deepEqual([r.anchored!.id, r.anchored!.hash], [Number(head.id), head.hash]);
    const kept = rx.anchors().at(-1)!;
    assert.deepEqual([kept.id, kept.hash], [Number(head.id), head.hash], 'the receiver has it');
    assert.equal(
      (await streamOnce(ctx.db, t, send, { anchorDue: true })).anchored,
      null,
      'no new anchor while the head has not moved',
    );

    const check = (id: number, hash: string) =>
      ctx.app.inject({
        method: 'GET',
        url: `/audit/verify?id=${id}&hash=${hash}`,
        headers: ADMIN,
      });
    const first = (await ctx.db.query('SELECT id, hash FROM audit_log ORDER BY id LIMIT 1'))
      .rows[0];
    const good = (await check(Number(first.id), first.hash)).json();
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.ok(good.checked >= 5);
    assert.equal((await check(1, 'xyz')).statusCode, 400);

    // someone with the database rewrites an old event and recomputes every hash after it: the chain alone looks fine,
    // the anchor the receiver kept does not
    const rows = (await ctx.db.query('SELECT * FROM audit_log ORDER BY id')).rows;
    const { rowHash } = await import('../src/audit');
    let prev: string | null = null;
    for (const [i, x] of rows.entries()) {
      if (i === 1) x.actor = 'mallory';
      const h = rowHash(prev, x);
      await ctx.db.query(
        'UPDATE audit_log SET actor = $1, prev_hash = $2, hash = $3 WHERE id = $4',
        [x.actor, prev, h, x.id],
      );
      prev = h;
    }
    const plain = (
      await ctx.app.inject({ method: 'GET', url: '/audit/verify', headers: ADMIN })
    ).json();
    assert.equal(plain.ok, true, 'recomputed hashes fool the chain on its own');
    const caught = (await check(kept.id, kept.hash)).json();
    assert.equal(caught.ok, false);
    assert.match(caught.brokenAt.reason, /does not have the hash kept for it/);
  });

  it('tells the receiver the chain is broken instead of anchoring it', async () => {
    const t = target(url);
    const send = makeSender(t, 'shh');
    // restart the anchors from the receiver's last good one: the chain since then was rewritten in the test before
    await auditWrite(ctx.db, { actor: 'admin', action: 'check.create', target: 'n' });
    const r = await streamOnce(ctx.db, t, send, { anchorDue: true });
    assert.equal(r.sent, 1, 'events still go out');
    assert.equal(r.anchored, null);
    assert.match(r.broken!.reason, /hash kept/);
    assert.match((await streamStatus(ctx.db))!.last_error!, /broken at event/);
    const last = JSON.parse(rx.bodies.at(-1)!.body);
    assert.ok(last.chain_broken, 'the receiver is told');
    assert.match(last.chain_broken.reason, /hash kept/);
  });

  it('a new receiver gets the whole log', async () => {
    const rx2 = receiver();
    const u2 = await rx2.start();
    try {
      const t = target(u2);
      await streamOnce(ctx.db, t, makeSender(t, ''), { anchorDue: false });
      const n = Number((await ctx.db.query('SELECT count(*) FROM audit_log')).rows[0].count);
      assert.equal(rx2.events().length, n);
    } finally {
      await rx2.close();
    }
  });

  it('sends a new event within seconds of it being written, without waiting for the next tick', async () => {
    const rx3 = receiver();
    const u3 = await rx3.start();
    const stop = startAuditStream(ctx.db, {
      auditStreamUrl: u3,
      auditStreamSecret: 's',
      auditAnchorMinutes: 60,
    });
    try {
      for (let i = 0; i < 50 && (await streamStatus(ctx.db))!.to !== target(u3).label; i++)
        await wait(100);
      for (let i = 0; i < 50 && (await streamStatus(ctx.db))!.behind > 0; i++) await wait(100); // the first pass sends the log so far
      const before_ = rx3.events().length;
      await auditWrite(ctx.db, { actor: 'admin', action: 'agent.delete', target: 'fresh' });
      await auditSettled();
      for (let i = 0; i < 40 && rx3.events().length === before_; i++) await wait(100);
      assert.equal(rx3.events().length, before_ + 1);
    } finally {
      stop();
      await rx3.close();
    }
  });

  it('speaks syslog: RFC 5424 frames with octet counting, each event as a CEF line', async () => {
    let got = '';
    const srv = net.createServer((s) => s.on('data', (d) => (got += d)));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const t = target(`syslog://127.0.0.1:${(srv.address() as AddressInfo).port}`);
      const rows = (await ctx.db.query('SELECT * FROM audit_log ORDER BY id LIMIT 2')).rows;
      await makeSender(t, '')(rows, {
        anchor: { id: 7, hash: 'a'.repeat(64), time: new Date().toISOString(), checked: 3 },
      });
      for (let i = 0; i < 20 && !got.includes('audit.anchor'); i++) await wait(50);
      const frames: string[] = [];
      let rest = Buffer.from(got);
      while (rest.length) {
        const sp = rest.indexOf(0x20);
        const n = Number(rest.subarray(0, sp).toString());
        frames.push(rest.subarray(sp + 1, sp + 1 + n).toString());
        rest = rest.subarray(sp + 1 + n);
      }
      assert.equal(frames.length, 3, JSON.stringify(frames).slice(0, 1500));
      assert.match(
        frames[0],
        /^<10[89]>1 \d{4}-\d\d-\d\dT[\d:.]+Z \S+ vantageprobe \d+ audit - CEF:0\|VantageProbe\|/,
      );
      assert.match(
        frames[2],
        / anchor - CEF:0\|VantageProbe\|VantageProbe\|1\|audit\.anchor\|.*externalId=7 cs5Label=hash cs5=a{64}/,
      );
      assert.equal(
        syslogFrame('x', 5, 'é').split(' ')[0],
        String(Buffer.byteLength(syslogFrame('x', 5, 'é').replace(/^\d+ /, ''))),
      );
    } finally {
      srv.close();
    }
  });

  // last: makeApp starts the test database again, so it goes after everything that uses ctx
  it('never lets audit retention delete an event the receiver does not have yet', async () => {
    const c2 = await makeApp({ auditRetentionDays: 1, auditStreamUrl: url });
    try {
      for (let i = 0; i < 3; i++)
        await auditWrite(c2.db, { actor: 'a', action: 'x.y', target: `${i}` });
      await c2.db.query("UPDATE audit_log SET ts = now() - interval '5 days'");
      const t = target(url);
      await streamOnce(c2.db, t, makeSender(t, ''), { anchorDue: false, maxBatches: 0 });
      await retentionTick(c2.db, c2.cfg);
      assert.ok(
        Number((await c2.db.query('SELECT count(*) FROM audit_log')).rows[0].count) >= 3,
        'unsent events stay',
      );
      await streamOnce(c2.db, t, makeSender(t, ''), { anchorDue: false });
      await retentionTick(c2.db, c2.cfg);
      assert.equal(Number((await c2.db.query('SELECT count(*) FROM audit_log')).rows[0].count), 0);
    } finally {
      await c2.close();
    }
  });
});
