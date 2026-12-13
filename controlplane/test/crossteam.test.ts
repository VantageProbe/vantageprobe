import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { seedDemo } from '../src/demo';
import { ADMIN, enc, form, makeApp, type TestCtx } from './helpers';

// Team isolation, tested the way an attacker would: every route the server registers is called, as another team, with the real ids of
// the first team's records, and with every kind of request. Nothing of the first team may come back, and nothing of it may change.
// This covers pages, forms and the REST API, and it picks up routes added later without being told about them.
const SKIP =
  /logout|\/login|\/oidc|\/settings\/orgs|\/org\/switch|\/settings\/members|\/scim\/|\/api\/v1\/agent\/|\/rum\/|\/rum\.js|\/ping\/|\/heartbeat\/|\/assets|\/healthz|\/readyz|\/metrics|^\/status\/|\/unsubscribe|\/subscribe|\/share\//;

describe('one team cannot reach another team’s records', () => {
  let ctx: TestCtx;
  let orgA = '';
  let tokenB = '';
  const candidates = new Set<string>();
  const markers = new Set<string>();
  const tables: string[] = [];
  const q = (sql: string, p: unknown[] = []) => ctx.db.query(sql, p);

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

  before(async () => {
    ctx = await makeApp();
    orgA = (await q('SELECT id FROM orgs ORDER BY created_at LIMIT 1')).rows[0].id;
    await seedDemo(ctx.db, fs.mkdtempSync(path.join(os.tmpdir(), 'vantageprobe-xteam-')));
    await ctx.app.inject({
      method: 'POST',
      url: '/settings/orgs',
      headers: { ...ADMIN, ...form },
      payload: enc({ name: 'Other Team' }),
    });
    const t = await ctx.app.inject({
      method: 'POST',
      url: '/settings/tokens',
      headers: { ...ADMIN, ...form, cookie: 'cs_org=other-team' },
      payload: enc({ name: 'other', role: 'admin' }),
    });
    tokenB = /cs_[A-Za-z0-9_-]{20,}/.exec(t.body)![0];

    // every table that belongs to a team, the ids and names its rows have
    const owned = (
      await q(
        `SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'org_id' ORDER BY 1`,
      )
    ).rows.map((r) => r.table_name as string);
    for (const t of owned) {
      if (/^(orgs|audit_log|alert_state|jobs|job_live|run_latest)$/.test(t) || /^runs_/.test(t))
        continue;
      tables.push(t);
      const cols = (
        await q(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
          [t],
        )
      ).rows.map((r) => r.column_name as string);
      for (const c of ['id', 'uid', 'slug']) {
        if (!cols.includes(c)) continue;
        for (const r of (
          await q(`SELECT ${c}::text AS v FROM ${t} WHERE org_id = $1 ORDER BY 1 LIMIT 3`, [orgA])
        ).rows)
          candidates.add(r.v);
      }
      for (const c of ['name', 'title', 'slug']) {
        if (!cols.includes(c)) continue;
        for (const r of (
          await q(`SELECT ${c}::text AS v FROM ${t} WHERE org_id = $1 LIMIT 40`, [orgA])
        ).rows)
          if (r.v && r.v.length >= 6 && /[-\s()0-9]/.test(r.v)) markers.add(r.v);
      }
    }
    for (const n of (await q(`SELECT name FROM orgs`)).rows) markers.delete(n.name);
  });
  after(async () => {
    await ctx.close();
  });

  it('has real records to try', () => {
    assert.ok(candidates.size >= 25, `only ${candidates.size} ids found`);
    assert.ok(markers.size >= 10, `only ${markers.size} names to look for`);
    assert.ok(tables.length >= 15, `only ${tables.length} team tables`);
    assert.ok(
      routes().filter((r) => r.path.includes(':')).length >= 80,
      'too few routes with an id in them',
    );
  });

  it('would notice a leak: the owning team sees these names, the other team does not', async () => {
    const seen = async (headers: Record<string, string>) => {
      const bodies = await Promise.all(
        ['/checks', '/agents', '/alerts'].map((u) =>
          ctx.app.inject({ method: 'GET', url: u, headers }),
        ),
      );
      return [...markers].filter((m) => bodies.some((b) => b.body.includes(m))).length;
    };
    assert.ok(
      (await seen(ADMIN)) >= 5,
      'the markers are not found where they belong, so the sweep below could not find a leak',
    );
    assert.equal(await seen({ ...ADMIN, cookie: 'cs_org=other-team' }), 0);
  });

  it('shows nothing of the first team, and changes nothing, whatever is asked', async () => {
    const before = await snapshot();
    const leaks: string[] = [];
    const server: string[] = [];
    let requests = 0;
    const asB = { ...ADMIN, cookie: 'cs_org=other-team' };
    const noBody = { ...form };
    for (const { method, path: route } of routes()) {
      if (SKIP.test(route)) continue;
      const params = route.match(/:[A-Za-z_]+/g) ?? [];
      const ids = params.length ? [...candidates] : [''];
      for (const id of ids) {
        const url = route.replace(/:[A-Za-z_]+/g, id).replace(/\*/g, 'x');
        const api = url.startsWith('/api/v1/org');
        const res = await ctx.app.inject({
          method: method as 'GET',
          url,
          headers: api ? { authorization: `Bearer ${tokenB}`, ...noBody } : { ...asB, ...noBody },
          payload: method === 'GET' ? undefined : enc({}),
        });
        requests++;
        if (res.statusCode >= 500) server.push(`${method} ${url} -> ${res.statusCode}`);
        if (res.statusCode < 300 && res.statusCode >= 200) {
          for (const m of markers)
            if (res.body.includes(m)) {
              leaks.push(`${method} ${url} shows “${m}”`);
              break;
            }
        }
      }
    }
    assert.ok(requests > 1500, `only ${requests} requests were made`);
    assert.deepEqual(leaks.slice(0, 20), [], `${leaks.length} leaks`);
    assert.deepEqual(server.slice(0, 20), [], `${server.length} server errors`);
    const after = await snapshot();
    const changed = Object.keys(before).filter((t) => before[t] !== after[t]);
    assert.deepEqual(changed, [], `the first team’s data changed in: ${changed.join(', ')}`);
  });

  it('serves evidence files only to the team they belong to, and never outside the evidence folder', async () => {
    const run = (await q(`SELECT uid FROM runs WHERE org_id = $1 ORDER BY uid LIMIT 1`, [orgA]))
      .rows[0].uid as string;
    const other = (
      await q(`SELECT uid FROM runs WHERE org_id = $1 ORDER BY uid DESC LIMIT 1`, [orgA])
    ).rows[0].uid as string;
    const root = ctx.cfg.artifactDir;
    fs.mkdirSync(path.join(root, run, 'html'), { recursive: true });
    fs.writeFileSync(path.join(root, run, 'html', 'index.html'), 'evidence of the first team');
    fs.mkdirSync(path.join(root, other), { recursive: true });
    fs.writeFileSync(path.join(root, other, 'note.txt'), 'another run of the first team');
    fs.writeFileSync(path.join(root, '.secret'), 'not evidence');
    const asA = { ...ADMIN };
    const asB = { ...ADMIN, cookie: 'cs_org=other-team' };
    // The test client tidies ".." out of a path before the server sees it, a real client need not: these go over a socket, as written.
    await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    const port = (ctx.app.server.address() as { port: number }).port;
    const raw = (urlPath: string, headers: Record<string, string>) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: urlPath, method: 'GET', headers },
          (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on('error', reject);
        req.end();
      });

    const own = await raw(`/artifacts/${run}/html/index.html`, asA);
    assert.equal(own.status, 200);
    assert.match(own.body, /evidence of the first team/);
    assert.equal(
      (await raw(`/artifacts/${run}/html/index.html`, asB)).status,
      404,
      'another team gets nothing',
    );

    // a second team's run: the first team's run id in front, the other team's file behind it
    await q(`INSERT INTO orgs (name, slug) VALUES ('Third', 'third') ON CONFLICT DO NOTHING`);
    const orgC = (await q(`SELECT id FROM orgs WHERE slug = 'third'`)).rows[0].id;
    await q(
      `INSERT INTO runs (uid, run_id, ts, check_id, org_id, agent_uuid, agent_id, test_id, status, duration_ms)
       SELECT 'job-777001', 'job-777001', now(), check_id, $1, agent_uuid, agent_id, test_id, 'passed', 1 FROM runs WHERE org_id = $2 LIMIT 1`,
      [orgC, orgA],
    ).catch(() => undefined);
    fs.mkdirSync(path.join(root, 'job-777001'), { recursive: true });
    fs.writeFileSync(path.join(root, 'job-777001', 'secret.txt'), "the third team's evidence");

    const attempts = [
      `/artifacts/${run}/../job-777001/secret.txt`,
      `/artifacts/${run}/%2e%2e/job-777001/secret.txt`,
      `/artifacts/${run}/.%2e/job-777001/secret.txt`,
      `/artifacts/${run}%2F..%2Fjob-777001/secret.txt`,
      `/artifacts/${run}/..%2Fjob-777001/secret.txt`,
      `/artifacts/${run}/..%5Cjob-777001/secret.txt`,
      `/artifacts/${run}/html/../../job-777001/secret.txt`,
      `/artifacts/${run}/../.secret`,
      `/artifacts/../.secret`,
      `/artifacts/%2e%2e/.secret`,
      `/artifacts/.secret`,
      `/artifacts/${run}//etc/passwd`,
      `/artifacts/${run}/html/index.html%00.png`,
    ];
    for (const url of attempts) {
      for (const [who, headers] of [
        ['owner', asA],
        ['other team', asB],
      ] as const) {
        const res = await raw(url, headers);
        assert.ok(
          !/third team|not evidence|root:/.test(res.body),
          `${who} reached another team's or a non-evidence file through ${url}: ${res.status} ${res.body.slice(0, 60)}`,
        );
      }
    }
  });
});
