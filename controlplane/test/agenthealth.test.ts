import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../src/auth';
import { ADMIN, AGENT_AUTH, addCheckVia, basic, enc, form, makeApp, type TestCtx } from './helpers';
import {
  agentWarnings,
  parseHealth,
  parseVersion,
  versionBehind,
  type AgentHealth,
} from '../src/agenthealth';
import { assertHas, assertLacks } from './dom';

const health = (o: Partial<AgentHealth> = {}): AgentHealth => ({
  uptime_s: 100,
  clock_skew_ms: 0,
  spool_depth: 0,
  spool_oldest_s: 0,
  tools: { mtr: true, ping: true, raw: true, browser: true, git: true },
  os: 'linux/amd64',
  usage: null,
  network: 'host',
  isolation: null,
  ...o,
});
const contained = (
  o: Partial<NonNullable<AgentHealth['isolation']>>,
): NonNullable<AgentHealth['isolation']> => ({
  root: false,
  browser_sandbox: true,
  sandbox_note: null,
  test_isolation: null,
  test_isolation_note: null,
  ...o,
});
const warn = (o: Record<string, unknown> = {}) =>
  agentWarnings({
    health: health(),
    version: '0.3.0',
    controlVersion: '0.3.0',
    needs: new Set(),
    browserWanted: false,
    browserRuns: true,
    ...o,
  } as never);

describe('an agent in a container with its own network', () => {
  it('is not flagged: running in a container is a way to deploy, and the documentation says how it affects traceroute', () => {
    for (const network of ['container', 'host', 'container+host-trace', null] as const)
      assert.deepEqual(
        warn({ health: health({ network }), needs: new Set(['traceroute', 'http']) }),
        [],
        String(network),
      );
  });
});

describe('how an agent is contained', () => {
  it('warns when Chromium runs without its sandbox, with the reason the agent gave', () => {
    const off = health({
      isolation: contained({
        root: true,
        browser_sandbox: false,
        sandbox_note: 'the agent runs as root',
      }),
    });
    const w = warn({ health: off });
    assert.equal(w.length, 1);
    assert.equal(w[0].title, 'Browser runs without its sandbox');
    assert.match(w[0].text, /the agent runs as root/);
    assert.deepEqual(
      warn({
        health: health({ isolation: contained({}) }),
      }),
      [],
    );
    assert.deepEqual(
      warn({ health: health({ isolation: null }) }),
      [],
      'an older agent says nothing',
    );
    const nobrowser = health({
      isolation: contained({ browser_sandbox: false }),
    });
    nobrowser.tools.browser = false;
    assert.deepEqual(warn({ health: nobrowser }), [], 'no browser, nothing to contain');
  });
  it('warns when browser tests are not kept apart, with the reason the agent gave', () => {
    const report = (test_isolation: boolean | undefined) =>
      parseHealth({
        tools: { browser: true },
        isolation: {
          root: false,
          browser_sandbox: true,
          test_isolation,
          test_isolation_note: test_isolation ? undefined : 'the kernel has no Landlock',
        },
      });
    const w = warn({ health: report(false) });
    assert.equal(w[0]?.title, 'Browser tests are not kept apart');
    assert.match(w[0].text, /the kernel has no Landlock/);
    assert.deepEqual(warn({ health: report(true) }), []);
    assert.deepEqual(warn({ health: report(undefined) }), [], 'an older agent says nothing');
  });
  it('keeps only the known fields, as booleans and a bounded note', () => {
    assert.deepEqual(
      parseHealth({
        isolation: {
          user: 'pwuser',
          root: false,
          browser_sandbox: false,
          sandbox_note: ' ' + 'a'.repeat(400),
          evil: 1,
        },
      })?.isolation,
      {
        root: false,
        browser_sandbox: false,
        sandbox_note: 'a'.repeat(300),
        test_isolation: null,
        test_isolation_note: null,
      },
    );
    assert.deepEqual(parseHealth({ isolation: { root: 'yes' } })?.isolation, {
      root: null,
      browser_sandbox: null,
      sandbox_note: null,
      test_isolation: null,
      test_isolation_note: null,
    });
    assert.equal(parseHealth({ isolation: [1] })?.isolation, null);
  });
  it('reads the same after being stored and read again', () => {
    const once = parseHealth({
      tools: { browser: true },
      isolation: { root: false, browser_sandbox: false, sandbox_note: 'no user namespaces' },
    });
    assert.deepEqual(parseHealth(JSON.parse(JSON.stringify(once))), once);
    assert.equal(
      warn({ health: parseHealth(JSON.parse(JSON.stringify(once))) })[0]?.title,
      'Browser runs without its sandbox',
    );
  });
});

