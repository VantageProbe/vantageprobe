import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha256, newToken } from '../src/auth';
import { ADMIN, basic, enc, form, makeApp, type TestCtx } from './helpers';
import { scheduleTick } from '../src/scheduler';
import { cleanAddress, parsePaths, readEcho, storedPaths } from '../src/a2a';
import { arc, firewallRules, loadMesh, meshEdges } from '../src/meshpage';
import { assertHas, assertText } from './dom';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('what an agent says about its responder, and what it reports back', () => {
  it('reads a port and an address, and treats anything else as no responder', () => {
    assert.deepEqual(readEcho({ echo: { port: 7070, address: '10.1.2.3' } }), {
      port: 7070,
      address: '10.1.2.3',
    });
    assert.deepEqual(readEcho({ echo: { port: '7070', address: 'Dallas-DC.Example.COM' } }), {
      port: 7070,
      address: 'dallas-dc.example.com',
    });
    assert.deepEqual(readEcho({ echo: { port: 7070 } }), { port: 7070, address: null });
    assert.deepEqual(readEcho({ echo: { port: 7070, address: 'not an address!' } }), {
      port: 7070,
      address: null,
    });
    for (const bad of [
      null,
      undefined,
      {},
      { echo: null },
      { echo: 'x' },
      { echo: { port: 0 } },
      { echo: { port: 70000 } },
      { echo: { port: 'x' } },
      { echo: { port: 1.5 } },
    ])
      assert.deepEqual(readEcho(bad), { port: null, address: null }, JSON.stringify(bad));
    assert.equal(cleanAddress('2001:db8::1'), '2001:db8::1');
    assert.equal(cleanAddress('a'.repeat(300)), null);
    assert.equal(cleanAddress('x y'), null);
    assert.equal(cleanAddress(5), null);
  });
  it('cleans the results of each path', () => {
    const p = parsePaths([
      {
        id: UUID(1),
        name: 'fra',
        host: '10.0.0.1',
        port: 7070,
        status: 'ok',
        rtt_avg_ms: 12.34,
        rtt_min_ms: 11,
        rtt_max_ms: 15,
        jitter_ms: 1,
        mos: 4.4,
        loss_pct: 0,
        loss_fwd_pct: 0,
        loss_ret_pct: 0,
        directional: true,
        sent: 50,
        received: 50,
      },
      {
        id: UUID(2),
        name: 'sin',
        host: '10.0.0.2',
        port: 7070,
        status: 'unreachable',
        class: 'filtered',
        error: 'no answer\u0000 here',
        loss_pct: 100,
        rtt_avg_ms: 999,
      },
      { id: 'nope', host: 'x', status: 'ok' },
      { id: UUID(3), host: '' },
      'junk',
      null,
      {
        id: UUID(4),
        host: 'h',
        port: 1,
        status: 'weird',
        class: 'weird',
        loss_pct: 'x',
        loss_fwd_pct: 50,
        directional: false,
      },
    ])!;
    assert.equal(p.length, 3);
    assert.deepEqual([p[0].rtt, p[0].fwd, p[0].ret, p[0].status], [12.3, 0, 0, 'ok']);
    assert.deepEqual(
      [p[1].status, p[1].class, p[1].rtt, p[1].loss, p[1].error],
      ['unreachable', 'filtered', null, 100, 'no answer  here'],
      'an unreachable path has no round trip, whatever was sent',
    );
    assert.deepEqual(
      [p[2].status, p[2].class, p[2].fwd, p[2].loss],
      ['unreachable', '', null, 100],
      'unknown status is unreachable, and direction is only kept when the agent measured it',
    );
    assert.equal(
      parsePaths(
        Array.from({ length: 300 }, (_, i) => ({ id: UUID(i + 10), host: 'h', status: 'ok' })),
      )!.length,
      200,
    );
    assert.equal(parsePaths('x'), undefined);
    assert.equal(parsePaths(undefined), undefined);
  });
  it('keeps the delay each way only when the other agent stamped its packets', () => {
    const base = {
      id: UUID(1),
      name: 'a',
      host: '10.0.0.1',
      port: 7070,
      status: 'ok',
      rtt_avg_ms: 10,
    };
    const [on] = parsePaths([
      {
        ...base,
        one_way_est_ms: 4.8,
        delay_per_direction: true,
        delay_spread_fwd_ms: 0.5,
        delay_spread_ret_ms: 12.3,
      },
    ]) as any[];
    assert.equal(on.oneWay, 4.8);
    assert.equal(on.spreadFwd, 0.5);
    assert.equal(on.spreadRet, 12.3);
    const [off] = parsePaths([
      { ...base, delay_spread_fwd_ms: 9, delay_spread_ret_ms: 9 },
    ]) as any[];
    assert.equal(off.spreadFwd, null, 'a spread without the flag is not trusted');
    assert.deepEqual(storedPaths([on])[0].spreadRet, 12.3);
  });

  it('reads back what it stored, and survives damaged rows', () => {
    const stored = parsePaths([
      {
        id: UUID(1),
        name: 'fra',
        host: '10.0.0.1',
        port: 7070,
        status: 'bad',
        error: 'loss',
        rtt_avg_ms: 12.34,
        jitter_ms: 2,
        loss_pct: 8,
        loss_fwd_pct: 0,
        loss_ret_pct: 8,
        directional: true,
        sent: 50,
        received: 46,
      },
    ])!;
    assert.deepEqual(
      storedPaths(JSON.parse(JSON.stringify(stored))),
      stored,
      'a round trip through the database changes nothing',
    );
    assert.deepEqual(
      storedPaths([
        { id: UUID(2), host: 'h', rtt: 'x', loss: 500, status: 'weird', fwd: 'y' },
        null,
        'x',
        { id: 'bad', host: 'h' },
      ]).map((p) => [p.status, p.rtt, p.loss, p.fwd]),
      [['unreachable', null, 100, null]],
    );
    assert.deepEqual(storedPaths(undefined), []);
    assert.deepEqual(storedPaths('x'), []);
  });
});

