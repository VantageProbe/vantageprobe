import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';
import { cleanEvents, cleanRecorded } from '../src/recording';

// a 1x1 JPEG
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

describe('recording a test inside VantageProbe', () => {
  let ctx: TestCtx;
  let agentId: string;
  let id = '';
  before(async () => {
    ctx = await makeApp();
    agentId = (await ctx.db.query('SELECT id FROM agents LIMIT 1')).rows[0].id;
    await ctx.db.query(`UPDATE agents SET browser = true, last_seen = now() WHERE id = $1`, [
      agentId,
    ]);
  });
  after(async () => {
    await ctx.close();
  });
  const ui = (method: 'GET' | 'POST', url: string, payload?: Record<string, string>) =>
    ctx.app.inject({
      method,
      url,
      headers: payload ? { ...ADMIN, ...form } : ADMIN,
      ...(payload ? { payload: enc(payload) } : {}),
    });
  const agent = (method: 'GET' | 'POST', url: string, payload?: object) =>
    ctx.app.inject({
      method,
      url: `/api/v1/agent${url}`,
      headers: AGENT_AUTH,
      ...(payload ? { payload } : {}),
    });

  it('offers only agents that are online with a browser, and says so when there are none', async () => {
    const page = (await ui('GET', '/tests/record')).body;
    assert.match(page, /name="agent"/);
    assert.match(page, /Start recording/);
    await ctx.db.query(`UPDATE agents SET browser = false`);
    assert.match((await ui('GET', '/tests/record')).body, /No agent with a browser is online/);
    await ctx.db.query(`UPDATE agents SET browser = true`);
    await ctx.db.query(`UPDATE agents SET last_seen = now() - interval '10 minutes'`);
    assert.match((await ui('GET', '/tests/record')).body, /No agent with a browser is online/);
    await ctx.db.query(`UPDATE agents SET last_seen = now()`);
  });

  it('is for people who may edit tests', async () => {
    const r = await ctx.app.inject({ method: 'GET', url: '/tests/record', headers: VIEWER });
    assert.equal(r.statusCode, 403);
  });

  it('refuses a page that is not a web address, and an agent that is not offered', async () => {
    const bad = await ui('POST', '/tests/record', { url: 'file:///etc/passwd', agent: agentId });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /Only http and https pages can be recorded/);
    const nobody = await ui('POST', '/tests/record', {
      url: 'https://shop.example.com',
      agent: '00000000-0000-0000-0000-000000000000',
    });
    assert.equal(nobody.statusCode, 400);
    assert.equal(
      (await ctx.db.query('SELECT count(*)::int AS n FROM record_sessions')).rows[0].n,
      0,
    );
  });

  it('hands a session to the agent once, with the page watcher the extension uses', async () => {
    const r = await ui('POST', '/tests/record', { url: 'shop.example.com', agent: agentId });
    assert.equal(r.statusCode, 302);
    id = /\/tests\/record\/([0-9a-f-]{36})/.exec(String(r.headers.location))![1];
    const row = (
      await ctx.db.query('SELECT status, start_url FROM record_sessions WHERE id = $1', [id])
    ).rows[0];
    assert.deepEqual([row.status, row.start_url], ['pending', 'https://shop.example.com/']);
    const job = (await agent('GET', '/jobs/next?wait=0')).json();
    assert.equal(job.record.id, id);
    assert.equal(job.record.url, 'https://shop.example.com/');
    assert.match(job.record.scripts, /__vantageprobeWatch/, 'the shared page watcher goes with it');
    assert.match(job.record.scripts, /__vantageprobeCore/);
    assert.equal(
      (await ctx.db.query('SELECT status FROM record_sessions WHERE id = $1', [id])).rows[0].status,
      'running',
    );
    assert.equal(
      (await agent('GET', '/jobs/next?wait=0')).statusCode,
      204,
      'and is not handed out twice',
    );
  });

  it('shows what the agent saw: the picture, the page and the steps, cleaned', async () => {
    const post = await agent('POST', `/record/${id}/state`, {
      frame: JPEG.toString('base64'),
      url: 'https://shop.example.com/',
      title: 'Shop',
      add_steps: [
        { action: 'goto', name: 'Open the page', value: 'https://shop.example.com/' },
        { action: 'click', name: 'Click Sign in', targets: ['testid=signin', 'css=#go'] },
        { action: 'launch-missiles', name: 'not a step' },
        'nonsense',
      ],
    });
    assert.deepEqual(post.json(), { end: false });
    const s = (await ui('GET', `/tests/record/${id}/state`)).json();
    assert.equal(s.status, 'running');
    assert.equal(s.seq, 1);
    assert.equal(s.title, 'Shop');
    assert.deepEqual(
      s.steps.map((x: { action: string }) => x.action),
      ['goto', 'click'],
      'a step the editor does not know is dropped',
    );
    const img = await ui('GET', `/tests/record/${id}/frame.jpg`);
    assert.equal(img.headers['content-type'], 'image/jpeg');
    assert.deepEqual(img.rawPayload, JPEG);
    // something that is not a JPEG is not kept
    await agent('POST', `/record/${id}/state`, { frame: Buffer.from('<html>').toString('base64') });
    assert.equal((await ui('GET', `/tests/record/${id}/state`)).json().seq, 1);
  });

  it('asks the browser what is on the page and what its console said, and hands the answer over once', async () => {
    assert.equal((await ui('POST', `/tests/record/${id}/inspect`, { n: '7' })).statusCode, 204);
    const got = (await agent('GET', `/record/${id}/inputs?after=0&wait=0`)).json();
    const ask = got.events.find((e: { t: string }) => e.t === 'inspect');
    assert.equal(ask.n, 7);
    await agent('POST', `/record/${id}/state`, {
      results: [
        {
          k: 'inspect',
          n: 7,
          url: 'https://shop.example.com/',
          title: 'Shop',
          elements: [
            {
              tag: 'button',
              role: 'button',
              name: 'Sign in',
              target: 'role=button[name="Sign in"]',
              box: { x: 10, y: 20, w: 80, h: 30 },
            },
            'nonsense',
          ],
          console: [{ kind: 'error', text: 'Uncaught boom', at: 1 }],
        },
      ],
    });
    const first = (await ui('GET', `/tests/record/${id}/state?seen=-1`)).json();
    assert.equal(first.inspect.n, 7);
    assert.equal(first.inspect.elements[0].name, 'Sign in');
    assert.deepEqual(first.inspect.elements[0].box, { x: 10, y: 20, w: 80, h: 30 });
    assert.deepEqual(first.inspect.console, [{ kind: 'error', text: 'Uncaught boom' }]);
    assert.ok(
      !first.results.some((r: { k: string }) => r.k === 'inspect'),
      'the large answer is not sent with every poll',
    );
    const again = (await ui('GET', `/tests/record/${id}/state?seen=7`)).json();
    assert.equal(again.inspect, undefined);
    const viewer = await ctx.app.inject({
      method: 'POST',
      url: `/tests/record/${id}/inspect`,
      headers: { ...VIEWER, ...form },
      payload: enc({ n: '8' }),
    });
    assert.equal(viewer.statusCode, 403);
    // the question is answered: the tests after this one read the inputs from the start
    await ctx.db.query(`DELETE FROM record_inputs WHERE session_id = $1`, [id]);
  });

  it('passes what the person does to the agent, in order, and forgets it once taken', async () => {
    const events = [
      { t: 'mouse', type: 'move', x: 100, y: 80 },
      { t: 'mouse', type: 'down', x: 100, y: 80, button: 'left', clicks: 1 },
      { t: 'type', text: 'hello' },
      { t: 'rm-rf', text: 'x' },
      { t: 'goto', url: 'javascript:alert(1)' },
      { t: 'mouse', type: 'move', x: 999999, y: -5 },
    ];
    const sent = await ui('POST', `/tests/record/${id}/input`, { events: JSON.stringify(events) });
    assert.equal(sent.statusCode, 204);
    const got = (await agent('GET', `/record/${id}/inputs?after=0&wait=0`)).json();
    assert.equal(got.end, false);
    assert.deepEqual(
      got.events.map((e: { t: string }) => e.t),
      ['mouse', 'mouse', 'type', 'mouse'],
      'unknown kinds and a goto that is not http(s) never reach the browser',
    );
    assert.equal(got.events[3].x, 4000, 'coordinates are kept in range');
    assert.equal(got.events[3].y, 0);
    const last = got.events[got.events.length - 1].id;
    const again = (await agent('GET', `/record/${id}/inputs?after=${last}&wait=0`)).json();
    assert.deepEqual(again.events, []);
    assert.equal(
      (
        await ctx.db.query('SELECT count(*)::int AS n FROM record_inputs WHERE session_id = $1', [
          id,
        ])
      ).rows[0].n,
      0,
      'what the agent has taken is deleted',
    );
  });

  it('draws a drop-down the browser would not show, and replays the choice', async () => {
    await agent('POST', `/record/${id}/state`, {
      choice: {
        options: [{ label: 'France' }, { label: 'Japan' }],
        index: 0,
        x: 10,
        y: 20,
        w: 100,
        h: 24,
      },
    });
    const c = (await ui('GET', `/tests/record/${id}/state`)).json().choice;
    assert.deepEqual(
      c.options.map((o: { label: string }) => o.label),
      ['France', 'Japan'],
    );
    await ui('POST', `/tests/record/${id}/input`, {
      events: JSON.stringify([{ t: 'pick', x: 60, y: 32, label: 'Japan' }]),
    });
    await ui('POST', `/tests/record/${id}/choice`, {});
    assert.equal((await ui('GET', `/tests/record/${id}/state`)).json().choice, null);
    const got = (await agent('GET', `/record/${id}/inputs?after=0&wait=0`)).json();
    assert.deepEqual([got.events[0].t, got.events[0].label], ['pick', 'Japan']);
  });

  it('asks about the element under a point, and keeps only what the inspector shows of it', async () => {
    assert.equal(
      (await ui('POST', `/tests/record/${id}/inspect`, { n: '20', x: '150', y: '9999' }))
        .statusCode,
      204,
    );
    const got = (await agent('GET', `/record/${id}/inputs?after=0&wait=0`)).json();
    const ask = got.events.filter((e: { t: string }) => e.t === 'inspect').pop();
    assert.equal(ask.n, 20);
    assert.equal(ask.x, 150);
    assert.equal(ask.y, 4000, 'a point outside the picture is held to its edge');
    await agent('POST', `/record/${id}/state`, {
      results: [
        {
          k: 'inspect',
          n: 20,
          url: 'https://shop.example.com/',
          title: 'Shop',
          elements: [],
          console: [],
          at: {
            tag: 'button',
            role: 'button',
            name: 'Buy now',
            text: 'Buy now',
            targets: ['testid=buy-now', 'role=button[name="Buy now"]'],
            attrs: { 'data-testid': 'buy-now', 'bad key!': 'x', onclick: 'alert(1)'.repeat(100) },
            visible: true,
            enabled: false,
            checked: null,
            box: { x: 1, y: 2, w: 3, h: 4 },
          },
        },
      ],
    });
    const r = (await ui('GET', `/tests/record/${id}/state?seen=-1`)).json();
    assert.equal(r.inspect.at.name, 'Buy now');
    assert.deepEqual(r.inspect.at.targets, ['testid=buy-now', 'role=button[name="Buy now"]']);
    assert.equal(r.inspect.at.enabled, false);
    assert.equal(r.inspect.at.attrs['data-testid'], 'buy-now');
    assert.equal(r.inspect.at.attrs['bad key!'], undefined, 'only plain attribute names are kept');
    assert.ok(r.inspect.at.attrs.onclick.length <= 200);
  });

  it('puts Inspect beside Record, Hover and Add a check, with its panel next to the picture', async () => {
    const p = (await ui('GET', `/tests/record/${id}`)).body;
    assert.match(p, /data-mode="inspect"/);
    assert.doesNotMatch(p, /id="rinspect"/);
    assert.match(p, /class="rec-work"/);
  });

  it('runs from the first step in a clean browser when asked, and can start over', async () => {
    const steps = JSON.stringify([
      { action: 'goto', value: 'https://example.com' },
      { action: 'click', targets: ['role=button[name="Close"]'] },
      { action: 'click', targets: ['role=button[name="Buy"]'] },
    ]);
    // what the agent takes, ignoring what earlier tests left; taking it deletes it
    const taken = async () => {
      const got = (await agent('GET', `/record/${id}/inputs?after=0&wait=0`)).json().events as {
        id: number;
        t: string;
        from?: number;
        to?: number;
        fresh?: boolean;
      }[];
      if (got.length)
        await agent('GET', `/record/${id}/inputs?after=${got[got.length - 1].id}&wait=0`);
      return got.filter((e) => e.t === 'run' || e.t === 'reset');
    };
    const run = (extra: Record<string, string>) =>
      ui('POST', `/tests/record/${id}/run`, { steps, run: '1', ...extra });
    assert.equal((await run({ from: '2', to: '2', fresh: 'true' })).statusCode, 204);
    const [fresh] = await taken();
    assert.equal(fresh.fresh, true);
    assert.equal(fresh.from, 0, 'the steps before this one rebuild its state');
    assert.equal(fresh.to, 2);
    assert.equal((await run({ from: '2', to: '2' })).statusCode, 204);
    const [plain] = await taken();
    assert.equal(plain.from, 2);
    assert.equal(plain.fresh, undefined);
    assert.equal((await ui('POST', `/tests/record/${id}/reset`)).statusCode, 204);
    assert.equal((await taken())[0].t, 'reset');
    const viewer = await ctx.app.inject({
      method: 'POST',
      url: `/tests/record/${id}/reset`,
      headers: VIEWER,
    });
    assert.equal(viewer.statusCode, 403);
  });

  it('keeps the page address when a report has none', async () => {
    await agent('POST', `/record/${id}/state`, {
      url: 'https://shop.example.com/cart',
      title: 'Cart',
    });
    await agent('POST', `/record/${id}/state`, { url: '', title: '', frame: '', add_steps: [] });
    const s = (await ui('GET', `/tests/record/${id}/state`)).json();
    assert.equal(s.url, 'https://shop.example.com/cart');
  });

  it('lets a step be renamed and its text corrected, and nothing else about it', async () => {
    const steps = async () => (await ui('GET', `/tests/record/${id}/state`)).json().steps;
    const before = await steps();
    assert.equal(
      (
        await ui('POST', `/tests/record/${id}/edit`, {
          index: '0',
          name: '  Open the shop  ',
          value: 'https://shop.example.com/home',
        })
      ).statusCode,
      204,
    );
    let now = await steps();
    assert.equal(now[0].name, 'Open the shop', 'the name is trimmed');
    assert.equal(now[0].value, 'https://shop.example.com/home');
    assert.equal(now[0].action, before[0].action, 'the action is not something this changes');
    assert.deepEqual(now[0].targets, before[0].targets, 'nor where it points');
    assert.equal(now.length, before.length);
    // a step with no text cannot be given some: asking for it changes only the name
    const bare = before.findIndex(
      (x: { value?: unknown }) => x.value === undefined || x.value === null,
    );
    if (bare >= 0) {
      assert.equal(
        (
          await ui('POST', `/tests/record/${id}/edit`, {
            index: String(bare),
            name: 'Pick it',
            value: 'sneaky',
          })
        ).statusCode,
        204,
      );
      now = await steps();
      assert.equal(now[bare].name, 'Pick it');
      assert.equal(now[bare].value ?? null, null, 'no text appears on a step that has none');
    }
    // bounds
    assert.equal(
      (await ui('POST', `/tests/record/${id}/edit`, { index: '99', name: 'x' })).statusCode,
      404,
    );
    assert.equal(
      (await ui('POST', `/tests/record/${id}/edit`, { index: '-1', name: 'x' })).statusCode,
      400,
    );
    assert.equal(
      (await ui('POST', `/tests/record/${id}/edit`, { index: '0' })).statusCode,
      400,
      'nothing to change',
    );
    assert.equal(
      (await ui('POST', `/tests/record/${id}/edit`, { index: '0', name: 'n'.repeat(500) }))
        .statusCode,
      204,
    );
    assert.equal((await steps())[0].name.length, 80, 'a name is kept short');
    const viewer = await ctx.app.inject({
      method: 'POST',
      url: `/tests/record/${id}/edit`,
      headers: VIEWER,
      payload: { index: '0', name: 'x' },
    });
    assert.equal(viewer.statusCode, 403);
    // the later tests in this sequence expect the step as it was recorded
    await ui('POST', `/tests/record/${id}/edit`, {
      index: '0',
      name: before[0].name ?? '',
      value: before[0].value,
    });
    if (bare >= 0)
      await ui('POST', `/tests/record/${id}/edit`, {
        index: String(bare),
        name: before[bare].name ?? '',
      });
  });

  it('lets a mistaken step be taken out', async () => {
    assert.equal((await ui('POST', `/tests/record/${id}/remove`, { index: '1' })).statusCode, 204);
    const s = (await ui('GET', `/tests/record/${id}/state`)).json();
    assert.deepEqual(
      s.steps.map((x: { action: string }) => x.action),
      ['goto'],
    );
  });

  it('finishes into the editor, deletes the picture, and tells the agent to close the browser', async () => {
    const r = (await ui('POST', `/tests/record/${id}/stop`, {})).json();
    assert.equal(r.steps, 1);
    const hash = /#recording=([A-Za-z0-9_-]+)$/.exec(r.editor)![1];
    const steps = JSON.parse(Buffer.from(hash, 'base64url').toString());
    assert.equal(steps[0].value, 'https://shop.example.com/');
    const row = (
      await ctx.db.query('SELECT status, frame FROM record_sessions WHERE id = $1', [id])
    ).rows[0];
    assert.deepEqual([row.status, row.frame], ['ended', null]);
    assert.deepEqual((await agent('POST', `/record/${id}/state`, { url: 'x' })).json(), {
      end: true,
    });
    const inputs = (await agent('GET', `/record/${id}/inputs?after=0&wait=0`)).json();
    assert.equal(inputs.end, true);
  });

  it('ends a session nobody is looking at, and one the agent never picked up', async () => {
    const first = await ui('POST', '/tests/record', {
      url: 'https://a.example.com',
      agent: agentId,
    });
    const a = /\/tests\/record\/([0-9a-f-]{36})/.exec(String(first.headers.location))![1];
    await agent('GET', '/jobs/next?wait=0');
    await ctx.db.query(
      `UPDATE record_sessions SET ui_seen_at = now() - interval '5 minutes' WHERE id = $1`,
      [a],
    );
    const inputs = (await agent('GET', `/record/${a}/inputs?after=0&wait=0`)).json();
    assert.equal(inputs.end, true, 'the person went away');
    assert.equal(
      (await ctx.db.query('SELECT status FROM record_sessions WHERE id = $1', [a])).rows[0].status,
      'ended',
    );

    const second = await ui('POST', '/tests/record', {
      url: 'https://b.example.com',
      agent: agentId,
    });
    const b = /\/tests\/record\/([0-9a-f-]{36})/.exec(String(second.headers.location))![1];
    await ctx.db.query(
      `UPDATE record_sessions SET created_at = now() - interval '2 minutes' WHERE id = $1`,
      [b],
    );
    const s = (await ui('GET', `/tests/record/${b}/state`)).json();
    assert.equal(s.status, 'failed');
    assert.match(s.error, /did not start a browser/);
  });

  it('starting again ends the one still open, so a person has one at a time', async () => {
    const one = await ui('POST', '/tests/record', {
      url: 'https://one.example.com',
      agent: agentId,
    });
    const a = /\/tests\/record\/([0-9a-f-]{36})/.exec(String(one.headers.location))![1];
    await ui('POST', '/tests/record', { url: 'https://two.example.com', agent: agentId });
    assert.equal(
      (await ctx.db.query('SELECT status FROM record_sessions WHERE id = $1', [a])).rows[0].status,
      'ended',
    );
  });

  it('keeps what the agent reports when the browser could not start', async () => {
    await ctx.db.query(
      `UPDATE record_sessions SET status = 'ended' WHERE status IN ('pending', 'running')`,
    );
    const r = await ui('POST', '/tests/record', { url: 'https://c.example.com', agent: agentId });
    const c = /\/tests\/record\/([0-9a-f-]{36})/.exec(String(r.headers.location))![1];
    await agent('GET', '/jobs/next?wait=0');
    await agent('POST', `/record/${c}/state`, {
      status: 'failed',
      error: 'The browser could not be started: no chrome',
    });
    const s = (await ui('GET', `/tests/record/${c}/state`)).json();
    assert.deepEqual(
      [s.status, s.error],
      ['failed', 'The browser could not be started: no chrome'],
    );
  });

  it('finishing waits for the browser to record what it was holding, and never takes the steps before', async () => {
    // a new recording, picked up by the agent
    const r = await ui('POST', '/tests/record', { url: 'shop.example.com', agent: agentId });
    const sid = /\/tests\/record\/([0-9a-f-]{36})/.exec(String(r.headers.location))![1];
    assert.equal((await agent('GET', '/jobs/next?wait=0')).json().record.id, sid);
    await agent('POST', `/record/${sid}/state`, {
      add_steps: [{ action: 'goto', value: 'https://shop.example.com/' }],
    });
    // Finish is pressed with a field typed in and not left: the browser still holds that step
    const finish = ui('POST', `/tests/record/${sid}/stop`);
    let ask: { n: number } | undefined;
    for (let i = 0; i < 100 && !ask; i++) {
      const got = (await agent('GET', `/record/${sid}/inputs?after=0&wait=0`)).json().events as {
        t: string;
        n: number;
      }[];
      ask = got.find((e) => e.t === 'flush');
      if (!ask) await new Promise((ok) => setTimeout(ok, 30));
    }
    assert.ok(ask, 'the browser is asked to record what it is holding before the steps are taken');
    await new Promise((ok) => setTimeout(ok, 150));
    assert.equal(
      (await ctx.db.query('SELECT status FROM record_sessions WHERE id = $1', [sid])).rows[0]
        .status,
      'running',
      'Finish is still waiting for the answer',
    );
    // it answers with the step it was holding, and says it has finished
    await agent('POST', `/record/${sid}/state`, {
      add_steps: [
        {
          action: 'fill',
          name: 'Type into Email',
          targets: ['label=Email'],
          value: 'last@typed.example',
        },
      ],
      flushed: ask.n,
    });
    const done = (await finish).json();
    assert.equal(done.steps, 2, 'the last typed value is in what Finish hands to the editor');
    assert.match(
      Buffer.from(String(done.editor).split('#recording=')[1], 'base64url').toString(),
      /last@typed\.example/,
    );
  });

  it('turns a click into the check that was asked for, and keeps the control behind a hidden box', () => {
    for (const what of [
      'text',
      'visible',
      'enabled',
      'disabled',
      'checked',
      'unchecked',
      'value',
      'selected',
      'url',
    ])
      assert.equal(
        (cleanEvents([{ t: 'assert', what, x: 5, y: 6 }])[0] as { what: string }).what,
        what,
      );
    assert.equal(
      (cleanEvents([{ t: 'assert', what: 'rm -rf', x: 1, y: 1 }])[0] as { what: string }).what,
      'text',
      'anything else is a text check',
    );
    const [tick, click] = cleanRecorded([
      { action: 'check', targets: ['css=#terms'], via: ['text=I agree', 7, ''] },
      { action: 'click', targets: ['css=#go'], via: ['text=ignored'] },
    ]);
    assert.deepEqual(tick.via, ['text=I agree']);
    assert.equal(click.via, undefined, 'only a tick or untick has a control to click');
    assert.ok(
      cleanRecorded([
        { action: 'assertChecked', targets: ['css=#a'] },
        { action: 'assertEnabled', targets: ['css=#b'] },
      ]).length === 2,
    );
  });

  it('cleans what comes from either side', () => {
    assert.deepEqual(
      cleanRecorded([
        { action: 'fill', targets: ['label=Email', 5, ''], value: 'a'.repeat(5000) },
      ])[0].targets,
      ['label=Email'],
    );
    assert.equal(
      cleanRecorded([{ action: 'fill', value: 'a'.repeat(5000) }])[0].value?.length,
      2000,
    );
    assert.deepEqual(cleanRecorded('x'), []);
    assert.deepEqual(cleanEvents([{ t: 'press', key: '' }, { t: 'reload' }, { t: 'back' }]), [
      { t: 'reload' },
      { t: 'back' },
    ]);
    // a hover and a flush (what is being typed is recorded first) are things the person can ask for; a check kind that does not exist falls back to its text
    assert.deepEqual(
      cleanEvents([
        { t: 'assert', what: 'hover', x: 5, y: 6 },
        { t: 'flush' },
        { t: 'assert', what: 'nonsense', x: 1, y: 1 },
      ]),
      [
        { t: 'assert', what: 'hover', x: 5, y: 6 },
        { t: 'flush', n: 0 },
        { t: 'assert', what: 'text', x: 1, y: 1 },
      ],
    );
    assert.equal(
      cleanEvents(Array.from({ length: 500 }, () => ({ t: 'reload' }))).length,
      60,
      'a batch is capped',
    );
  });

  it('opens the recording browser through the team’s proxy or PAC file, or what the person chose for this recording', async () => {
    const next = async () => {
      const j = await agent('GET', '/jobs/next?wait=0');
      assert.equal(j.statusCode, 200, j.body);
      return j.json().record;
    };
    const record = async (extra: Record<string, string> = {}) => {
      const r = await ui('POST', '/tests/record', {
        url: 'intranet.corp',
        agent: agentId,
        ...extra,
      });
      assert.equal(r.statusCode, 302, r.body);
      return next();
    };
    // nothing chosen: the agent's own proxy settings
    let rec = await record();
    assert.equal(rec.proxy, undefined);
    assert.equal(rec.proxy_pac, undefined);

    // the team's browser settings: a saved proxy whose password is a secret, and sites that skip it
    await ui('POST', '/settings/secrets', { name: 'PROXY_PASSWORD', value: 's3cret' });
    await ui('POST', '/variables/proxies', {
      name: 'corp',
      url: 'http://mon:{{secret.PROXY_PASSWORD}}@proxy.corp:3128',
    });
    assert.equal(
      (
        await ui('POST', '/tests/defaults', {
          pw_proxy: '@corp',
          pw_proxy_bypass: '*.corp.example\nintranet',
        })
      ).statusCode,
      302,
    );
    const setup = (await ui('GET', '/tests/record')).body;
    assert.match(setup, /<b>Network and browser<\/b>/);
    assert.match(setup, /the team’s: <span class="mono">@corp<\/span>/);
    rec = await record();
    assert.equal(
      rec.proxy,
      'http://mon:s3cret@proxy.corp:3128',
      'the saved proxy and its secret are filled in for the agent',
    );
    assert.equal(rec.proxy_bypass, '*.corp.example,intranet');

    // the team's PAC file instead
    await ui('POST', '/tests/defaults', { pw_proxy_pac: 'http://wpad.corp/wpad.dat' });
    rec = await record();
    assert.equal(rec.proxy_pac, 'http://wpad.corp/wpad.dat');
    assert.equal(rec.proxy, undefined);

    // this recording only: its own choice, kept with the session
    rec = await record({ net_custom: 'on', pw_proxy: 'direct' });
    assert.equal(rec.proxy, 'direct');
    assert.equal(
      rec.proxy_pac,
      undefined,
      'the team’s PAC file is not used when the person chose otherwise',
    );
    const bad = await ui('POST', '/tests/record', {
      url: 'intranet.corp',
      agent: agentId,
      net_custom: 'on',
      pw_proxy: 'http://u:plain@p:1',
    });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.body, /Keep the proxy password in a secret/);
    assert.match(
      (
        await ui('POST', '/tests/record', {
          url: 'x.test',
          agent: agentId,
          net_custom: 'on',
          pw_proxy: 'http://p:1',
          pw_proxy_pac: 'http://w/p.pac',
        })
      ).body,
      /a proxy or a PAC file, not both/,
    );
    await ui('POST', '/tests/defaults', {});
  });
});