describe('what an agent reports about itself', () => {
  it('keeps known fields, bounds the numbers and drops the rest', () => {
    assert.deepEqual(
      parseHealth({
        uptime_s: 5,
        clock_skew_ms: -1200.4,
        spool_depth: 3,
        spool_oldest_s: 77,
        tools: { mtr: true, ping: false, raw: 'yes', evil: true },
        os: 'Linux/AMD64',
        extra: 'x',
      }),
      {
        uptime_s: 5,
        clock_skew_ms: -1200,
        spool_depth: 3,
        spool_oldest_s: 77,
        tools: { mtr: true, ping: false },
        os: 'linux/amd64',
        network: null,
        usage: null,
        isolation: null,
      },
    );
    assert.equal(parseHealth({ network: 'container' })?.network, 'container');
    assert.equal(parseHealth({ network: 'container+host-trace' })?.network, 'container+host-trace');
    assert.equal(parseHealth({ network: '<script>' })?.network, null, 'only known placements');
    const odd = parseHealth({
      uptime_s: -5,
      clock_skew_ms: 'x',
      spool_depth: 1e99,
      tools: 'nope',
      os: '<script>',
    })!;
    assert.deepEqual(
      [odd.uptime_s, odd.clock_skew_ms, odd.spool_depth, odd.tools, odd.os],
      [0, null, 10_000_000, {}, null],
    );
    for (const v of [null, undefined, 'x', 5, [], true])
      assert.equal(parseHealth(v), null, String(v));
  });
  it('compares versions, ignoring a development suffix and anything that is not a version', () => {
    assert.deepEqual(parseVersion('v0.3.1-dev'), [0, 3, 1]);
    assert.equal(parseVersion('dev'), null);
    assert.equal(parseVersion(null), null);
    assert.ok(versionBehind('0.2.9', '0.3.0'));
    assert.ok(versionBehind('0.3.0', '0.3.1'));
    assert.ok(versionBehind('1.9.9', '2.0.0'));
    assert.ok(!versionBehind('0.3.0', '0.3.0'));
    assert.ok(!versionBehind('0.3.0-dev', '0.3.0'));
    assert.ok(!versionBehind('0.4.0', '0.3.9'));
    assert.ok(!versionBehind('weird', '0.3.0'));
    assert.ok(!versionBehind('0.3.0', 'dev'));
  });
});

