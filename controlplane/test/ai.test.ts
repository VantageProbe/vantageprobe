import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, VIEWER, addCheckVia, enc, form, makeApp, runCheck, type TestCtx } from './helpers';
import { checkSettings, redact, resetRateLimit, LIMITS } from '../src/ai';
import { pageContext, runTool } from '../src/assistant';
import { encryptSecret, secretsKey } from '../src/secrets';
import { testWorkflow, validateGraph, type Graph } from '../src/workflows';

type Sent = {
  url: string;
  headers: Record<string, string>;
  body: { model: string; messages: { role: string; content: string }[]; tools?: unknown[] };
};

describe('the model connection', () => {
  let ctx: TestCtx;
  let sent: Sent[];
  let replies: ((b: Sent['body']) => unknown)[];
  let org: string;
  const reply = (message: unknown) =>
    ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message }] }),
    }) as never;
  const post = (url: string, payload: Record<string, string>, headers = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const json = (url: string, payload: unknown, headers = ADMIN) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json' },
      payload: JSON.stringify(payload),
    });

  before(async () => {
    sent = [];
    replies = [];
    ctx = await makeApp({ secretsKey: 'ab'.repeat(32) } as never, async (url, init) => {
      if (!url.startsWith('https://models.test/')) return { ok: true, status: 200 };
      const body = JSON.parse(init.body);
      sent.push({ url, headers: init.headers, body });
      const next = replies.shift();
      return reply(next ? next(body) : { role: 'assistant', content: 'OK' });
    });
    org = (await ctx.db.query('SELECT id FROM orgs LIMIT 1')).rows[0].id;
    await ctx.db.query(
      `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1, 'MODEL_KEY', $2, 't', 't')`,
      [org, encryptSecret(secretsKey(ctx.cfg)!, 'MODEL_KEY', 'mk-live-123')],
    );
    await addCheckVia(ctx, { name: 'Checkout', slug: 'checkout' });
  });
  after(async () => {
    await ctx.close();
  });
  const connect = (extra: Record<string, string> = {}) =>
    post('/settings/ai', {
      enabled: 'on',
      endpoint: 'https://models.test/v1',
      model: 'm1',
      key_secret: 'MODEL_KEY',
      assistant: 'on',
      ...extra,
    });

  it('hides what looks like a credential, and checks the settings', () => {
    const t = redact(
      'Authorization: Bearer abcdefghijklmnop1234 password=hunter22 key sk-abcdefghijklmnopqrstu eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
    );
    assert.doesNotMatch(t, /abcdefghijklmnop1234|hunter22|sk-abcdef|eyJhbGciOiJIUzI1NiJ9/);
    assert.match(
      redact('timed out after 5000 ms on https://shop.example.com/cart'),
      /shop\.example\.com\/cart/,
      'ordinary text is left alone',
    );
    assert.equal(
      checkSettings({ endpoint: 'https://models.test/v1', model: 'm', key_secret: 'KEY' }),
      null,
    );
    assert.match(checkSettings({ endpoint: 'ftp://x', model: 'm', key_secret: '' }) ?? '', /http/);
    assert.match(
      checkSettings({ endpoint: 'https://u:p@x.test', model: 'm', key_secret: '' }) ?? '',
      /password/,
    );
    assert.match(
      checkSettings({ endpoint: 'https://x.test/v1', model: '', key_secret: '' }) ?? '',
      /model/,
    );
    assert.match(
      checkSettings({ endpoint: 'https://x.test/v1', model: 'm', key_secret: 'my key' }) ?? '',
      /secret/,
    );
  });

  it('is off until an admin turns it on, and only an admin can', async () => {
    assert.equal(
      (await json('/ui/assistant', { messages: [{ role: 'user', content: 'hi' }] })).statusCode,
      409,
    );
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/settings/ai', headers: VIEWER })).statusCode,
      403,
    );
    assert.equal(
      (
        await post(
          '/settings/ai',
          { enabled: 'on', endpoint: 'https://models.test/v1', model: 'm1' },
          VIEWER,
        )
      ).statusCode,
      403,
    );
    const bad = await connect({ endpoint: 'not a url' });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /web address/);
    assert.equal((await connect()).statusCode, 200);
    assert.equal(sent.length, 0, 'saving sends nothing');
  });

  it('tests the connection with the key from the secret, and leaves the saved setting as it was', async () => {
    const r = await post('/settings/ai/test', {
      enabled: '',
      endpoint: 'https://models.test/v1',
      model: 'm1',
      key_secret: 'MODEL_KEY',
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.body, /The model answered: OK/);
    assert.equal(sent[0].url, 'https://models.test/v1/chat/completions');
    assert.equal(sent[0].headers.authorization, 'Bearer mk-live-123');
    assert.equal(sent[0].body.model, 'm1');
    assert.equal(
      (await ctx.db.query('SELECT enabled FROM ai_settings')).rows[0].enabled,
      false,
      'a test does not switch it on',
    );
    await connect();
    assert.equal((await ctx.db.query('SELECT enabled FROM ai_settings')).rows[0].enabled, true);
  });

  it('a workflow step asks the model with the alert’s fields filled in, credentials hidden, and keeps the answer', async () => {
    const graph: Graph = {
      nodes: [
        { id: 'trigger', type: 'trigger', name: 'Alert', config: {} },
        {
          id: 'sum',
          type: 'ai',
          name: 'Summary',
          config: { prompt: 'Summarise: {{check}} failed with {{error}}', system: 'Be brief.' },
        },
        {
          id: 'tell',
          type: 'condition',
          name: 'Has text',
          config: { left: '{{summary_text}}', op: 'notempty', right: '' },
        },
      ],
      edges: [
        { from: 'trigger', to: 'sum' },
        { from: 'sum', to: 'tell' },
      ],
    };
    assert.equal(validateGraph(graph), null);
    assert.match(
      validateGraph({
        nodes: [graph.nodes[0], { id: 'a', type: 'ai', name: 'Q', config: { prompt: '' } }],
        edges: [],
      }) ?? '',
      /what to ask/,
    );
    const { rows } = await ctx.db.query(
      `INSERT INTO workflows (org_id, name, graph) VALUES ($1, 'Ask', $2) RETURNING id`,
      [org, JSON.stringify(graph)],
    );
    sent.length = 0;
    const dry = await testWorkflow({ db: ctx.db, cfg: ctx.cfg }, rows[0].id, org);
    assert.equal(sent.length, 0, 'a test run does not call the model');
    const steps = (await ctx.db.query('SELECT steps FROM workflow_runs WHERE id = $1', [dry]))
      .rows[0].steps as { id: string; detail: { prompt?: string } }[];
    assert.match(steps.find((s) => s.id === 'sum')!.detail.prompt ?? '', /Summarise: /);
    // a real run, started by a real alert
    await post('/alerts/channels', { name: 'hook', kind: 'webhook', url: 'https://hooks.test/a' });
    const ch = (await ctx.db.query('SELECT id FROM alert_channels')).rows[0].id;
    await post('/alerts/rules', {
      name: 'Down',
      check_id: '',
      kind: 'consecutive_failures',
      threshold: '0',
      consecutive: '1',
      channel_id: ch,
    });
    replies.push(() => ({
      role: 'assistant',
      content: 'Checkout is failing with a reset connection.',
    }));
    await runCheck(ctx, 'checkout', {
      status: 'failed',
      error: 'connection reset; Authorization: Bearer topsecrettoken12345',
    });
    const run = await waitRun(ctx);
    assert.equal(run.status, 'done', JSON.stringify(run.steps));
    const q = sent.find((s) => s.body.messages.some((m) => m.content.startsWith('Summarise:')))!;
    assert.equal(q.body.messages[0].content, 'Be brief.');
    assert.match(q.body.messages[1].content, /checkout failed with connection reset/);
    assert.doesNotMatch(
      JSON.stringify(q.body),
      /topsecrettoken12345/,
      'the credential never reached the model',
    );
    assert.equal(
      (run.steps as { id: string; detail: { answer?: string } }[]).find((s) => s.id === 'sum')!
        .detail.answer,
      'Checkout is failing with a reset connection.',
    );
  });

  it('answers a question by calling read-only tools and says what it is based on', async () => {
    resetRateLimit();
    sent.length = 0;
    const id = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    replies.push(() => ({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'check_summary',
            arguments: JSON.stringify({ check: 'checkout', hours: 24 }),
          },
        },
      ],
    }));
    replies.push((b) => {
      const tool = b.messages.find((m) => m.role === 'tool');
      assert.ok(tool, 'the tool result was handed back to the model');
      assert.equal(JSON.parse(tool.content).check, 'checkout');
      return { role: 'assistant', content: 'Checkout failed in the last day; see the run.' };
    });
    const r = await json(
      '/ui/assistant',
      { messages: [{ role: 'user', content: 'how is checkout doing?' }] },
      VIEWER,
    );
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.json().answer, /Checkout failed/);
    assert.ok(r.json().sources.some((s: { url: string }) => s.url === `/checks/${id}`));
    assert.ok(sent[0].body.tools!.length >= 5, 'the tools were offered');
    assert.equal((await json('/ui/assistant', { messages: [] })).statusCode, 400);
    assert.equal(
      (await json('/ui/assistant', { messages: [{ role: 'assistant', content: 'x' }] })).statusCode,
      400,
      'the last turn must be a question',
    );
  });

  it('knows which check or run the person is looking at, and only in their own team', async () => {
    const c = (await ctx.db.query(`SELECT id FROM checks WHERE slug = 'checkout'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status, error, duration_ms, org_id, agent_id) VALUES ('job-880001', 'job-880001', now(), $1, 't', 'failed', 'connection reset', 100, $2, 'a1')`,
      [c, org],
    );
    assert.match(await pageContext(ctx.db, org, `/checks/${c}`), /check "Checkout" \(checkout\)/);
    assert.match(
      await pageContext(ctx.db, org, '/runs/job-880001'),
      /run job-880001 of the check "Checkout".*failed, error: connection reset/,
    );
    assert.match(await pageContext(ctx.db, org, `/checks/${c}?run=job-880001`), /run job-880001/);
    assert.equal(await pageContext(ctx.db, org, '/alerts'), '');
    assert.equal(await pageContext(ctx.db, org, 'http://[bad'), '');
    const other = (
      await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('third', 'Third') RETURNING id`)
    ).rows[0].id;
    assert.equal(
      await pageContext(ctx.db, other, `/checks/${c}`),
      '',
      'another team learns nothing about it',
    );
    assert.equal(await pageContext(ctx.db, other, '/runs/job-880001'), '');
    // and the model is told, so that "this" means something
    resetRateLimit();
    sent.length = 0;
    replies.push(() => ({ role: 'assistant', content: 'It failed with a reset.' }));
    const r = await json('/ui/assistant', {
      messages: [{ role: 'user', content: 'why did this fail?' }],
      page: '/runs/job-880001',
    });
    assert.equal(r.statusCode, 200, r.body);
    const system = sent[0].body.messages[0].content;
    assert.match(system, /You are Argus/);
    assert.match(system, /run job-880001 of the check "Checkout"/);
  });

  it('its tools see one team only', async () => {
    const other = (
      await ctx.db.query(`INSERT INTO orgs (slug, name) VALUES ('other', 'Other') RETURNING id`)
    ).rows[0].id;
    assert.deepEqual(
      (await runTool(ctx.db, other, 'check_summary', { check: 'checkout' })).result,
      { error: 'no such check' },
    );
    assert.deepEqual((await runTool(ctx.db, other, 'list_checks', {})).result, []);
    assert.deepEqual((await runTool(ctx.db, other, 'recent_failures', {})).result, []);
    assert.deepEqual((await runTool(ctx.db, other, 'firing_alerts', {})).result, []);
  });

  it('says plainly what is wrong when the model fails, and holds back a flood of requests', async () => {
    resetRateLimit();
    replies.push(() => {
      throw new Error('boom');
    });
    const failing = await json('/ui/assistant', { messages: [{ role: 'user', content: 'x' }] });
    assert.equal(failing.statusCode, 502);
    resetRateLimit();
    const many = [];
    for (let i = 0; i < LIMITS.perMinute + 2; i++)
      many.push(json('/ui/assistant', { messages: [{ role: 'user', content: 'x' }] }));
    const codes = (await Promise.all(many)).map((r) => r.statusCode);
    assert.ok(codes.includes(502), 'some were refused');
    const refused = (
      await json('/ui/assistant', { messages: [{ role: 'user', content: 'x' }] })
    ).json().error;
    assert.match(refused, /Too many requests/);
    await ctx.db.query('UPDATE ai_settings SET enabled = false');
    assert.equal(
      (await json('/ui/assistant', { messages: [{ role: 'user', content: 'x' }] })).statusCode,
      409,
    );
  });
});

async function waitRun(ctx: TestCtx) {
  const end = Date.now() + 8000;
  for (;;) {
    const r = (
      await ctx.db.query(
        `SELECT * FROM workflow_runs WHERE trigger <> 'test' AND status IN ('done','failed') ORDER BY started_at DESC LIMIT 1`,
      )
    ).rows[0];
    if (r) return r;
    if (Date.now() > end) throw new Error('timed out waiting for the workflow run');
    await new Promise((x) => setTimeout(x, 50));
  }
}
