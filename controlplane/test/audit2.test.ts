import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, type TestCtx } from './helpers';
import { auditSettled, canonical, rowHash, verifyChain } from '../src/audit';
import { diff, sanitizeBody, safeValue } from '../src/auditsnap';

describe('advisory locks', () => {
  it('uses a different number for every lock, so one feature can never wait on another', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = path.resolve(__dirname, '..', '..', 'src');
    const seen = new Map<string, string>();
    for (const f of fs.readdirSync(src).filter((x) => x.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(src, f), 'utf8');
      if (!/advisory/.test(text)) continue;
      for (const m of text.matchAll(
        /(?:const\s+LOCK\s*=\s*|advisory_(?:x?act_)?lock\()\s*(\d{5,})/g,
      )) {
        const prev = seen.get(m[1]);
        if (prev && prev !== f) assert.fail(`lock ${m[1]} is used by both ${prev} and ${f}`);
        seen.set(m[1], f);
      }
    }
    assert.ok(seen.size >= 3, `expected to find the locks, found ${[...seen.keys()].join(',')}`);
  });
});

describe('field-level differences', () => {
  it('lists only what changed, walks nested values, and shows created and removed things as fields', () => {
    assert.deepEqual(
      diff(
        { a: 1, b: 'x', c: { d: 1, e: 2 }, tags: ['a'] },
        { a: 1, b: 'y', c: { d: 1, e: 3 }, tags: ['a', 'b'] },
      ),
      [
        { field: 'b', from: 'x', to: 'y' },
        { field: 'c.e', from: 2, to: 3 },
        { field: 'tags', from: ['a'], to: ['a', 'b'] },
      ],
    );
    assert.deepEqual(diff({}, { name: 'n', config: { x: 1 } }), [
      { field: 'name', from: null, to: 'n' },
      { field: 'config.x', from: null, to: 1 },
    ]);
    assert.deepEqual(diff({ name: 'n' }, {}), [{ field: 'name', from: 'n', to: null }]);
    assert.deepEqual(diff({ a: 1 }, { a: 1 }), []);
  });
  it('never lets a secret, a hash or a credential in a URL into the log', () => {
    assert.equal(safeValue('password_hash', 'abc'), '[redacted]');
    assert.equal(safeValue('token', 'x'), '[redacted]');
    assert.deepEqual(safeValue('headers', { authorization: 'Bearer z', accept: 'x' }), {
      authorization: '[redacted]',
      accept: 'x',
    });
    assert.equal(
      safeValue('proxy', 'http://user:pw@proxy.corp:3128'),
      'http://[redacted]@proxy.corp:3128',
    );
    assert.deepEqual(
      sanitizeBody({ name: 'n', password: 'p', api_key: 'k', value: 'v', note: 'x'.repeat(500) }),
      {
        name: 'n',
        password: '[not recorded]',
        api_key: '[not recorded]',
        value: '[not recorded]',
        note: 'x'.repeat(300),
      },
    );
  });
  it('hashes the same data to the same chain link whatever the key order', () => {
    assert.equal(
      canonical({ b: 1, a: [2, { d: 1, c: 2 }] }),
      canonical({ a: [2, { c: 2, d: 1 }], b: 1 }),
    );
    const r = {
      ts: new Date('2026-01-01T00:00:00Z'),
      org_id: null,
      actor: 'a',
      actor_type: 'user',
      action: 'x',
      outcome: 'success',
      resource_type: null,
      resource_id: null,
      resource_name: null,
      target: null,
      detail: null,
      ip: null,
      changes: null,
      before: null,
      after: null,
      submitted: null,
      method: null,
      path: null,
      status: null,
      request_id: null,
      user_agent: null,
    };
    assert.notEqual(rowHash(null, r), rowHash('prev', r));
    assert.notEqual(rowHash(null, r), rowHash(null, { ...r, actor: 'b' }));
  });
});