describe('what is worth telling a person', () => {
  it('says nothing about a healthy agent that is up to date', () => assert.deepEqual(warn(), []));
  it('names an agent older than the control plane', () => {
    const w = warn({ version: '0.2.0', controlVersion: '0.3.0' });
    assert.equal(w.length, 1);
    assert.match(w[0].text, /Runs version 0\.2\.0, older than this control plane \(0\.3\.0\)/);
  });
  it('says when the clock is off, more strongly the further it is, and which way', () => {
    assert.deepEqual(warn({ health: health({ clock_skew_ms: 29_000 }) }), []);
    const a = warn({ health: health({ clock_skew_ms: 45_000 }) });
    assert.equal(a[0].level, 'warn');
    assert.match(a[0].text, /45 seconds behind/);
    const b = warn({ health: health({ clock_skew_ms: -1_200_000 }) });
    assert.equal(b[0].level, 'bad');
    assert.match(b[0].text, /20 minutes ahead of/);
    assert.match(
      warn({ health: health({ clock_skew_ms: 3 * 3_600_000 }) })[0].text,
      /3 hours behind/,
    );
  });
  it('says when results are piling up on the disk, but not for a few that are just waiting', () => {
    assert.deepEqual(warn({ health: health({ spool_depth: 3, spool_oldest_s: 20 }) }), []);
    assert.match(
      warn({ health: health({ spool_depth: 3, spool_oldest_s: 1200 }) })[0].text,
      /3 results are waiting on its disk, the oldest for 20 minutes/,
    );
    assert.match(
      warn({ health: health({ spool_depth: 50, spool_oldest_s: 5 }) })[0].text,
      /50 results/,
    );
    assert.match(
      warn({ health: health({ spool_depth: 1, spool_oldest_s: 900 }) })[0].text,
      /1 result are|1 result is|1 result/,
    );
  });
  it('only mentions a missing tool when a check that needs it is assigned', () => {
    const noMtr = health({
      tools: { mtr: false, ping: true, raw: true, browser: true, git: true },
    });
    assert.deepEqual(warn({ health: noMtr }), [], 'nothing traceroute is assigned');
    assert.match(
      warn({ health: noMtr, needs: new Set(['traceroute']) })[0].text,
      /mtr is not installed here, so its traceroute checks fail/,
    );
    assert.deepEqual(warn({ health: noMtr, needs: new Set(['http']) }), []);
    // an agent with the built-in prober traces without mtr, so a missing mtr is not a warning
    const builtIn = health({
      tools: { mtr: false, native_probe: true, ping: true, raw: true, browser: true, git: true },
    });
    assert.deepEqual(warn({ health: builtIn, needs: new Set(['traceroute']) }), []);
    const noPingBuiltIn = health({
      tools: { mtr: true, native_probe: true, ping: false, raw: true, browser: true, git: true },
    });
    assert.deepEqual(
      warn({ health: noPingBuiltIn, needs: new Set(['ping']) }),
      [],
      'the built-in prober pings',
    );
    assert.deepEqual(
      parseHealth({ tools: { mtr: false, native_probe: true } })?.tools,
      { mtr: false, native_probe: true },
      'the new tool is kept',
    );
    const noRaw = health({
      tools: { mtr: true, ping: true, raw: false, browser: true, git: true },
    });
    assert.match(warn({ health: noRaw, needs: new Set(['ping']) })[0].text, /NET_RAW/);
    assert.deepEqual(
      warn({ health: noRaw, needs: new Set(['http', 'tcp']) }),
      [],
      'http and tcp need no ICMP',
    );
    const noPing = health({
      tools: { mtr: false, ping: false, raw: false, browser: true, git: true },
    });
    assert.equal(
      warn({ health: noPing, needs: new Set(['ping']) }).length,
      1,
      'no ICMP warning on top when ping itself is missing',
    );
  });
  it('says when browser checks are assigned to an agent that cannot run them', () => {
    assert.match(
      warn({ browserWanted: true, browserRuns: false })[0].text,
      /Browser checks are assigned.*cannot run them/,
    );
    assert.deepEqual(warn({ browserWanted: true, browserRuns: true }), []);
    assert.deepEqual(warn({ browserWanted: false, browserRuns: false }), []);
  });
  it('still reports the version of an agent that never sent its health (an older agent)', () =>
    assert.equal(
      agentWarnings({
        health: null,
        version: '0.1.0',
        controlVersion: '0.3.0',
        needs: new Set(),
        browserWanted: false,
        browserRuns: true,
      }).length,
      1,
    ));
});

