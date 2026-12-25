import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { done, lookAtRules, makeApp, type TestCtx } from './helpers';
import { remindTick } from '../src/alertremind';
import { closeEnded, muteRule } from '../src/alerts';
import { closeLeftOpen, outboxTick, recordChange, sendSoon, type Sender } from '../src/alertoutbox';
import { tellTick } from '../src/alerttell';
import { settled } from '../src/background';
import { inTransaction, type ScopedPool } from '../src/db';

// An alert is only worth something when the right people hear of it, once, in the right order, and hear when it is over: also when a server
// stops half way, when a rule is muted, when a receiver is slow or down, and when what the alert was about is gone.
describe('telling people of alerts', () => {
  let ctx: TestCtx;
  let org = '';
  let check = '';
  const agents: { id: string; name: string }[] = [];
  const sent: { url: string; state: string; message: string; dedup: string; reminder: boolean }[] =
    [];
  let n = 0;
  /** What a receiver answers, by the last part of its address. Everything else is fine. */
  const answers = new Map<string, () => Promise<{ status: number; retryAfter?: string }>>();
  const fetch = async (url: string, init: { body: string }) => {
    const a = (await answers.get(url.split('/').pop()!)?.()) ?? { status: 200 };
    if (a.status === 200) sent.push({ url: url.split('/').pop()!, ...JSON.parse(init.body) });
    return {
      ok: a.status === 200,
      status: a.status,
      headers: { get: (h: string) => (h === 'retry-after' ? (a.retryAfter ?? null) : null) },
    };
  };
  const server = (db: ScopedPool = ctx.db): Sender => ({ db, cfg: ctx.cfg, fetch });
  const q = async (sql: string, p: unknown[] = []) => (await ctx.db.query(sql, p)).rows;
  const channel = async (name: string, fields: Record<string, unknown> = {}) => {
    const f = { kind: 'webhook', url: `https://hooks.example.com/${name}`, ...fields };
    const keys = Object.keys(f);
    return (
      await q(
        `INSERT INTO alert_channels (name, org_id, ${keys.join(', ')}) VALUES ($1, $2, ${keys.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING id`,
        [name, org, ...Object.values(f)],
      )
    )[0].id as string;
  };
  const rule = async (name: string, fields: Record<string, unknown> = {}) => {
    const f = { kind: 'consecutive_failures', consecutive: 1, ...fields };
    const keys = Object.keys(f);
    return (
      await q(
        `INSERT INTO alert_rules (name, org_id, ${keys.join(', ')}) VALUES ($1, $2, ${keys.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING id`,
        [name, org, ...Object.values(f)],
      )
    )[0].id as string;
  };
  /** A result comes in, and the rules are looked at. */
  const report = async (
    status: 'passed' | 'failed',
    { on = server(), agent = agents[0], look = true } = {},
  ) => {
    const uid = `tell-${++n}`;
    await q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms, error)
       VALUES ($1, $1, now(), $2, $3, $4, $5, 'shop', $6, 100, $7)`,
      [uid, check, org, agent.id, agent.name, status, status === 'failed' ? 'boom' : null],
    );
    if (look) await lookAtRules(on, check, agent.id);
    return uid;
  };
  const got = () => sent.map((s) => `${s.url} ${s.message.match(/^\[(.*?)\]/)![1]}`);
  const states = async () => (await q(`SELECT state FROM alert_state`)).map((r) => r.state);
  /** The history: what happened and what became of telling people. */
  const history = async () =>
    (await q(`SELECT state, delivered, delivery_error, tell_at FROM alert_events ORDER BY id`)).map(
      (e) => `${e.state} ${e.delivered} ${e.delivery_error} ${e.tell_at ? 'waits' : 'told'}`,
    );
  const outbox = async () =>
    (await q(`SELECT status, state FROM alert_outbox ORDER BY id`)).map(
      (r) => `${r.state} ${r.status}`,
    );
  /** Lets this much time pass for everything that waits. */
  const later = async (minutes: number) => {
    const by = `make_interval(mins => ${minutes})`;
    await q(`UPDATE alert_events SET tell_at = tell_at - ${by}, ts = ts - ${by}`);
    await q(
      `UPDATE alert_outbox SET next_attempt_at = next_attempt_at - ${by}, sending_until = sending_until - ${by}, created_at = created_at - ${by}`,
    );
    await q(`UPDATE alert_rules SET muted_until = muted_until - ${by}`);
    await q(
      `UPDATE alert_state SET since = since - ${by}, last_notified = last_notified - ${by}, reminded_at = reminded_at - ${by}, told_at = told_at - ${by}, escalated_at = escalated_at - ${by}`,
    );
    await q(
      `UPDATE alert_events SET detail = jsonb_set(detail, '{since}', to_jsonb((detail->>'since')::timestamptz - ${by})) WHERE detail ? 'since'`,
    );
  };
  /** Everything the timers do. */
  const timers = async (s = server()) => {
    await done(closeEnded(s.db));
    await done(tellTick(s));
    await done(remindTick(s));
    await done(outboxTick(s));
    await done(closeLeftOpen(s));
  };

  before(async () => {
    ctx = await makeApp();
    org = (await q(`SELECT id FROM orgs WHERE slug = 'main'`))[0].id;
    for (const name of ['paris', 'tokyo', 'lima'])
      agents.push(
        (
          await q(
            `INSERT INTO agents (name, site, token_hash, enabled, org_id) VALUES ($1, $1, $1, true, $2) RETURNING id, name`,
            [name, org],
          )
        )[0] as { id: string; name: string },
      );
  });
  const newCheck = async () => {
    check = (
      await q(
        `INSERT INTO checks (org_id, name, slug, type, target, interval_seconds, timeout_seconds, all_agents, enabled)
         VALUES ($1, 'Shop', 'shop', 'http', 'https://shop.test', 60, 30, true, true) RETURNING id`,
        [org],
      )
    )[0].id;
  };
  before(newCheck);
  afterEach(async () => {
    await settled();
    answers.clear();
    for (const t of [
      'alert_outbox',
      'alert_rules',
      'alert_channels',
      'maintenance_windows',
      'checks',
      'runs',
      'run_latest',
    ])
      await q(`DELETE FROM ${t}`);
    await q(`UPDATE agents SET enabled = true`);
    await newCheck();
    sent.length = 0;
  });
  after(async () => {
    await ctx.close();
  });

  describe('when a server stops half way', () => {
    /** A server whose database stops answering when it gets to a statement like this. */
    const stopsAt = (what: RegExp) => {
      const guard = <T extends object>(t: T): T =>
        new Proxy(t, {
          get(o, k) {
            const v = Reflect.get(o, k) as unknown;
            if (k === 'connect')
              return async () => guard(await (v as () => Promise<object>).call(o));
            if (typeof v !== 'function') return v;
            if (k !== 'query') return v.bind(o);
            return (...a: unknown[]) =>
              what.test(String(a[0]))
                ? Promise.reject(new Error('the server stopped'))
                : (v as (...x: unknown[]) => unknown).apply(o, a);
          },
        });
      return server(guard(ctx.db));
    };
    const quietly = async <T>(work: () => Promise<T>): Promise<T> => {
      const error = console.error;
      console.error = () => {};
      try {
        return await work();
      } finally {
        console.error = error;
      }
    };

    it('tells of what was recorded and not told', async () => {
      await rule('down', { channel_id: await channel('ops') });
      await quietly(() => report('failed', { on: stopsAt(/UPDATE alert_events SET tell_at/) }));
      assert.deepEqual(await states(), ['firing']);
      assert.deepEqual(await history(), ['firing null null waits']);
      assert.equal(sent.length, 0);
      await timers();
      assert.deepEqual(got(), ['ops FIRING']);
      assert.deepEqual(await history(), ['firing true null told']);
      await timers();
      assert.equal(sent.length, 1, 'once');
    });

    it('tells of what another server had begun to tell, once that is sure not to go on', async () => {
      await rule('down', { channel_id: await channel('ops') });
      await quietly(() => report('failed', { on: stopsAt(/INSERT INTO alert_outbox/) }));
      assert.deepEqual(await history(), ['firing null null waits']);
      await q(
        `UPDATE alert_events SET tell_at = now() + interval '2 minutes', detail = detail - 'tries'`,
      );
      await timers();
      assert.equal(sent.length, 0, 'it may still be at it');
      await later(3);
      await timers();
      assert.deepEqual(got(), ['ops FIRING']);
    });

    it('keeps the order when another server is still telling of the start', async () => {
      await rule('down', { channel_id: await channel('ops') });
      await quietly(() => report('failed', { on: stopsAt(/UPDATE alert_events SET tell_at/) }));
      await q(`UPDATE alert_events SET tell_at = now() + interval '2 minutes'`); // it has taken the event
      await report('passed');
      await timers();
      assert.equal(sent.length, 0, 'the end waits for the start');
      await later(3); // the other server never got to it
      await timers();
      assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED']);
    });

    it('sends the short text when the longer one is the trouble', async () => {
      await rule('down', { channel_id: await channel('ops') });
      await quietly(() => report('failed', { on: stopsAt(/FROM change_events/) }));
      assert.deepEqual(got(), ['ops FIRING'], 'what else is known is only an addition');
      sent.length = 0;
      await quietly(() => report('passed', { on: stopsAt(/UPDATE alert_events SET message/) }));
      assert.equal(sent.length, 0);
      await later(1);
      await timers();
      assert.deepEqual(
        sent.map((s) => s.message),
        ['[RESOLVED] down: Shop from paris'],
      );
    });

    it('sends what was queued, and keeps the order of an alert', async () => {
      await rule('down', { channel_id: await channel('ops') });
      await quietly(() => report('failed', { on: stopsAt(/sending_until = now\(\)/) }));
      assert.deepEqual(await outbox(), ['firing pending']);
      await report('passed');
      assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED'], 'the first one first');
      assert.deepEqual(await outbox(), ['firing sent', 'ok sent']);
    });
  });

  describe('while a rule is muted', () => {
    const mute = async (id: string, minutes: number) =>
      assert.equal(await muteRule(ctx.db, org, id, minutes), true);

    it('holds an alert back, and tells of it when the mute is over and it is still there', async () => {
      const id = await rule('down', { channel_id: await channel('ops') });
      await mute(id, 30);
      await report('failed');
      assert.deepEqual(await history(), ['firing null muted waits']);
      await timers();
      assert.equal(sent.length, 0);
      await later(31);
      await timers();
      assert.deepEqual(got(), ['ops FIRING']);
      assert.match(sent[0].message, /failed\. It started 31 min ago\. /);
      assert.deepEqual(await history(), ['firing true null told']);
      const s = (await q(`SELECT told_at, last_notified FROM alert_state`))[0];
      assert.ok(s.told_at && s.last_notified, 'reminders and escalation count from here');
    });

    it('never speaks of a problem that came and went', async () => {
      const id = await rule('down', { channel_id: await channel('ops') });
      await mute(id, 30);
      await report('failed');
      await report('passed');
      assert.deepEqual(await history(), ['firing null muted waits', 'ok null muted waits']);
      await later(31);
      await timers();
      assert.equal(sent.length, 0);
      assert.deepEqual(await history(), ['firing null muted told', 'ok null muted told']);
    });

    it('says at the end that a problem people know of is over', async () => {
      const id = await rule('down', { channel_id: await channel('ops') });
      await report('failed');
      await mute(id, 30);
      await report('passed');
      assert.deepEqual(got(), ['ops FIRING']);
      await later(31);
      await timers();
      assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED']);
      assert.match(
        sent[1].message,
        /It lasted \d+ s\./,
        'how long it lasted, not when it was told',
      );
    });

    it('tells at once when somebody ends the mute, and waits longer when somebody extends it', async () => {
      const id = await rule('down', { channel_id: await channel('ops') });
      await mute(id, 30);
      await report('failed');
      await mute(id, 90);
      await later(31);
      await timers();
      assert.equal(sent.length, 0, 'extended');
      await mute(id, 0);
      await timers();
      assert.deepEqual(got(), ['ops FIRING']);
    });

    it('keeps quiet about reminders and escalations, and does not catch up on them', async () => {
      const id = await rule('down', {
        channel_id: await channel('ops'),
        renotify_minutes: 10,
        escalate_after_minutes: 10,
        escalate_channel_id: await channel('boss'),
      });
      await report('failed');
      await mute(id, 60);
      await later(45);
      await timers();
      assert.deepEqual(got(), ['ops FIRING']);
      assert.equal((await history()).length, 1);
      await later(20);
      await timers();
      assert.deepEqual(got().sort(), ['boss ESCALATED', 'ops FIRING', 'ops STILL FIRING']);
    });
  });

  describe('speaking up again', () => {
    const nagging = async (fields: Record<string, unknown> = {}) =>
      rule('down', {
        channel_id: await channel('ops'),
        renotify_minutes: 10,
        ...fields,
      });

    it('reminds once when two servers do it at the same moment', async () => {
      await nagging();
      await report('failed');
      await later(11);
      const n = await Promise.all([remindTick(server()), remindTick(server())]);
      await settled();
      assert.deepEqual(n.sort(), [0, 1]);
      assert.deepEqual(got(), ['ops FIRING', 'ops STILL FIRING']);
    });

    it('ends an alert instead when the newest result says it is over', async () => {
      await nagging();
      await report('failed');
      await later(11);
      await report('passed', { look: false }); // stored, and the server stopped before it looked
      assert.equal(await done(remindTick(server())), 0);
      assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED']);
    });

    it('keeps quiet during maintenance', async () => {
      await nagging();
      await report('failed');
      await q(
        `INSERT INTO maintenance_windows (name, check_id, starts_at, ends_at, created_by, org_id) VALUES ('upgrade', $1, now() - interval '1 hour', now() + interval '1 hour', 't', $2)`,
        [check, org],
      );
      await later(11);
      assert.equal(await done(remindTick(server())), 0);
      await q(`DELETE FROM maintenance_windows`);
      assert.equal(await done(remindTick(server())), 1);
    });

    it('also reminds when nobody could be reached the first time', async () => {
      await nagging();
      answers.set('ops', async () => ({ status: 404 }));
      await report('failed');
      assert.deepEqual(await outbox(), ['firing dead']);
      answers.clear();
      await later(11);
      assert.equal(await done(remindTick(server())), 1);
      assert.deepEqual(got(), ['ops STILL FIRING']);
    });

    it('drops a reminder that waits when somebody takes the alert on', async () => {
      await nagging();
      await report('failed');
      await later(11);
      answers.set('ops', async () => ({ status: 503 }));
      assert.equal(await done(remindTick(server())), 1);
      assert.deepEqual(await outbox(), ['firing sent', 'firing pending']);
      await q(`UPDATE alert_state SET acked_at = now(), acked_by = 'me'`);
      answers.clear();
      await later(1);
      await done(outboxTick(server()));
      assert.deepEqual(got(), ['ops FIRING']);
      assert.deepEqual(await outbox(), ['firing sent', 'firing superseded']);
    });
  });

  describe('receivers', () => {
    it('get a notice once when two servers want to send it, and the next one after it', async () => {
      await rule('down', { channel_id: await channel('ops') });
      let answer = () => {};
      const slow = new Promise<{ status: number }>((x) => (answer = () => x({ status: 200 })));
      let asked = 0;
      answers.set('ops', () => (++asked === 1 ? slow : Promise.resolve({ status: 200 })));
      const uid = `tell-${++n}`;
      await q(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms, error) VALUES ($1, $1, now(), $2, $3, $4, 'paris', 'shop', 'failed', 1, 'boom')`,
        [uid, check, org, agents[0].id],
      );
      const first = lookAtRules(server(), check, agents[0].id);
      const until = async (what: () => boolean) => {
        const end = Date.now() + 5000;
        while (!what() && Date.now() < end) await new Promise((x) => setTimeout(x, 10));
      };
      await until(() => asked === 1);
      assert.equal(asked, 1);
      // the other server finds the same notice, and then the end of the problem behind it
      const other = server(new Proxy(ctx.db, {}));
      await q(`UPDATE alert_outbox SET next_attempt_at = now()`);
      assert.equal(await outboxTick(other), 1);
      await report('passed', { on: other, look: false });
      const ended = lookAtRules(other, check, agents[0].id);
      await new Promise((x) => setTimeout(x, 300));
      assert.equal(asked, 1, 'the first one is still on its way');
      answer();
      await Promise.all([first, ended]);
      assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED']);
      assert.deepEqual(await outbox(), ['firing sent', 'ok sent']);
    });

    it('does not keep the others waiting for one that does not answer', async () => {
      let answer = () => {};
      const slow = new Promise<{ status: number }>((x) => (answer = () => x({ status: 200 })));
      answers.set('slow', () => slow);
      await rule('one', { channel_id: await channel('slow') });
      await rule('two', { channel_id: await channel('quick') });
      const uid = `tell-${++n}`;
      await q(
        `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms, error) VALUES ($1, $1, now(), $2, $3, $4, 'paris', 'shop', 'failed', 1, 'boom')`,
        [uid, check, org, agents[0].id],
      );
      const all = lookAtRules(server(), check, agents[0].id);
      const end = Date.now() + 5000;
      while (!sent.length && Date.now() < end) await new Promise((x) => setTimeout(x, 10));
      assert.deepEqual(got(), ['quick FIRING']);
      answer();
      await all;
      assert.deepEqual(got(), ['quick FIRING', 'slow FIRING']);
    });

    it('leaves one alone for as long as it asks, with everything there is for it', async () => {
      const ops = await channel('ops');
      await rule('down', { channel_id: ops });
      answers.set('ops', async () => ({ status: 429, retryAfter: '600' }));
      await report('failed');
      const wait = async () =>
        q(
          `SELECT status, attempts, last_error, extract(epoch FROM next_attempt_at - now())::int AS s FROM alert_outbox ORDER BY id`,
        );
      const [r] = await wait();
      assert.deepEqual([r.status, r.attempts, r.last_error], ['pending', 0, 'HTTP 429']);
      assert.ok(r.s > 590 && r.s <= 600, `${r.s} s`);
      // another notice for the same receiver, queued before, waits as well
      await q(
        `INSERT INTO alert_outbox (dedup_key, org_id, alert_key, state, since, channel, channel_id, event) VALUES ('other', $1, 'slo:x', 'ok', now(), '{"name":"ops","kind":"webhook"}', $2, '{"state":"ok","rule":"r","check":"c","agent":"","message":"[RESOLVED] r"}')`,
        [org, ops],
      );
      await later(10);
      await q(`UPDATE alert_outbox SET next_attempt_at = now() WHERE dedup_key <> 'other'`);
      await q(
        `UPDATE alert_outbox SET next_attempt_at = now() + interval '5 seconds' WHERE dedup_key = 'other'`,
      );
      await done(outboxTick(server()));
      const [, other] = await wait();
      assert.ok(other.s > 590, `${other.s} s`);
      answers.clear();
      await later(11);
      await done(outboxTick(server()));
      assert.deepEqual(got().sort(), ['ops FIRING', 'ops RESOLVED']);
    });

    it('texts only the numbers that were not reached when it tries again', async () => {
      const texts: string[] = [];
      let bad = true;
      const gateway: Sender = {
        db: ctx.db,
        cfg: ctx.cfg,
        fetch: async (_url, init: { body: string }) => {
          const to = JSON.parse(init.body).to as string;
          const ok = !(bad && to === '+15550000002');
          if (ok) texts.push(to);
          return { ok, status: ok ? 200 : 500 };
        },
      };
      await rule('down', {
        channel_id: await channel('phones', {
          kind: 'sms',
          settings: {
            method: 'POST',
            content_type: 'application/json',
            body: '{"to":"{{to}}","text":"{{message}}"}',
            message: '{{status}} {{check}}',
            to: '+15550000001, +15550000002, +15550000003',
          },
        }),
      });
      await report('failed', { on: gateway });
      assert.deepEqual(texts.sort(), ['+15550000001', '+15550000003']);
      assert.match((await history())[0], /^firing false \+15550000002: HTTP 500 told$/);
      bad = false;
      await later(1);
      await done(outboxTick(gateway));
      assert.deepEqual(texts.sort(), ['+15550000001', '+15550000002', '+15550000003']);
      assert.deepEqual(await outbox(), ['firing sent']);
    });

    it('uses an address that was corrected for what still waits', async () => {
      const id = await channel('typo');
      await rule('down', { channel_id: id });
      answers.set('typo', async () => ({ status: 503 }));
      await report('failed');
      await q(`UPDATE alert_channels SET url = 'https://hooks.example.com/right' WHERE id = $1`, [
        id,
      ]);
      await later(1);
      await done(outboxTick(server()));
      assert.deepEqual(got(), ['right FIRING']);
    });

    it('does not send to a channel that was switched off or deleted meanwhile, and says so', async () => {
      const id = await channel('ops');
      await rule('down', { channel_id: id });
      answers.set('ops', async () => ({ status: 503 }));
      await report('failed');
      answers.clear();
      await q(`UPDATE alert_channels SET enabled = false WHERE id = $1`, [id]);
      await later(1);
      await done(outboxTick(server()));
      assert.equal(sent.length, 0);
      assert.deepEqual(await outbox(), ['firing dead']);
      assert.match((await history())[0], /^firing false the channel is switched off/);
    });

    it('tells a channel that is named twice once', async () => {
      const a = await channel('ops');
      const b = await channel('ops again', { url: 'https://hooks.example.com/ops' });
      const id = await rule('down', { channel_id: a });
      await q(`INSERT INTO alert_rule_channels (rule_id, channel_id) VALUES ($1, $2), ($1, $3)`, [
        id,
        a,
        b,
      ]);
      await report('failed');
      assert.deepEqual(got(), ['ops FIRING']);
    });
  });

  describe('the end of an alert that nothing else would end', () => {
    it('is told to whoever was told of the problem, whichever way it went away', async () => {
      const ways: [string, () => Promise<unknown>, RegExp][] = [
        ['rule deleted', () => q(`DELETE FROM alert_rules`), /: the rule was deleted$/],
        ['check deleted', () => q(`DELETE FROM checks`), /: the check was deleted$/],
        [
          'agent deleted',
          () => q(`DELETE FROM agents WHERE name = 'gone'`),
          /: the agent was deleted$/,
        ],
        [
          'agent off',
          () => q(`UPDATE agents SET enabled = false WHERE name = 'gone'`),
          /: the agent was turned off$/,
        ],
        ['check paused', () => q(`UPDATE checks SET enabled = false`), /: the check was paused$/],
        [
          'rule off',
          () => q(`UPDATE alert_rules SET enabled = false`),
          /: the rule was turned off$/,
        ],
        [
          'rule for another type',
          () => q(`UPDATE alert_rules SET check_type = 'tcp'`),
          /: the rule no longer watches this check$/,
        ],
        ['quorum', () => q(`UPDATE alert_rules SET min_agents = 2`), /: the rule was changed$/],
        [
          'not run there any more',
          () => q(`UPDATE checks SET all_agents = false`),
          /: the agent no longer runs this check$/,
        ],
      ];
      for (const [name, go, why] of ways) {
        const gone = (
          await q(
            `INSERT INTO agents (name, site, token_hash, enabled, org_id) VALUES ('gone', '', 'gone', true, $1) RETURNING id, name`,
            [org],
          )
        )[0] as { id: string; name: string };
        await rule('down', { channel_id: await channel('ops') });
        await report('failed', { agent: gone });
        assert.deepEqual(got(), ['ops FIRING'], name);
        await go();
        await timers();
        await timers();
        assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED'], name);
        assert.equal(sent[1].dedup, sent[0].dedup, `${name}: receivers can match the two`);
        assert.match(sent[1].message, /^\[RESOLVED\] down: Shop from gone: /, name);
        assert.match(sent[1].message, why, name);
        assert.ok(!(await states()).includes('firing'), name);
        for (const t of [
          'alert_outbox',
          'alert_rules',
          'alert_channels',
          'checks',
          'runs',
          'run_latest',
        ])
          await q(`DELETE FROM ${t}`);
        await q(`DELETE FROM agents WHERE name = 'gone'`);
        await newCheck();
        sent.length = 0;
      }
    });

    it('also when it was not a rule that watched, but an objective, a measure or a test on devices', async () => {
      const ops = await channel('ops');
      const make = async (sql: string) => (await q(sql, [org]))[0].id as string;
      const slo = await make(
        `INSERT INTO slos (org_id, name, objective, window_days) VALUES ($1, 'checkout', 99.9, 30) RETURNING id`,
      );
      const measure = await make(
        `INSERT INTO measure_alerts (org_id, name, threshold) VALUES ($1, 'slow sites', 800) RETURNING id`,
      );
      const test = await make(
        `INSERT INTO endpoint_tests (org_id, name, type, target) VALUES ($1, 'intranet', 'http', 'https://intranet.test') RETURNING id`,
      );
      await q(`INSERT INTO slo_state (slo_id, level) VALUES ($1, 'fast')`, [slo]);
      await q(
        `INSERT INTO measure_alert_state (alert_id, org_id, key) VALUES ($1, $2, 'Tokyo: 3'), ($1, $2, 'Lima')`,
        [measure, org],
      );
      await q(`INSERT INTO endpoint_alert_state (test_id, state) VALUES ($1, 'firing')`, [test]);
      const about = [
        [`slo:${slo}`, 'SLO: checkout', ''],
        [`measure:${measure}:Tokyo: 3`, 'slow sites', 'Tokyo: 3'],
        [`measure:${measure}:Lima`, 'slow sites', 'Lima'],
        [`endpoint:${test}`, 'Endpoint: intranet', 'endpoints'],
      ];
      for (const [alert, name, agent] of about)
        sendSoon(
          server(),
          await inTransaction(ctx.db, (c) =>
            recordChange(c, {
              org,
              alert,
              since: new Date(),
              channel: ops,
              event: {
                state: 'firing',
                rule: name,
                check: '',
                agent,
                message: `[FIRING] ${name}`,
                dedup: alert,
              },
            }),
          ),
        );
      await settled();
      assert.equal(sent.length, 4);
      sent.length = 0;
      await timers();
      assert.equal(sent.length, 0, 'they are still there');
      await q(`DELETE FROM measure_alert_state WHERE key = 'Lima'`); // the question was changed: this group is no longer asked about
      await timers();
      assert.deepEqual(
        sent.map((s) => [s.dedup, s.message]),
        [[`measure:${measure}:Lima`, '[RESOLVED] slow sites from Lima: the alert was changed']],
      );
      sent.length = 0;
      await q(`DELETE FROM slos`);
      await q(`DELETE FROM measure_alerts`);
      await q(`DELETE FROM endpoint_tests`);
      await timers();
      await timers();
      assert.deepEqual(sent.map((s) => `${s.dedup} ${s.message}`).sort(), [
        `endpoint:${test} [RESOLVED] Endpoint: intranet from endpoints: the test was deleted`,
        `measure:${measure}:Tokyo: 3 [RESOLVED] slow sites from Tokyo: 3: the alert was deleted`,
        `slo:${slo} [RESOLVED] SLO: checkout: the objective was deleted`,
      ]);
    });

    it('is not told to a channel that never heard of the problem', async () => {
      await rule('down', { channel_id: await channel('ops') });
      answers.set('ops', async () => ({ status: 404 }));
      await report('failed');
      answers.clear();
      await q(`DELETE FROM alert_rules`);
      await timers();
      assert.equal(sent.length, 0);
    });

    it('is also told to a channel that was taken off the rule meanwhile', async () => {
      const [a, b] = [await channel('first'), await channel('second')];
      const id = await rule('down', { channel_id: a });
      await report('failed');
      await q(`UPDATE alert_rules SET channel_id = $2 WHERE id = $1`, [id, b]);
      await report('passed');
      assert.deepEqual(got().sort(), ['first FIRING', 'first RESOLVED', 'second RESOLVED']);
    });

    it('starts afresh when the check runs again and the problem is still there', async () => {
      await rule('down', { channel_id: await channel('ops') });
      await report('failed');
      await q(`UPDATE checks SET enabled = false`);
      await timers();
      await q(`UPDATE checks SET enabled = true`);
      await report('failed');
      assert.deepEqual(got(), ['ops FIRING', 'ops RESOLVED', 'ops FIRING']);
      assert.match(sent[2].message, /^\[FIRING\] down: Shop from paris: failed\. Boom\./);
    });
  });
});
