import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, done, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { encryptSecret, secretsKey } from '../src/secrets';
import {
  testWorkflow,
  validateGraph,
  workflowTick,
  type Graph,
  type NodeType,
} from '../src/workflows';

type Call = { url: string; method: string; body: string; headers: Record<string, string> };

describe('workflows', () => {
  let ctx: TestCtx;
  let calls: Call[];
  let found = 0; // what the ticket lookup says exists
  let org: string;
  const node = (
    id: string,
    type: NodeType,
    name: string,
    config: Record<string, unknown> = {},
  ) => ({ id, type, name, config });
  const waitFor = async <T>(
    f: () => Promise<T | null | undefined | false>,
    ms = 8000,
  ): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await f();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const runs = async () =>
    (await ctx.db.query('SELECT * FROM workflow_runs ORDER BY started_at')).rows;
  const finished = async (n: number) =>
    waitFor(async () => {
      const r = await runs();
      return r.length >= n && r.slice(0, n).every((x) => ['done', 'failed'].includes(x.status))
        ? r
        : null;
    });

  const ticketFlow: Graph = {
    nodes: [
      node('t', 'trigger', 'Alert opens'),
      node('find', 'lookup', 'Find ticket', {
        method: 'GET',
        url: 'https://tickets.test/api/search?q={{check}}',
        extract: [{ name: 'count', path: 'total' }],
        headers: [{ name: 'authorization', value: 'Bearer {{secret.TICKET_KEY}}' }],
      }),
      node('any', 'condition', 'Already open', {
        left: '{{find_ticket_count}}',
        op: 'ne',
        right: '0',
      }),
      node('open', 'request', 'Open ticket', {
        url: 'https://tickets.test/api/create',
        body: '{"title":"{{check}} is down","detail":"{{error}}"}',
        extract: [{ name: 'id', path: 'result.number' }],
        headers: [{ name: 'authorization', value: 'Bearer {{secret.TICKET_KEY}}' }],
      }),
      node('tell', 'notify', 'Say so', {
        channel_id: '',
        message: 'ticket {{open_ticket_id}} opened for {{check}}',
      }),
    ],
    edges: [
      { from: 't', to: 'find' },
      { from: 'find', to: 'any' },
      { from: 'any', to: 'open', branch: 'no' },
      { from: 'open', to: 'tell' },
    ],
  };

  before(async () => {
    calls = [];
    ctx = await makeApp({ secretsKey: 'ab'.repeat(32) } as never, async (url, init) => {
      calls.push({ url, method: init.method, body: init.body, headers: init.headers });
      if (url.includes('/api/search'))
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ total: found }),
        } as never;
      if (url.includes('/api/leaky'))
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ user: 'ann', access_token: 'LEAKED-TOKEN-123' }),
        } as never;
      if (url.includes('/api/create'))
        return {
          ok: true,
          status: 201,
          text: async () => JSON.stringify({ result: { number: 'INC123' } }),
        } as never;
      return { ok: true, status: 200, text: async () => '' } as never;
    });
    org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    await addCheckVia(ctx, { name: 'Site', slug: 'site' });
    const post = (url: string, payload: Record<string, string>) =>
      ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ADMIN, ...form },
        payload: enc(payload),
      });
    await post('/alerts/channels', { name: 'hook', kind: 'webhook', url: 'https://hooks.test/a' });
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await post('/alerts/rules', {
      name: 'Site down',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: ch,
    });
    ticketFlow.nodes.find((n) => n.id === 'tell')!.config.channel_id = ch;
    await ctx.db.query(
      `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1, 'TICKET_KEY', $2, 't', 't')`,
      [org, encryptSecret(secretsKey(ctx.cfg)!, 'TICKET_KEY', 'tk-123')],
    );
  });
  after(async () => {
    await ctx.close();
  });

  const save = (name: string, graph: Graph, extra = '') =>
    ctx.db.query(
      `INSERT INTO workflows (org_id, name, graph ${extra ? ', ' + extra.split('=')[0] : ''}) VALUES ($1, $2, $3 ${extra ? ', ' + extra.split('=')[1] : ''})`,
      [org, name, JSON.stringify(graph)],
    );

  it('accepts a sound graph and says what is wrong with a bad one', () => {
    assert.equal(validateGraph(ticketFlow), null);
    assert.match(validateGraph({ nodes: [], edges: [] }) ?? '', /one trigger/);
    const twice = {
      nodes: [
        node('t', 'trigger', 'x'),
        node('a', 'wait', 'Pause', { seconds: 5 }),
        node('b', 'wait', 'Pause', { seconds: 5 }),
      ],
      edges: [],
    };
    assert.match(validateGraph(twice) ?? '', /named "Pause"/);
    const loop = {
      nodes: [
        node('t', 'trigger', 'x'),
        node('a', 'wait', 'A', { seconds: 5 }),
        node('b', 'wait', 'B', { seconds: 5 }),
      ],
      edges: [
        { from: 't', to: 'a' },
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    };
    assert.match(validateGraph(loop) ?? '', /earlier step/);
    assert.match(
      validateGraph({
        nodes: [node('t', 'trigger', 'x'), node('a', 'request', 'Call', { url: 'ftp://x' })],
        edges: [],
      }) ?? '',
      /http/,
    );
    assert.match(
      validateGraph({
        nodes: [node('t', 'trigger', 'x'), node('a', 'wait', 'W', { seconds: 999999 })],
        edges: [],
      }) ?? '',
      /between 1 and/,
    );
    assert.match(
      validateGraph({
        nodes: [node('t', 'trigger', 'x'), node('a', 'request', 'R', { url: 'https://x.test' })],
        edges: [{ from: 'a', to: 'a', branch: 'maybe' }],
      }) ?? '',
      /no "maybe"/,
    );
  });

  it('on a failure: looks the ticket up, branches on the answer, opens one, and uses what came back', async () => {
    await save('Tickets', ticketFlow);
    await runCheck(ctx, 'site', { status: 'failed', error: 'connection reset' });
    const [r] = await finished(1);
    assert.equal(r.status, 'done', JSON.stringify(r.steps));
    const names = (r.steps as { name: string; status: string }[]).map(
      (s) => `${s.name}:${s.status}`,
    );
    assert.deepEqual(names, [
      'Alert opens:ok',
      'Find ticket:ok',
      'Already open:ok',
      'Open ticket:ok',
      'Say so:ok',
    ]);
    const create = calls.find((c) => c.url.endsWith('/api/create'))!;
    assert.deepEqual(JSON.parse(create.body), {
      title: 'site is down',
      detail: 'connection reset',
    });
    assert.equal(
      calls.find((c) => c.url.includes('/api/search'))!.url,
      'https://tickets.test/api/search?q=site',
    );
    assert.ok(
      calls.some(
        (c) => c.url === 'https://hooks.test/a' && c.body.includes('ticket INC123 opened for site'),
      ),
      'the next step used the ticket number',
    );
    assert.ok(
      !JSON.stringify(r.steps).includes('Bearer '),
      'what is recorded never holds a secret',
    );
  });

  it('takes the other way when a ticket is already open, and starts nothing twice for one alert', async () => {
    found = 2;
    calls.length = 0;
    await runCheck(ctx, 'site'); // recovers
    await runCheck(ctx, 'site', { status: 'failed', error: 'again' });
    const rs = await waitFor(async () => {
      const r = await runs();
      return r.length >= 2 && r.every((x) => x.status !== 'running') ? r : null;
    });
    const last = rs[rs.length - 1];
    assert.equal(last.status, 'done');
    assert.deepEqual(
      (last.steps as { name: string }[]).map((s) => s.name),
      ['Alert opens', 'Find ticket', 'Already open'],
    );
    assert.ok(!calls.some((c) => c.url.endsWith('/api/create')), 'no second ticket');
    await ctx.db.query('DELETE FROM workflow_runs');
  });

  it('waits, survives being picked up again, and stops if the alert recovered meanwhile', async () => {
    await ctx.db.query('DELETE FROM workflows');
    await save('Later', {
      nodes: [
        node('t', 'trigger', 'Start'),
        node('w', 'wait', 'Give it time', { seconds: 600, stop_if_recovered: true }),
        node('c', 'request', 'Escalate', { url: 'https://tickets.test/api/create', body: '{}' }),
      ],
      edges: [
        { from: 't', to: 'w' },
        { from: 'w', to: 'c' },
      ],
    });
    await runCheck(ctx, 'site'); // recovers the alert the last test left firing
    await ctx.db.query('DELETE FROM workflow_runs');
    await runCheck(ctx, 'site', { status: 'failed', error: 'x' });
    const waiting = await waitFor(async () => (await runs()).find((x) => x.status === 'waiting'));
    assert.ok(waiting.resume_at);
    await runCheck(ctx, 'site'); // recovers during the wait
    calls.length = 0;
    await ctx.db.query(`UPDATE workflow_runs SET resume_at = now() - interval '1 second'`);
    await done(workflowTick({ db: ctx.db, cfg: ctx.cfg }));
    const r = await waitFor(async () => (await runs()).find((x) => x.status === 'done'));
    assert.equal((r.steps as { id: string }[]).at(-1)!.id, 'recovered');
    assert.equal(calls.length, 0, 'the escalation was not sent for an alert that had gone');
  });

  it('goes on after a wait however long that was, and says so when a server stopped in the middle', async () => {
    await ctx.db.query('DELETE FROM workflows; DELETE FROM workflow_runs');
    await save('Patient', {
      nodes: [
        node('t', 'trigger', 'Start'),
        node('w', 'wait', 'Give it time', { seconds: 3600 }),
        node('c', 'request', 'Escalate', { url: 'https://tickets.test/api/create', body: '{}' }),
      ],
      edges: [
        { from: 't', to: 'w' },
        { from: 'w', to: 'c' },
      ],
    });
    await runCheck(ctx, 'site');
    await runCheck(ctx, 'site', { status: 'failed', error: 'x' });
    await waitFor(async () => (await runs()).find((x) => x.status === 'waiting'));
    calls.length = 0;
    const tick = () =>
      done(
        workflowTick({
          db: ctx.db,
          cfg: ctx.cfg,
          fetch: async (url) => {
            calls.push({ url, method: '', body: '', headers: {} });
            // while a step runs, the timer of this server and of another one come round
            await workflowTick({ db: ctx.db, cfg: ctx.cfg });
            await workflowTick({ db: new Proxy(ctx.db, {}), cfg: ctx.cfg });
            return { ok: true, status: 200, text: async () => '{}' } as never;
          },
        }),
      );
    assert.equal(await tick(), 0, 'its time has not come');
    // an hour later
    await ctx.db.query(
      `UPDATE workflow_runs SET started_at = started_at - interval '61 minutes', resume_at = resume_at - interval '61 minutes'`,
    );
    assert.equal(await tick(), 1);
    assert.deepEqual(
      calls.map((c) => c.url),
      ['https://tickets.test/api/create'],
      'once',
    );
    assert.equal((await runs())[0].status, 'done');
    // one that was running when its server stopped: nobody has touched it since
    await ctx.db.query(
      `UPDATE workflow_runs SET status = 'running', finished_at = NULL, resume_at = now() - interval '1 second'`,
    );
    assert.equal(await tick(), 0);
    const [r] = await runs();
    assert.equal(r.status, 'failed');
    assert.equal(
      (r.steps as { error?: string }[]).at(-1)!.error,
      'the server restarted while this step was running',
    );
    await runCheck(ctx, 'site'); // so that the next failure is a new alert
  });

  it('runs a few at a time when many alerts start at once, and all of them in the end', async () => {
    await ctx.db.query('DELETE FROM workflows; DELETE FROM workflow_runs');
    await save('Storm', {
      nodes: [
        node('t', 'trigger', 'Start'),
        node('c', 'request', 'Call', { url: 'https://tickets.test/api/create', body: '{}' }),
      ],
      edges: [{ from: 't', to: 'c' }],
    });
    await ctx.db.query(
      `INSERT INTO workflow_runs (workflow_id, org_id, alert_key, trigger, status, resume_at, queue, context)
       SELECT w.id, w.org_id, 'storm:' || i, 'firing', 'waiting', now(), '["t"]', '{}' FROM workflows w, generate_series(1, 40) i`,
    );
    let now = 0;
    let most = 0;
    let all = 0;
    await done(
      workflowTick({
        db: ctx.db,
        cfg: ctx.cfg,
        fetch: async () => {
          most = Math.max(most, ++now);
          all++;
          await new Promise((x) => setTimeout(x, 10));
          now--;
          return { ok: true, status: 200, text: async () => '{}' } as never;
        },
      }),
    );
    assert.equal(all, 40);
    assert.ok(most > 1 && most <= 5, `${most} at the same time`);
    assert.ok((await runs()).every((r) => r.status === 'done'));
    await ctx.db.query('DELETE FROM workflow_runs');
  });

  it('a test run uses sample data and sends nothing', async () => {
    await ctx.db.query('DELETE FROM workflows');
    await save('Dry', ticketFlow);
    const id = (await ctx.db.query('SELECT id FROM workflows')).rows[0].id;
    calls.length = 0;
    const run = await testWorkflow({ db: ctx.db, cfg: ctx.cfg }, id, org);
    const r = (await ctx.db.query('SELECT status, steps FROM workflow_runs WHERE id = $1', [run]))
      .rows[0];
    assert.equal(r.status, 'done');
    assert.equal(calls.length, 0);
    const open = (r.steps as { id: string; detail: { body?: string; dry_run?: boolean } }[]).find(
      (s) => s.id === 'open',
    )!;
    assert.equal(open.detail.dry_run, true);
    assert.match(open.detail.body ?? '', /is down/, 'it shows what would have been sent');
  });

  it('refuses a request whose host was written by a language model, and allows it in a path or body', async () => {
    await ctx.db.query('DELETE FROM workflows');
    await save('Model host', {
      nodes: [
        node('t', 'trigger', 'Start'),
        node('a', 'ai', 'Ask', { prompt: 'where should this go?' }),
        node('bad', 'request', 'Host from model', { url: 'https://{{ask_text}}/hook', body: '{}' }),
        node('ok', 'request', 'Path from model', {
          url: 'https://tickets.test/api/{{ask_text}}?q={{ask_text}}',
          body: '{"note":"{{ask_text}}"}',
        }),
      ],
      edges: [
        { from: 't', to: 'a' },
        { from: 'a', to: 'bad' },
        { from: 'bad', to: 'ok' },
      ],
    });
    const id = (await ctx.db.query('SELECT id FROM workflows')).rows[0].id;
    const run = await testWorkflow({ db: ctx.db, cfg: ctx.cfg }, id, org);
    const steps = (await ctx.db.query('SELECT steps FROM workflow_runs WHERE id = $1', [run]))
      .rows[0].steps as { id: string; status: string; error?: string }[];
    const bad = steps.find((x) => x.id === 'bad')!;
    assert.equal(bad.status, 'error');
    assert.match(bad.error ?? '', /language model wrote/);
    assert.equal(
      steps.find((x) => x.id === 'ok'),
      undefined,
      'the flow stops at the refused step',
    );
    const { modelOutputInHost } = await import('../src/workflows');
    const f = { _ai: 'ask_text' };
    assert.equal(
      modelOutputInHost('https://tickets.test/api/{{ask_text}}?q={{ ask_text }}', f),
      null,
    );
    assert.equal(modelOutputInHost('https://{{ ask_text }}/x', f), 'ask_text');
    assert.equal(modelOutputInHost('{{ask_text}}/x', f), 'ask_text');
    assert.equal(modelOutputInHost('https://{{check}}.example.test/x', f), null);
    assert.equal(modelOutputInHost('https://{{ask_text}}/x', {}), null);
  });

  it('records a step that failed and nothing handled, and a destination that is not allowed', async () => {
    await ctx.db.query('DELETE FROM workflows; DELETE FROM workflow_runs');
    await save('Broken', {
      nodes: [
        node('t', 'trigger', 'Start'),
        node('x', 'request', 'Metadata', { url: 'http://169.254.169.254/latest', method: 'GET' }),
      ],
      edges: [{ from: 't', to: 'x' }],
    });
    await runCheck(ctx, 'site', { status: 'failed', error: 'z' });
    const [r] = await finished(1);
    assert.equal(r.status, 'failed');
    assert.match(
      (r.steps as { error?: string }[]).at(-1)!.error ?? '',
      /not allowed|link-local|refus/i,
    );
  });

  it('keeps no credential from a response in the run record', async () => {
    await ctx.db.query('DELETE FROM workflows; DELETE FROM workflow_runs');
    await save('Leaky', {
      nodes: [
        node('t', 'trigger', 'Start'),
        node('x', 'lookup', 'Who', { method: 'GET', url: 'https://idp.test/api/leaky' }),
      ],
      edges: [{ from: 't', to: 'x' }],
    });
    await runCheck(ctx, 'site', { status: 'passed' }); // the earlier alert recovers, so this failure opens a new one
    await runCheck(ctx, 'site', { status: 'failed', error: 'z' });
    const [r] = await finished(1);
    const stored = JSON.stringify(r.steps);
    assert.ok(stored.includes('ann'), 'the useful part of the answer is kept');
    assert.ok(!stored.includes('LEAKED-TOKEN-123'), stored);
  });
});