describe('agent-to-agent tests on the control plane', () => {
  let ctx: TestCtx;
  let org = '';
  let checkId = '';
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const post = (url: string, body: Record<string, string | string[]>, headers = ADMIN) =>
    ctx.app.inject({ method: 'POST', url, headers: { ...headers, ...form }, payload: enc(body) });
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });
  const beat = (agent: string, echo?: Record<string, unknown>, ip = '203.0.113.1') =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: { authorization: `Bearer ${tokens[agent]}` },
      remoteAddress: ip,
      payload: { version: '0.3.0', hostname: agent, ...(echo ? { echo } : {}) },
    });

  before(async () => {
    ctx = await makeApp();
    org = (await q('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    await q(`UPDATE agents SET name = 'fra' WHERE name = 'local'`);
    ids.fra = (await q(`SELECT id FROM agents WHERE name = 'fra'`)).rows[0].id;
    tokens.fra = 'syn_testtoken_local';
    for (const n of ['sin', 'dal', 'quiet']) {
      tokens[n] = newToken();
      ids[n] = (
        await q(
          `INSERT INTO agents (name, site, token_hash, org_id) VALUES ($1,$1,$2,$3) RETURNING id`,
          [n, sha256(tokens[n]), org],
        )
      ).rows[0].id;
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('records the responder and the address an agent connects from, and returns the team key', async () => {
    const r = await beat('fra', { port: 7070 }, '203.0.113.11');
    assert.equal(r.statusCode, 200);
    const key = (r.json() as { echo_key: string }).echo_key;
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(
      (await q('SELECT echo_key FROM orgs WHERE id = $1', [org])).rows[0].echo_key,
      key,
      "the key is the team's own",
    );
    assert.equal(
      (
        (await beat('sin', { port: 7070, address: '10.20.0.5' }, '203.0.113.12')).json() as {
          echo_key: string;
        }
      ).echo_key,
      key,
      'every agent of the team gets the same key',
    );
    await beat('dal', { port: 7071 }, '203.0.113.13');
    await beat('quiet', undefined, '203.0.113.14');
    const a = Object.fromEntries(
      (
        await q('SELECT name, echo_port, echo_address, seen_ip FROM agents WHERE org_id = $1', [
          org,
        ])
      ).rows.map((x) => [x.name, x]),
    );
    assert.deepEqual(
      [a.fra.echo_port, a.fra.echo_address, a.fra.seen_ip],
      [7070, null, '203.0.113.11'],
    );
    assert.deepEqual([a.sin.echo_port, a.sin.echo_address], [7070, '10.20.0.5']);
    assert.equal(a.quiet.echo_port, null);
    await beat('dal', undefined, '203.0.113.13');
    assert.equal(
      (await q(`SELECT echo_port FROM agents WHERE name = 'dal'`)).rows[0].echo_port,
      null,
      'turning the responder off is noticed',
    );
    await beat('dal', { port: 7071 }, '203.0.113.13');
  });

  it('keeps another team out of the key and the peers', async () => {
    const other = (await q(`INSERT INTO orgs (slug, name) VALUES ('other','Other') RETURNING id`))
      .rows[0].id;
    const t = newToken();
    await q(
      `INSERT INTO agents (name, site, token_hash, org_id, echo_port, seen_ip, last_seen) VALUES ('theirs','x',$1,$2,7070,'198.51.100.9', now())`,
      [sha256(t), other],
    );
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: { authorization: `Bearer ${t}` },
      payload: { version: '1', hostname: 'h', echo: { port: 7070 } },
    });
    const theirs = (r.json() as { echo_key: string }).echo_key;
    assert.notEqual(
      theirs,
      (await q('SELECT echo_key FROM orgs WHERE id = $1', [org])).rows[0].echo_key,
    );
  });

  it('creates the check without a target, and refuses bad settings', async () => {
    const base = {
      name: 'Mesh',
      slug: 'mesh',
      type: 'a2a',
      interval_seconds: '60',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
    };
    const ok = await post('/checks', {
      ...base,
      cfg_peers_mode: 'all',
      cfg_packets: '40',
      cfg_max_loss_pct: '3',
      cfg_max_rtt_ms: '250',
      cfg_throughput: 'on',
    });
    assert.equal(ok.statusCode, 302, ok.body);
    const c = (await q(`SELECT id, target, config FROM checks WHERE slug = 'mesh'`)).rows[0];
    checkId = c.id;
    assert.equal(c.target, 'agents');
    assert.deepEqual(
      [
        c.config.peers_mode,
        c.config.packets,
        c.config.max_loss_pct,
        c.config.max_rtt_ms,
        c.config.throughput,
      ],
      ['all', 40, 3, 250, true],
    );
    for (const [more, re] of [
      [{ cfg_peers_mode: 'pick' }, /Pick at least one agent/],
      [{ cfg_peers_mode: 'some' }, /every other agent, or pick/],
      [{ cfg_packets: '5' }, /10 to 500/],
      [{ cfg_interval_ms: '1' }, /5 to 1000/],
      [{ cfg_max_loss_pct: '150' }, /0 to 100/],
      [{ cfg_max_rtt_ms: '-1' }, /Round-trip limit/],
    ] as [Record<string, string>, RegExp][]) {
      const r = await post('/checks', { ...base, slug: 'bad', name: 'Bad', ...more });
      assert.equal(r.statusCode, 400, JSON.stringify(more));
      assert.match(r.body, re);
    }
    const pick = await post('/checks', {
      ...base,
      slug: 'picked',
      name: 'Picked',
      cfg_peers_mode: 'pick',
      cfg_peer_ids: [ids.sin, 'junk', ids.dal],
    });
    assert.equal(pick.statusCode, 302);
    assert.deepEqual(
      (await q(`SELECT config FROM checks WHERE slug = 'picked'`)).rows[0].config.peer_ids,
      [ids.sin, ids.dal],
    );
  });

  /** Leases every waiting job once and returns the one for `slug`, as the agent would see it. Jobs only looked at are closed, so the next call finds work again; `keepOpen` leaves the returned one for a result. */
  async function lease(agent: string, slug = 'mesh', keepOpen = false) {
    await q(
      `UPDATE jobs SET scheduled_for = now() - interval '1 hour' WHERE status IN ('done','expired')`,
    );
    await scheduleTick(ctx.db);
    const got: {
      job_id: number;
      check: {
        slug: string;
        config: {
          peers?: { id: string; name: string; host: string; port: number; key: string }[];
          peers_mode?: string;
        };
      };
    }[] = [];
    for (let i = 0; i < 30; i++) {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: { authorization: `Bearer ${tokens[agent]}` },
      });
      if (r.statusCode !== 200) break;
      got.push(r.json());
    }
    const want = got.find((j) => j.check.slug === slug);
    const close = got.filter((j) => !(keepOpen && j === want)).map((j) => j.job_id);
    if (close.length)
      await q(`UPDATE jobs SET status = 'done', finished_at = now() WHERE id = ANY($1)`, [close]);
    return want;
  }

  it('hands each agent the others that listen, with the address to use and the team key, and never itself', async () => {
    const key = (await q('SELECT echo_key FROM orgs WHERE id = $1', [org])).rows[0].echo_key;
    const job = await lease('fra');
    assert.ok(job, 'a job for fra');
    const peers = job.check.config.peers!;
    assert.deepEqual(
      peers.map((p) => [p.name, p.host, p.port]),
      [
        ['dal', '203.0.113.13', 7071],
        ['sin', '10.20.0.5', 7070],
      ],
      'ordered by name; the declared address wins over the one the server saw; not itself, not the agent that is not listening',
    );
    assert.ok(peers.every((p) => p.key === key));
    assert.ok(!peers.some((p) => p.name === 'quiet' || p.name === 'fra'));
  });

  it('leaves out agents that are off, gone quiet, or in the middle of nothing, and respects a picked list', async () => {
    await q(`UPDATE agents SET enabled = false WHERE name = 'dal'`);
    let peers = (await lease('fra'))!.check.config.peers!;
    assert.deepEqual(
      peers.map((p) => p.name),
      ['sin'],
    );
    await q(
      `UPDATE agents SET enabled = true, last_seen = now() - interval '30 minutes' WHERE name = 'dal'`,
    );
    peers = (await lease('fra'))!.check.config.peers!;
    assert.deepEqual(
      peers.map((p) => p.name),
      ['sin'],
      'not seen for 30 minutes',
    );
    await q(`UPDATE agents SET last_seen = now() WHERE name = 'dal'`);
    const picked = await lease('fra', 'picked');
    assert.deepEqual(
      picked!.check.config.peers!.map((p) => p.name),
      ['dal', 'sin'],
    );
    await q(
      `UPDATE checks SET config = config || jsonb_build_object('peer_ids', jsonb_build_array($1::text)) WHERE slug = 'picked'`,
      [ids.sin],
    );
    assert.deepEqual(
      (await lease('fra', 'picked'))!.check.config.peers!.map((p) => p.name),
      ['sin'],
    );
  });

  async function report(
    agent: string,
    status: 'passed' | 'failed',
    peers: Record<string, unknown>[],
    extra: Record<string, unknown> = {},
  ) {
    const job = await lease(agent, 'mesh', true);
    assert.ok(
      job,
      `a job for ${agent}: ${JSON.stringify((await q('SELECT j.status, j.scheduled_for, c.slug FROM jobs j JOIN checks c ON c.id = j.check_id WHERE j.agent_id = $1', [ids[agent]])).rows)}`,
    );
    const worst = Math.max(0, ...peers.map((p) => Number(p.loss_pct ?? 0)));
    const r = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/results',
      headers: { authorization: `Bearer ${tokens[agent]}` },
      payload: {
        job_id: job.job_id,
        status,
        started_at: new Date().toISOString(),
        duration_ms: 1500,
        ...(status === 'failed' ? { error: '1 of 2 paths failing: sin (filtered)' } : {}),
        data: { peers, dest_loss_pct: worst, ...extra },
      },
    });
    assert.equal(r.statusCode, 200, r.body);
    return `job-${job.job_id}`;
  }
  const path = (id: string, name: string, o: Record<string, unknown> = {}) => ({
    id,
    name,
    host: '10.0.0.9',
    port: 7070,
    status: 'ok',
    class: '',
    error: '',
    sent: 50,
    received: 50,
    loss_pct: 0,
    loss_fwd_pct: 0,
    loss_ret_pct: 0,
    directional: true,
    rtt_min_ms: 10,
    rtt_avg_ms: 12,
    rtt_max_ms: 15,
    jitter_ms: 1,
    mos: 4.4,
    ...o,
  });

  it("stores the paths, uses the worst loss as the run's loss, and keeps junk out", async () => {
    const uid = await report(
      'fra',
      'failed',
      [
        path(ids.dal, 'dal'),
        path(ids.sin, 'sin', {
          status: 'unreachable',
          class: 'filtered',
          error: 'no answer',
          loss_pct: 100,
          rtt_avg_ms: 0,
        }),
        { id: 'junk', host: 'x' },
      ],
      { evil: '<script>' },
    );
    const run = (
      await q('SELECT status, error, dest_loss_pct, extra FROM runs WHERE uid = $1', [uid])
    ).rows[0];
    assert.equal(run.status, 'failed');
    assert.equal(run.dest_loss_pct, 100);
    assert.equal(run.extra.data.peers.length, 2, 'the malformed path is dropped');
    assert.equal(run.extra.data.peers[1].class, 'filtered');
    assert.equal(run.extra.data.peers[1].rtt, null);
  });

  it('draws the matrix: round trips, the path that is blocked, and what is not measured yet', async () => {
    // sin has not measured dal yet, and its path to fra loses packets on the way back only
    await report('sin', 'passed', [
      path(ids.fra, 'fra', {
        rtt_avg_ms: 168,
        loss_pct: 8,
        status: 'bad',
        error: 'packet loss 8.0% (limit 5%), mostly on the way back (0% there, 8% back)',
        loss_fwd_pct: 0,
        loss_ret_pct: 8,
      }),
    ]);
    const page = (await get(`/mesh?check=${checkId}`)).body;
    assertHas(page, 'h1', 'Mesh');
    assert.match(page, /from \\ to/);
    assertHas(page, '[title^="dal: 12 ms, loss 0%"]', undefined, 'fra measured dal');
    assertHas(
      page,
      '[title^="fra: 168 ms, loss 8%"][title*="0% there, 8% back"]',
      undefined,
      'direction is in the details',
    );
    assertHas(page, '.down[title="sin: no answer"]', 'blocked');
    assertHas(page, '.self');
    assertHas(page, '.none', '·', 'a pair nobody has measured yet');
    assert.match(page, /Paths that need attention/);
    assertText(page, 'fra → sin');
    assertText(page, 'sin → fra');
    const loss = (await get(`/mesh?check=${checkId}&metric=loss`)).body;
    assert.match(loss, />8%</);
    assert.match(loss, /Shading follows the loss/);
  });

  it('draws the mesh on the world map, one line per pair or per direction', async () => {
    const unplaced = (await get(`/mesh?check=${checkId}&view=map`)).body;
    assert.match(
      unplaced,
      /no place on the map/,
      'agents without a location are listed, not hidden',
    );
    await q(
      `UPDATE agents SET lat = v.lat, lon = v.lon FROM (VALUES ('fra', 50.1, 8.7), ('sin', 1.3, 103.8), ('dal', 32.8, -96.8)) AS v(n, lat, lon) WHERE agents.name = v.n`,
    );
    const m = await loadMesh(ctx.db, org, checkId);
    const placed = [...m.rows, ...m.cols].filter((a) => a.lat !== null);
    const worst = meshEdges(m, 'rtt', 'worst'),
      each = meshEdges(m, 'rtt', 'each');
    assert.ok(each.length >= worst.length, 'a line per direction is at least a line per pair');
    for (const e of worst) assert.ok(['ok', 'warn', 'bad', 'down'].includes(e.kind));
    const map = (await get(`/mesh?check=${checkId}&view=map`)).body;
    assertHas(map, '.wmap[data-zoom]');
    assertHas(map, 'path.mline');
    assert.ok(placed.length >= 3);
    assertHas(map, '.mk.mk-name');
    assert.match(map, /, one per direction\.|, each the worse/);
    assert.match(map, /\. Short lines/, 'the sentences are separated');
    assert.match(
      (await get(`/mesh?check=${checkId}&view=map&dir=each&metric=loss`)).body,
      /one per direction/,
    );
    const a = { lat: 40, lon: -100 } as never,
      b = { lat: 1, lon: 103 } as never;
    const c = arc(a, b, 0.15, 0.25),
      d = arc(a, b, 0.15, 0.75);
    assert.match(c.d, /^M [\d.]+ [\d.]+ Q /);
    assert.notDeepEqual(c.mid, d.mid, 'a label can sit at different points along a line');
    assert.ok(c.mid.x < d.mid.x);
    await q(`UPDATE agents SET lat = NULL, lon = NULL WHERE name IN ('fra','sin','dal')`);
  });

  it('says what to allow in a firewall, from where, and who is blocked now', async () => {
    const page = (await get(`/mesh?check=${checkId}`)).body;
    assert.match(page, /What to allow in a firewall/);
    assert.match(page, /UDP and TCP/);
    assertText(page, 'sin 10.20.0.5');
    assert.match(page, /Blocked from fra/i);
    assertText(
      page,
      /dal 203\.0\.113\.13[\s\S]*?\(seen address\)/,
      'an address the server only saw is marked, with how to change it',
    );
    const m = await loadMesh(ctx.db, org, checkId);
    const rules = firewallRules(m);
    const toSin = rules.find((r) => r.to.name === 'sin')!;
    assert.equal(toSin.port, 7070);
    assert.deepEqual(toSin.from.map((f) => f.name).sort(), ['fra']);
    assert.deepEqual(toSin.blocked, [{ from: 'fra', why: 'filtered' }]);
    assert.match(
      page,
      /203\.0\.113\.11/,
      'the addresses to allow are the ones the server sees the agents connect from',
    );
  });

  it('lists the agents that are up but not listening', async () => {
    const page = (await get(`/mesh?check=${checkId}`)).body;
    assert.match(page, /Agents that are not listening/);
    assertHas(page, 'span.chip', 'quiet');
    assert.match(page, /AGENT_ECHO_LISTEN=:7070/);
  });

  it('is visible to a viewer, empty before any check exists, and does not break on an unknown check', async () => {
    assert.equal((await get('/mesh', basic('viewer', 'viewerpass1'))).statusCode, 200);
    assert.equal((await get('/mesh?check=00000000-0000-0000-0000-000000000000')).statusCode, 200);
    assert.equal((await get('/mesh?check=junk&metric=x')).statusCode, 200);
    await q(`DELETE FROM checks WHERE type = 'a2a'`);
    const empty = (await get('/mesh')).body;
    assert.match(empty, /No agent-to-agent check yet/);
    assert.match(empty, /Create an Agent mesh check/);
  });
});
