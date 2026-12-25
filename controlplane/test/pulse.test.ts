import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, AGENT_AUTH, addCheckVia, makeApp, runCheck, type TestCtx } from './helpers';
import { assertHas, assertLacks, select } from './dom';

describe('the page pulse that keeps pages up to date', () => {
  let ctx: TestCtx;
  let id: string;
  let slow: string;
  let agent: string;
  const get = (url: string) => ctx.app.inject({ method: 'GET', url, headers: ADMIN });
  const answer = async (path: string) =>
    (await get(`/ui/pulse?path=${encodeURIComponent(path)}`)).json() as {
      token: string | null;
      waiting: boolean;
      now: number;
    };
  /** What the token says about the page, without the part that only says how late it is. */
  const token = async (path: string) => (await answer(path)).token?.replace(/^\d+\./, '') ?? null;
  /** The page gives another answer after `work`, or the same one. */
  const changes = async (path: string, work: () => Promise<unknown>, message?: string) => {
    const before = await token(path);
    assert.equal(typeof before, 'string', path);
    await work();
    assert.notEqual(await token(path), before, message ?? path);
  };
  const stays = async (path: string, work: () => Promise<unknown>, message?: string) => {
    const before = await token(path);
    await work();
    assert.equal(await token(path), before, message ?? path);
  };
  const sql = (text: string, values: unknown[] = []) => ctx.db.query(text, values);
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  before(async () => {
    ctx = await makeApp();
    const idOf = (address: string) => address.split('/').pop()!;
    id = idOf(await addCheckVia(ctx, { name: 'Home', slug: 'home', target: 'https://a.test' }));
    slow = idOf(await addCheckVia(ctx, { name: 'Slow', slug: 'slow', target: 'https://b.test' }));
    agent = (await sql(`SELECT id FROM agents WHERE NOT system`)).rows[0].id;
    await sql(`UPDATE agents SET last_seen = now()`);
  });
  after(async () => {
    await ctx.close();
  });

  it('changes its answer for a check when a new result arrives, and only then', async () => {
    const page = `/checks/${id}`;
    await stays(page, async () => undefined, 'asking again with nothing new gives the same answer');
    await changes(page, () => runCheck(ctx, 'home', { duration_ms: 120 }));
    await stays(page, () => runCheck(ctx, 'slow', { duration_ms: 90 }), 'not for another check');
  });

  it('answers for the team-wide pages, which show every result', async () => {
    for (const path of ['/', '/checks', '/runs', '/dashboards', '/window', '/map'])
      await changes(path, () => runCheck(ctx, 'home', { duration_ms: 130 }));
    assert.equal(await token(''), await token('/'), 'an empty path is the overview');
  });

  it('hears of a result that is not the newest of all: a slow check that began before a quick one', async () => {
    await addCheckVia(ctx, { name: 'Slower', slug: 'slower', target: 'https://c.test' });
    await runCheck(ctx, 'slower', { started_at: ago(30) });
    await runCheck(ctx, 'home', { started_at: ago(1) });
    for (const [path, when] of [
      ['/checks', 9],
      ['/', 8],
      ['/map', 7],
    ] as const)
      await changes(path, () => runCheck(ctx, 'slower', { started_at: ago(when) }));
  });

  it('hears of a run that was started by hand, which is nobody’s newest result', async () => {
    const byHand = (n: number) =>
      sql(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, suite, status, duration_ms, manual)
         SELECT $1, $1, now(), c.id, c.org_id, $2, 'local', c.slug, 'http', 'passed', 5, true FROM checks c WHERE c.id = $3`,
        [`job-${700000 + n}`, agent, id],
      );
    await changes('/runs', () => byHand(1));
    await changes(`/checks/${id}`, () => byHand(2));
  });

  it('hears of an alert that ends as another begins, of what it reads now, and of who takes it on', async () => {
    const rule = (
      await sql(
        `INSERT INTO alert_rules (name, kind, threshold, org_id) SELECT 'Late', 'duration_over_ms', 100, org_id FROM checks WHERE id = $1 RETURNING id`,
        [id],
      )
    ).rows[0].id as string;
    const since = new Date();
    const set = (check: string, state: string, more = '') =>
      sql(
        `INSERT INTO alert_state (rule_id, check_id, agent_id, state, since) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (rule_id, check_id, agent_id) DO UPDATE SET state = $4 ${more}`,
        [rule, check, agent, state, since],
      );
    for (const path of ['/alerts', '/checks', '/']) {
      await set(id, 'firing');
      await set(slow, 'ok');
      await changes(path, async () => {
        await set(id, 'ok');
        await set(slow, 'firing', `, since = alert_state.since + interval '1 second'`);
      });
    }
    await changes('/alerts', () => set(slow, 'firing', `, reading = '250 ms'`));
    await changes(`/checks/${slow}`, () => set(slow, 'firing', `, reading = '260 ms'`));
    await stays(`/checks/${id}`, () => set(slow, 'firing', `, reading = '270 ms'`));

    // the alert's own page
    const page = `/alerts/state/${rule}/${slow}/${agent}`;
    assertHas((await get(page)).body, 'meta[name="pulse"][content]');
    await changes(page, () => set(slow, 'firing', `, acked_at = now(), acked_by = 'Kim'`));
    await changes(page, () => runCheck(ctx, 'slow', { duration_ms: 400 }), 'the runs are listed');
    await stays(page, () => runCheck(ctx, 'home', {}));
    await changes(page, () => set(slow, 'ok'));
    for (const none of [
      `/alerts/state/${rule}/not-an-id/${agent}`,
      `/alerts/state/${rule}/00000000-0000-4000-8000-000000000000/${agent}`,
      `/alerts/state/${rule}`,
      '/alerts/rules/new',
    ])
      assert.equal(await token(none), null, none);
    await sql('DELETE FROM alert_rules WHERE id = $1', [rule]);
  });

  it('says who is online, not when each last called', async () => {
    const seen = (when: string) => sql(`UPDATE agents SET last_seen = ${when} WHERE NOT system`);
    for (const path of ['/agents', '/', '/map', '/mesh']) {
      await seen(`now() - interval '20 seconds'`);
      await stays(path, () => seen('now()'), `${path}: a new last-seen time is not a change`);
      await changes(path, () => seen(`now() - interval '1 hour'`), `${path}: going quiet is`);
    }
    await seen('now()');
  });

  it('hears of a device that reports something else, and of a check somebody edited', async () => {
    await sql(
      `INSERT INTO endpoints (hostname, token_hash, org_id, last_seen, health) SELECT 'laptop', 'h', org_id, now(), 'ok' FROM checks WHERE id = $1`,
      [id],
    );
    await stays('/endpoints', () => sql('UPDATE endpoints SET last_seen = now()'));
    await changes('/endpoints', () => sql(`UPDATE endpoints SET health = 'bad'`));
    await changes(`/checks/${id}`, () =>
      sql('UPDATE checks SET updated_at = now() WHERE id = $1', [id]),
    );
  });

  it('has every page made again now and then, however little happens', async () => {
    for (const [path, minutes] of [
      ['/checks', 5],
      [`/checks/${id}`, 5],
      ['/map', 1],
      ['/agents', 1],
    ] as const) {
      const { token: t, now } = await answer(path);
      const part = now / 60_000 / minutes;
      assert.ok(Math.abs(Number(t!.split('.')[0]) - part) <= 1, `${path}: ${t} at ${part}`);
      assert.ok(Math.abs(now - Date.now()) < 60_000, 'and it says what time it is');
    }
  });

  it('has nothing to say about pages that do not change or checks that are not this team’s', async () => {
    for (const path of [
      '/settings',
      '/checks/new',
      '/nowhere/at/all',
      '/checks/not-an-id',
      '/checks/00000000-0000-4000-8000-000000000000',
      `/checks/${id}/live`,
      '/constructor',
      '/runs/job-1',
    ])
      assert.equal((await answer(path)).token, null, path);
  });

  it('says whether the network path of a run is still to come, until it is there or not coming any more', async () => {
    // (a run of this type has a page of its own)
    const check = await addCheckVia(ctx, {
      name: 'Port',
      slug: 'port',
      type: 'tcp',
      target: 'a.test:1',
    });
    const ask = async (uid: string, path = check) =>
      (
        await get(`/ui/pulse?path=${encodeURIComponent(path)}&awaits=${encodeURIComponent(uid)}`)
      ).json() as { token: string | null; waiting: boolean };
    const uid = await runCheck(ctx, 'port', { path_pending: true });
    assert.equal((await ask(uid)).waiting, true);
    assert.equal((await answer(check)).waiting, false, 'only when it is asked about');
    const own = await ask(uid, `/runs/${uid}`);
    assert.deepEqual([own.token, own.waiting], [null, true]);
    const page = (await get(`/runs/${uid}`)).body;
    assertHas(page, `#main [data-awaits="${uid}"]`, /still being measured/);
    assertHas(page, 'meta[name="pulse"]:not([content])', undefined, 'so the page asks');

    await changes(
      check,
      async () => {
        const r = await ctx.app.inject({
          method: 'POST',
          url: '/api/v1/agent/results/batch',
          headers: AGENT_AUTH,
          payload: {
            results: [
              {
                job_id: Number(uid.slice(4)),
                adds: {
                  path_target: 'example.com',
                  hops: [{ hop: 1, ip: '203.0.113.9', sent: 10 }],
                },
              },
            ],
          },
        });
        assert.equal(r.json().results[0].status, 'ok', r.body);
      },
      'the page of its check shows the path too',
    );
    assert.equal((await ask(uid)).waiting, false);
    const then = (await get(`/runs/${uid}`)).body;
    assertLacks(then, '[data-awaits]');
    assert.match(then, /203\.0\.113\.9/);

    const lost = await runCheck(ctx, 'port', { path_pending: true });
    await sql(`UPDATE runs SET ts = ts - interval '4 minutes' WHERE uid = $1`, [lost]);
    assert.equal((await ask(lost)).waiting, false);
    for (const nothing of ['job-999999', '', 'x'.repeat(3000)])
      assert.equal((await ask(nothing)).waiting, false);
  });

  it('is for signed-in people only, and is never cached', async () => {
    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: '/ui/pulse?path=/' })).statusCode,
      401,
    );
    assert.equal((await get('/ui/pulse?path=/')).headers['cache-control'], 'no-store');
  });

  it('is switched on for the pages that refresh themselves and off elsewhere', async () => {
    for (const path of [
      '/',
      '/checks',
      '/runs',
      '/dashboards',
      `/window?from=${ago(60)}&to=${ago(0)}`,
      '/alerts',
      '/map',
      '/mesh',
      '/agents',
      '/endpoints',
      `/checks/${id}`,
    ]) {
      const page = (await get(path)).body;
      assertHas(page, 'meta[name="pulse"][content]', undefined, `${path} watches for changes`);
      const scripts = select(page, 'script[src]').map((e) => e.attrs.src.split(/[/.?]/)[2]);
      assert.deepEqual(
        scripts.slice(0, 2),
        ['livepatch', 'pulse'],
        `${path}: they take over the page before any other script has changed it`,
      );
      assert.match(page, /<\/main><script>mainAsSent=/, `${path} keeps what the server sent`);
      // what stands in the page is compared with newer states of it: a script in it would run once, and never for what comes later
      assertLacks(page, '#main script', undefined, path);
      assertLacks(page, '#main [onclick]', undefined, path);
    }
    for (const path of ['/settings', '/api', '/checks/new', `/checks/${id}/edit`]) {
      const page = (await get(path)).body;
      assertLacks(page, 'meta[name="pulse"]', undefined, `${path} does not refresh itself`);
      assertLacks(page, 'script[src^="/assets/pulse.js"]');
      assertLacks(page, 'script[src^="/assets/livepatch.js"]');
    }
  });
});
