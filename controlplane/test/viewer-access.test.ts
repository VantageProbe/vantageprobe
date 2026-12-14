import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedDemo } from '../src/demo';
import { ADMIN, VIEWER, enc, form, makeApp, type TestCtx } from './helpers';

// A viewer may look and may not change. Every route that is not a plain read is called as a viewer, with real ids, and must be refused
// without changing anything; and the pages a viewer can open are the ones meant for viewers, not account or team administration.
const SKIP =
  /logout|\/login|\/oidc|\/org\/switch|\/scim\/|\/api\/v1\/agent\/|\/rum\/|\/rum\.js|\/ping\/|\/heartbeat\/|\/assets|\/healthz|\/readyz|\/metrics|^\/status\/|\/unsubscribe|\/subscribe/;
// what a viewer is meant to be able to do with a POST: leave, or change their own password
const VIEWER_OK = /^POST \/(logout|settings\/password|account\/password|org\/switch)/;
// pages that exist for administration, which a viewer must not be able to open
const ADMIN_ONLY = /^\/(settings\/(members|tokens|roles|teams|orgs)|audit|scim|settings\/sso)/;

describe('what a viewer can and cannot do', () => {
  let ctx: TestCtx;
  let orgA = '';
  const candidates = new Set<string>();
  const tables: string[] = [];
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);
  const routes = () => {
    const found: { method: string; path: string }[] = [];
    for (const line of ctx.app.printRoutes({ commonPrefix: false }).split('\n')) {
      const m = /(\/\S*) \(([A-Z, ]+)\)/.exec(line);
      if (!m) continue;
      for (const method of m[2].split(', '))
        if (method !== 'HEAD' && method !== 'OPTIONS') found.push({ method, path: m[1] });
    }
    return found;
  };
  const snapshot = async () => {
    const out: Record<string, string> = {};
    for (const t of tables) {
      const r = await q(
        `SELECT count(*)::int AS n, md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM ${t} x WHERE org_id = $1`,
        [orgA],
      );
      out[t] = `${r.rows[0].n}:${r.rows[0].h}`;
    }
    return out;
  };

  before(async () => {
    ctx = await makeApp();
    orgA = (await q('SELECT id FROM orgs ORDER BY created_at LIMIT 1')).rows[0].id;
    await seedDemo(ctx.db, fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-roles-')));
    const owned = (
      await q(
        `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'org_id' ORDER BY 1`,
      )
    ).rows.map((r) => r.table_name as string);
    for (const t of owned) {
      if (
        /^(orgs|audit_log|alert_state|jobs|job_live|run_latest|sessions|users)$/.test(t) ||
        /^runs_/.test(t)
      )
        continue;
      tables.push(t);
      const cols = (
        await q(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
          [t],
        )
      ).rows.map((r) => r.column_name as string);
      for (const c of ['id', 'uid', 'slug'])
        if (cols.includes(c))
          for (const r of (
            await q(`SELECT ${c}::text AS v FROM ${t} WHERE org_id = $1 ORDER BY 1 LIMIT 2`, [orgA])
          ).rows)
            candidates.add(r.v);
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('refuses every change, and changes nothing', async () => {
    // the refusals below only mean something if the same request succeeds for an administrator
    const check = (await q(`SELECT id FROM checks WHERE org_id = $1 LIMIT 1`, [orgA])).rows[0].id;
    for (let i = 0; i < 2; i++) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/checks/${check}/toggle`,
        headers: { ...ADMIN, ...form },
        payload: enc({}),
      });
      assert.equal(res.statusCode, 302, 'an administrator can pause and resume a check');
    }
    const before = await snapshot();
    const allowed: string[] = [];
    let requests = 0;
    for (const { method, path: route } of routes()) {
      if (method === 'GET' || SKIP.test(route) || VIEWER_OK.test(`${method} ${route}`)) continue;
      const ids = (route.match(/:[A-Za-z_]+/g) ?? []).length ? [...candidates] : [''];
      for (const id of ids) {
        const url = route.replace(/:[A-Za-z_]+/g, id).replace(/\*/g, 'x');
        const res = await ctx.app.inject({
          method: method as 'POST',
          url,
          headers: { ...VIEWER, ...form },
          payload: enc({ name: 'x' }),
        });
        requests++;
        if (res.statusCode < 400) allowed.push(`${method} ${url} -> ${res.statusCode}`);
      }
    }
    assert.ok(requests > 800, `only ${requests} requests were made`);
    assert.deepEqual(allowed.slice(0, 25), [], `${allowed.length} changes were not refused`);
    const after = await snapshot();
    const changed = Object.keys(before).filter((t) => before[t] !== after[t]);
    assert.deepEqual(changed, [], `data changed in: ${changed.join(', ')}`);
  });

  it('keeps the administration pages from a viewer, and shows the administrator everything', async () => {
    const open: string[] = [];
    for (const { method, path: route } of routes()) {
      if (method !== 'GET' || SKIP.test(route) || route.includes(':') || !ADMIN_ONLY.test(route))
        continue;
      const v = await ctx.app.inject({ method: 'GET', url: route, headers: VIEWER });
      if (v.statusCode < 300) open.push(`${route} -> ${v.statusCode}`);
    }
    assert.deepEqual(open, [], 'a viewer can open administration pages');
    for (const route of ['/settings', '/audit'])
      assert.equal(
        (await ctx.app.inject({ method: 'GET', url: route, headers: ADMIN })).statusCode,
        200,
        route,
      );
  });
});