describe('the audit log', () => {
  let ctx: TestCtx;
  let checkId: string;
  let n = 0;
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
  const get = (url: string, headers: Record<string, string> = ADMIN) =>
    ctx.app.inject({ method: 'GET', url, headers });
  const last = async (action: string) =>
    (
      await ctx.db.query(`SELECT * FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1`, [
        action,
      ])
    ).rows[0];
  // The log is written after the response has gone out: give the hook a moment to start, then wait for every write to finish.
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 30));
    await auditSettled();
  };
  const editCheck = (over: Record<string, string>) =>
    post(`/checks/${checkId}`, {
      name: 'Shop',
      type: 'http',
      target: 'https://shop.example.com',
      interval_seconds: '60',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
      ...over,
    });
  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    checkId = (await ctx.db.query('SELECT id FROM checks')).rows[0].id;
    await settle();
  });
  after(async () => {
    await ctx.close();
  });

  it('records a created thing with everything it was created with', async () => {
    const e = await last('check.create');
    assert.equal(e.actor, 'admin');
    assert.equal(e.actor_type, 'user');
    assert.equal(e.outcome, 'success');
    assert.equal(e.resource_type, 'check');
    assert.equal(e.resource_id, checkId);
    assert.equal(e.resource_name, 'Shop');
    assert.equal(e.before, null);
    assert.equal(e.after.target, 'https://shop.example.com');
    assert.ok(
      e.changes.some(
        (c: { field: string; from: unknown; to: unknown }) =>
          c.field === 'interval_seconds' && c.from === null && c.to === 30,
      ),
    );
    assert.equal(e.method, 'POST');
    assert.equal(e.path, '/checks');
    assert.ok(e.request_id);
    assert.ok(e.ip !== undefined);
    assert.match(e.hash, /^[0-9a-f]{64}$/);
  });

  it('records an edit as exactly the fields that changed, before and after', async () => {
    await editCheck({ interval_seconds: '120', target: 'https://shop.example.com/health' });
    await settle();
    const e = await last('check.update');
    assert.deepEqual(e.changes.map((c: { field: string }) => c.field).sort(), [
      'interval_seconds',
      'target',
    ]);
    const i = e.changes.find((c: { field: string }) => c.field === 'interval_seconds');
    assert.deepEqual([i.from, i.to], [30, 120]);
    assert.equal(e.before.interval_seconds, 30);
    assert.equal(e.after.interval_seconds, 120);
    assert.equal(e.resource_name, 'Shop');
    await editCheck({ interval_seconds: '120', target: 'https://shop.example.com/health' });
    await settle();
    assert.deepEqual(
      (await last('check.update')).changes ?? [],
      [],
      'saving without changing anything records no field changes',
    );
  });

  it('records a delete with what was removed, and keeps the name of the thing that is gone', async () => {
    await addCheckVia(ctx, { name: 'Temp', slug: 'temp', target: 'https://temp.example.com' });
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'temp'`)).rows[0].id;
    await post(`/checks/${id}/delete`, {});
    await settle();
    const e = await last('check.delete');
    assert.equal(e.resource_name, 'Temp');
    assert.equal(e.after, null);
    assert.equal(e.before.target, 'https://temp.example.com');
    assert.ok(e.changes.every((c: { to: unknown }) => c.to === null));
  });

  it('records the name of a secret and that it changed, never its value; same for a variable', async () => {
    await post('/settings/secrets', { name: 'api_tok', value: 'sup3r-s3cret-one' });
    await settle();
    await post('/settings/secrets', { name: 'api_tok', value: 'sup3r-s3cret-two' });
    await settle();
    const rows = (
      await ctx.db.query(`SELECT * FROM audit_log WHERE action = 'secret.save' ORDER BY id`)
    ).rows;
    assert.equal(rows.length, 2);
    assert.ok(!JSON.stringify(rows).includes('sup3r'), 'no secret value anywhere in the log');
    assert.equal(rows[1].resource_name, 'API_TOK');
    assert.equal(rows[1].changes.length, 1);
    assert.notEqual(
      rows[1].changes[0].from,
      rows[1].changes[0].to,
      'the change is visible without the value',
    );
    await post('/variables/set', { name: 'BASE_HOST', value: 'https://one.example.com' });
    await settle();
    await post('/variables/set', { name: 'BASE_HOST', value: 'https://two.example.com' });
    await settle();
    const v = await last('variable.save');
    assert.ok(!JSON.stringify(v).includes('example.com'));
    assert.equal(v.changes.length, 1);
  });

  it('records a channel by its host, never its full address', async () => {
    await post('/alerts/channels', {
      name: 'Pager',
      kind: 'webhook',
      url: 'https://hooks.test/services/T000/B000/XXXSECRETPATH',
    });
    await settle();
    const e = await last('alert_channel.create');
    const s = JSON.stringify(e);
    assert.ok(!s.includes('XXXSECRETPATH'), 'the path of a webhook address is a secret too');
    assert.equal(e.after.signed, false);
    assert.equal(e.after.url_host, 'hooks.test');
  });

  it('records who was not allowed to do what, and that nothing changed', async () => {
    assert.equal((await post(`/checks/${checkId}/toggle`, {}, VIEWER)).statusCode, 403);
    await settle();
    const e = await last('check.pause_resume');
    assert.equal(e.outcome, 'denied');
    assert.equal(e.actor, 'viewer');
    assert.equal(e.status, 403);
    assert.equal(e.resource_type, 'check');
    assert.equal(e.changes, null);
    assert.equal(
      (await ctx.db.query('SELECT enabled FROM checks WHERE id = $1', [checkId])).rows[0].enabled,
      true,
    );
  });

  it('records changes made through the API with the token as the actor, field by field', async () => {
    const t = await post('/settings/tokens', { name: 'terraform', role: 'admin' });
    const auth = { authorization: `Bearer ${/cs_[A-Za-z0-9_-]+/.exec(t.body)![0]}` };
    const r = await ctx.app.inject({
      method: 'PUT',
      url: `/api/v1/org/checks/${checkId}`,
      headers: auth,
      payload: {
        name: 'Shop',
        type: 'http',
        target: 'https://shop.example.com/health',
        interval_seconds: 300,
        timeout_seconds: 30,
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    await settle();
    const e = await last('check.update');
    assert.equal(e.actor, 'token:terraform');
    assert.equal(e.actor_type, 'token');
    assert.ok(
      e.changes.some(
        (c: { field: string; to: unknown }) => c.field === 'interval_seconds' && c.to === 300,
      ),
    );
    const created = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/org/checks',
      headers: auth,
      payload: {
        name: 'Via API',
        type: 'http',
        target: 'https://api.example.com',
        interval_seconds: 60,
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    await settle();
    const c = await last('check.create');
    assert.equal(c.actor, 'token:terraform');
    assert.equal(c.resource_name, 'Via API');
    assert.equal(c.resource_id, created.json().id);
    assert.ok(c.after);
  });

  it('chains every event to the one before, and says exactly where the chain was broken', async () => {
    const ok = await verifyChain(ctx.db);
    assert.equal(ok.ok, true);
    assert.ok(ok.checked >= 8);
    assert.match(ok.head!, /^[0-9a-f]{64}$/);
    const rows = (
      await ctx.db.query(`SELECT id FROM audit_log WHERE hash IS NOT NULL ORDER BY id`)
    ).rows.map((r) => Number(r.id));
    const victim = rows[3];
    await ctx.db.query(`UPDATE audit_log SET actor = 'mallory' WHERE id = $1`, [victim]);
    const edited = await verifyChain(ctx.db);
    assert.equal(edited.ok, false);
    assert.equal(edited.brokenAt!.id, victim);
    assert.match(edited.brokenAt!.reason, /changed/);
    await ctx.db.query(`UPDATE audit_log SET actor = 'admin' WHERE id = $1`, [victim]);
    assert.equal((await verifyChain(ctx.db)).ok, true, 'putting it back restores the chain');
    const saved = (await ctx.db.query(`SELECT * FROM audit_log WHERE id = $1`, [rows[5]])).rows[0];
    await ctx.db.query(`DELETE FROM audit_log WHERE id = $1`, [rows[5]]);
    const removed = await verifyChain(ctx.db);
    assert.equal(removed.ok, false);
    assert.equal(removed.brokenAt!.id, rows[6]);
    assert.match(removed.brokenAt!.reason, /removed or altered/);
    const cols = Object.keys(saved);
    await ctx.db.query(
      `INSERT INTO audit_log (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})`,
      cols.map((c) =>
        typeof saved[c] === 'object' && saved[c] !== null && !(saved[c] instanceof Date)
          ? JSON.stringify(saved[c])
          : saved[c],
      ),
    );
    assert.equal((await verifyChain(ctx.db)).ok, true);
    assert.equal((await get('/audit/verify')).json().ok, true);
    assert.equal((await get('/audit/verify', VIEWER)).statusCode, 403);
  });

  it('filters by who, what, thing, outcome, period and any word, and pages through', async () => {
    const pageOf = async (q: string) => (await get(`/audit?${q}`)).body;
    assert.match(await pageOf('outcome=denied'), /check\.pause_resume/);
    assert.doesNotMatch(await pageOf('outcome=denied'), /check\.delete/);
    assert.match(await pageOf('actor_type=token'), /token:terraform/);
    assert.doesNotMatch(await pageOf('actor_type=token'), /alert_channel\.create/);
    assert.match(await pageOf('resource_type=alert_channel'), /Pager/);
    assert.doesNotMatch(await pageOf('resource_type=alert_channel'), /Temp/);
    assert.match(
      await pageOf('q=interval_seconds'),
      /check\.update/,
      'a field name finds the edits that changed it',
    );
    assert.match(await pageOf('action=secret'), /API_TOK/);
    assert.match(await pageOf('range=1h'), /check\.create/);
    assert.doesNotMatch(
      await pageOf(`from=${new Date(Date.now() + 86400_000).toISOString()}&range=`),
      /check\.create/,
      'a period in the future has nothing',
    );
    assert.doesNotMatch(
      await pageOf("q=%25' OR 1=1 --"),
      /check\.create/,
      'what is typed is a parameter, not SQL',
    );
  });

  it('shows one event in full: who, from where, the diff, the request and the chain', async () => {
    const e = await last('check.update');
    const body = (await get(`/audit/${e.id}`)).body;
    assert.match(body, /What changed/);
    assert.match(body, /interval_seconds/);
    assert.match(body, /Integrity/);
    assert.match(body, new RegExp(e.hash));
    assert.match(body, /(PUT|POST) \/(api\/v1\/org\/)?checks\//);
    assert.equal((await get(`/audit/${e.id}`, VIEWER)).statusCode, 403);
    assert.equal((await get('/audit/999999')).statusCode, 404);
    assert.equal((await get('/audit/abc')).statusCode, 404);
    const denied = await last('check.pause_resume');
    assert.match((await get(`/audit/${denied.id}`)).body, /Not allowed/);
  });

  it('exports what the filters show as CSV and one JSON event per line, and a log shipper can follow it with a cursor', async () => {
    const csv = (await get('/audit.csv?action=check')).body;
    assert.match(csv.split('\n')[0], /^time,team,person,actor_type,action,outcome,resource_type/);
    assert.match(csv, /interval_seconds: 30 -> 120/);
    const nd = (await get('/audit.json?resource_type=alert_channel')).body
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(nd.length >= 1 && nd.every((x) => x.resource.type === 'alert_channel'));
    assert.ok(nd[0].hash);
    const t = await post('/settings/tokens', { name: 'siem', role: 'admin' });
    const auth = { authorization: `Bearer ${/cs_[A-Za-z0-9_-]+/.exec(t.body)![0]}` };
    const first = (
      await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/org/audit?after=0&limit=3',
        headers: auth,
      })
    ).json();
    assert.equal(first.events.length, 3);
    assert.ok(
      first.events[0].id < first.events[1].id,
      'oldest first so a shipper can keep a cursor',
    );
    const next = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/org/audit?after=${first.next}&limit=3`,
        headers: auth,
      })
    ).json();
    assert.ok(next.events[0].id > first.next);
    const ro = await post('/settings/tokens', { name: 'ro', role: 'viewer' });
    assert.equal(
      (
        await ctx.app.inject({
          method: 'GET',
          url: '/api/v1/org/audit',
          headers: { authorization: `Bearer ${/cs_[A-Za-z0-9_-]+/.exec(ro.body)![0]}` },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await ctx.app.inject({ method: 'GET', url: '/api/v1/org/audit/verify', headers: auth })
      ).json().ok,
      true,
    );
  });

  it('can drop old events by age, and the chain still verifies from the oldest one kept', async () => {
    const { retentionTick } = await import('../src/scheduler');
    await ctx.db.query(
      `UPDATE audit_log SET ts = ts - interval '400 days' WHERE id <= (SELECT id FROM audit_log ORDER BY id OFFSET 4 LIMIT 1)`,
    );
    const before = (await ctx.db.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
    await retentionTick(ctx.db, { ...ctx.cfg, auditRetentionDays: 365 });
    const after = (await ctx.db.query('SELECT count(*)::int AS n FROM audit_log')).rows[0].n;
    assert.ok(after < before && after > 0, `${before} -> ${after}`);
    const v = await verifyChain(ctx.db);
    assert.equal(v.ok, true, 'the chain starts at the oldest event kept and still verifies');
    assert.equal(v.checked, after);
  });

  it('keeps events about logins, failed or not, in the same chain', async () => {
    await ctx.app.inject({
      method: 'POST',
      url: '/login',
      headers: form,
      payload: enc({ username: 'nobody', password: 'wrong-wrong-1' }),
    });
    await settle();
    const e = await last('login.failed');
    assert.equal(e.outcome, 'failed');
    assert.ok(e.hash);
    assert.equal((await verifyChain(ctx.db)).ok, true);
    n++;
    assert.ok(n);
  });
});