describe('agent health on the control plane', () => {
  let ctx: TestCtx;
  let id = '';
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const beat = (body: Record<string, unknown>) =>
    ctx.app.inject({
      method: 'POST',
      url: '/api/v1/agent/heartbeat',
      headers: AGENT_AUTH,
      payload: body,
    });
  const get = (url: string, headers = ADMIN) => ctx.app.inject({ method: 'GET', url, headers });
  before(async () => {
    ctx = await makeApp();
    id = (await q(`SELECT id FROM agents WHERE name = 'local'`)).rows[0].id;
    await q(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ((SELECT id FROM orgs WHERE slug = 'main'), 'ah', $1, 'admin', 'test')`,
      [sha256('cs_ah')],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('stores what the heartbeat says and shows nothing wrong for a healthy agent', async () => {
    assert.equal(
      (
        await beat({
          version: '0.3.0',
          hostname: 'h',
          browser: true,
          health: {
            uptime_s: 90,
            clock_skew_ms: 200,
            spool_depth: 0,
            spool_oldest_s: 0,
            tools: { mtr: true, ping: true, raw: true, browser: true, git: true },
            os: 'linux/amd64',
          },
        })
      ).statusCode,
      200,
    );
    const h = (await q('SELECT health, health_at FROM agents WHERE id = $1', [id])).rows[0];
    assert.equal(h.health.spool_depth, 0);
    assert.ok(h.health_at);
    const page = (await get('/agents')).body;
    assertLacks(page, '.warns');
    assert.doesNotMatch(page, /need attention|needs attention/);
  });

  it('shows what needs attention on the agent, counts it in the header, and only for checks that are assigned', async () => {
    await addCheckVia(ctx, {
      name: 'Path',
      slug: 'path',
      type: 'traceroute',
      target: 'example.com',
    });
    await beat({
      version: '0.1.0',
      hostname: 'h',
      browser: true,
      health: {
        clock_skew_ms: -900_000,
        spool_depth: 40,
        spool_oldest_s: 3000,
        tools: { mtr: false, ping: true, raw: true, browser: true, git: true },
      },
    });
    const page = (await get('/agents')).body;
    assert.match(page, /1 needs attention/);
    const panel = (await get(`/agents/${id}/panel`)).body; // the details open under the row
    assertHas(panel, '.warns');
    assert.match(
      page,
      /Runs version 0\.1\.0, older than this control plane/,
      'the row carries the warnings in its badge',
    );
    assert.match(page, /15 minutes ahead of/);
    assert.match(page, /40 results are waiting on its disk/);
    assert.match(page, /mtr is not installed here/);
    assert.match(
      (await get('/agents', basic('viewer', 'viewerpass1'))).body,
      /mtr is not installed here/,
      'a viewer sees it too',
    );
    await q(`DELETE FROM checks WHERE slug = 'path'`);
    assert.doesNotMatch(
      (await get('/agents')).body,
      /mtr is not installed/,
      'no traceroute check, no complaint about mtr',
    );
  });

  it('flags browser checks assigned to an agent that cannot run them', async () => {
    await post('/checks', {
      name: 'Shop',
      type: 'browser',
      target: 'https://shop.example.com',
      interval_seconds: '60',
      timeout_seconds: '60',
      enabled: 'on',
      all_agents: 'on',
      cfg_spec: 'a.spec.ts',
    });
    await beat({
      version: '0.3.0',
      hostname: 'h',
      browser: false,
      health: { clock_skew_ms: 0, spool_depth: 0, tools: { browser: false } },
    });
    assert.match(
      (await get('/agents')).body,
      /Browser checks are assigned to this agent or its site but it cannot run them/,
    );
    await beat({ version: '0.3.0', hostname: 'h', browser: true });
    assert.doesNotMatch((await get('/agents')).body, /Browser checks are assigned/);
    async function post(url: string, body: Record<string, string>) {
      return ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ADMIN, ...form },
        payload: enc(body),
      });
    }
  });

  it('puts health and warnings in the API', async () => {
    await beat({
      version: '0.0.1',
      hostname: 'h',
      browser: true,
      health: { clock_skew_ms: 400_000, spool_depth: 0, tools: {} },
    });
    const r = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/org/agents',
      headers: { authorization: 'Bearer cs_ah' },
    });
    const a = (
      r.json() as {
        agents: { name: string; health: { clock_skew_ms: number }; warnings: string[] }[];
      }
    ).agents.find((x) => x.name === 'local')!;
    assert.equal(a.health.clock_skew_ms, 400000);
    assert.ok(a.warnings.some((w) => /behind the control plane/.test(w)));
    assert.ok(a.warnings.some((w) => /older than this control plane/.test(w)));
  });

  it('ignores junk in the health report and keeps the last good one', async () => {
    await beat({
      version: '0.3.0',
      hostname: 'h',
      browser: true,
      health: { spool_depth: 2, tools: {} },
    });
    await beat({ version: '0.3.0', hostname: 'h', browser: true, health: 'garbage' });
    assert.equal(
      (await q('SELECT health FROM agents WHERE id = $1', [id])).rows[0].health.spool_depth,
      2,
    );
  });
});

describe('warning titles', () => {
  it('give every warning a few words for the agent card, so a long sentence is never cut off there', () => {
    const all = warn({
      version: '0.2.0',
      health: health({
        clock_skew_ms: 400_000,
        spool_depth: 40,
        spool_oldest_s: 900,
        tools: { mtr: false, ping: false, raw: false, browser: false, git: true },
      }),
      needs: new Set(['traceroute', 'ping']),
      browserWanted: true,
      browserRuns: false,
      browserBusy: 1.2,
    });
    assert.ok(all.length >= 6, `expected every kind of warning, got ${all.length}`);
    for (const w of all) {
      assert.ok(w.title && w.title.length <= 44, `title too long or missing: "${w.title}"`);
      assert.ok(w.text.length > w.title.length);
    }
    assert.ok(all.some((w) => w.title === 'Update available (0.2.0 → 0.3.0)'));
  });
});
