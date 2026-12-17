import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addCheckVia, makeApp, type TestCtx } from './helpers';
import { evaluateAlerts } from '../src/alerts';

describe('two results for one rule arriving together', () => {
  let ctx: TestCtx;
  let sent = 0;
  before(async () => {
    ctx = await makeApp({}, (async () => {
      sent++;
      return { ok: true, status: 200 };
    }) as never);
    await addCheckVia(ctx, { name: 'Race', slug: 'race' });
    const org = (await ctx.db.query(`SELECT id FROM orgs WHERE slug='main'`)).rows[0].id;
    await ctx.db.query(
      `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ('hook','webhook','https://hooks.example.com/x',$1)`,
      [org],
    );
    await ctx.db.query(
      `INSERT INTO alert_rules (name, kind, consecutive, channel_id, org_id) SELECT 'down','consecutive_failures',1,id,$1 FROM alert_channels`,
      [org],
    );
  });
  after(async () => {
    await ctx.close();
  });

  it('notifies once, not once per result', async () => {
    const c = (await ctx.db.query(`SELECT id, slug FROM checks`)).rows[0];
    const a = (await ctx.db.query(`SELECT id, name FROM agents WHERE NOT system LIMIT 1`)).rows[0];
    await ctx.db.query(
      `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, suite, target, project, status, raw_status, error)
       VALUES ('race-1','race-1',now(),$1,$2,$3,'','race','Race','s','','p','failed','failed','boom')`,
      [c.id, a.id, a.name],
    );
    sent = 0;
    // Both evaluators are held right after they read the rule's state, until the other has read it too: each therefore believes it is the
    // one that sees the problem first. Without a conditional claim on the write, both notify.
    let waiting: (() => void)[] = [];
    const gate = new Proxy(ctx.db, {
      get(t, k, r) {
        if (k !== 'query') return Reflect.get(t, k, r);
        return async (sql: string, ...rest: unknown[]) => {
          const res = await (t.query as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
          if (
            /FROM alert_state WHERE rule_id/.test(String(sql)) &&
            /^\s*SELECT/.test(String(sql))
          ) {
            await new Promise<void>((go) => {
              waiting.push(go);
              if (waiting.length === 2) {
                const w = waiting;
                waiting = [];
                for (const f of w) f();
              }
            });
          }
          return res;
        };
      },
    });
    const eval2 = () =>
      evaluateAlerts(
        gate,
        ctx.cfg,
        { checkId: c.id, checkSlug: c.slug, agentId: a.id, agentName: a.name, runUid: 'race-1' },
        (async () => {
          sent++;
          return { ok: true, status: 200 };
        }) as never,
      );
    await Promise.all([eval2(), eval2()]);
    assert.equal(sent, 1);
    const rows = (
      await ctx.db.query(`SELECT count(*)::int AS n FROM alert_events WHERE state = 'firing'`)
    ).rows[0];
    assert.equal(rows.n, 1);
  });
});
