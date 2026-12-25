import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, form, enc, makeApp, AGENT_AUTH, type TestCtx } from './helpers';
import { asSystem, scopeHook, setScopeOrg } from '../src/db';
import { sha256 } from '../src/auth';
import { scheduleTick } from '../src/scheduler';
import { assertText } from './dom';

/** Runs fn the way a signed-in request does: scoped to one team, and for some people to some folders of its checks. */
const asTeam = <T>(
  orgId: string,
  fn: () => Promise<T>,
  folders: string[] | null = null,
): Promise<T> =>
  new Promise((resolve, reject) =>
    scopeHook(null, null, () => {
      setScopeOrg(orgId, folders);
      fn().then(resolve, reject);
    }),
  );

describe('row-level security', () => {
  let ctx: TestCtx;
  let A: string, B: string;
  const post = (
    url: string,
    payload: Record<string, string>,
    headers: Record<string, string> = ADMIN,
  ) =>
    ctx.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, ...form },
      payload: enc(payload),
    });
  const token = async (orgId: string, name: string) => {
    const t = `cs_rls_${name}`;
    await ctx.db.query(
      `INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1,$2,$3,'admin','t')`,
      [orgId, name, sha256(t)],
    );
    return { authorization: `Bearer ${t}` };
  };
  before(async () => {
    ctx = await makeApp();
    await post('/settings/orgs', { name: 'Alpha' });
    await post('/settings/orgs', { name: 'Beta' });
    A = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'alpha'`)).rows[0].id;
    B = (await ctx.db.query(`SELECT id FROM orgs WHERE slug = 'beta'`)).rows[0].id;
    for (const [o, n] of [
      [A, 'alpha-check'],
      [B, 'beta-check'],
    ]) {
      const id = (
        await ctx.db.query(
          `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ($1,$1,'http','https://x.test',60,$2) RETURNING id`,
          [n, o],
        )
      ).rows[0].id;
      await ctx.db.query(
        `INSERT INTO alert_channels (name, kind, url, org_id) VALUES ($1,'webhook','https://h.test',$2)`,
        [n, o],
      );
      await ctx.db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, test_id, status) VALUES ($1,$1,now(),$2,'x','passed')`,
        ['run-' + n, id],
      );
      await ctx.db.query(
        `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ($1,'s',5, (SELECT org_id FROM runs WHERE uid = $1), (SELECT ts FROM runs WHERE uid = $1))`,
        ['run-' + n],
      );
      await ctx.db.query(
        `INSERT INTO secrets (org_id, name, ciphertext, created_by, updated_by) VALUES ($1,'S','x','t','t')`,
        [o],
      );
    }
  });
  after(async () => {
    await ctx.close();
  });

  it('is switched on', async () => {
    assert.equal(ctx.db.rls, true);
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/healthz' })).json().rls, true);
  });

  it('every table that holds team data has a policy, so a new one cannot be forgotten', async () => {
    const withOrg = (
      await ctx.db.query(
        `SELECT table_name AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'org_id'`,
      )
    ).rows.map((r) => r.t as string);
    const exempt = new Set(['org_members', 'audit_log']); // identity and the cross-team audit trail: read before a team is chosen, or by site admins
    const off = (
      await ctx.db.query(
        `SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND NOT c.relrowsecurity`,
      )
    ).rows.map((r) => r.t as string);
    for (const t of withOrg)
      if (!exempt.has(t))
        assert.ok(
          !off.includes(t),
          `table ${t} has an org_id column but no row-level security: add it to a migration`,
        );
    // tables that hang off a team's rows
    for (const t of [
      'jobs',
      'check_agents',
      'check_sites',
      'alert_state',
      'run_steps',
      'page_perf',
      'hops',
      'run_requests',
      'status_page_components',
    ])
      assert.ok(!off.includes(t), `${t} must have a policy`);
    const withPolicy = new Set(
      (
        await ctx.db.query(
          `SELECT tablename AS t FROM pg_policies WHERE policyname = 'team_isolation'`,
        )
      ).rows.map((r) => r.t as string),
    );
    for (const t of withOrg)
      if (!exempt.has(t)) assert.ok(withPolicy.has(t), `table ${t} needs a team_isolation policy`);
    // The runtime login role (docs/operations.md) sees rows only through system_access, so a table with row-level security and no such
    // policy would silently be empty for it. Partitions are checked too: a new one is made by vantageprobe_ensure_partition.
    const rlsTables = (
      await ctx.db.query(
        `SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p') AND relrowsecurity`,
      )
    ).rows.map((r) => r.t as string);
    const system = new Set(
      (
        await ctx.db.query(
          `SELECT tablename AS t FROM pg_policies WHERE policyname = 'system_access'`,
        )
      ).rows.map((r) => r.t as string),
    );
    for (const t of rlsTables) assert.ok(system.has(t), `table ${t} needs a system_access policy`);
  });

  it('shows a scoped session only its own team, for reads, updates, deletes and inserts', async () => {
    assert.deepEqual(
      await asTeam(A, async () =>
        (await ctx.db.query('SELECT slug FROM checks')).rows.map((r) => r.slug),
      ),
      ['alpha-check'],
    );
    assert.deepEqual(
      await asTeam(A, async () =>
        (await ctx.db.query('SELECT name FROM alert_channels')).rows.map((r) => r.name),
      ),
      ['alpha-check'],
    );
    assert.equal(
      await asTeam(
        A,
        async () => (await ctx.db.query('SELECT count(*)::int AS n FROM secrets')).rows[0].n,
      ),
      1,
    );
    assert.equal(
      await asTeam(
        A,
        async () => (await ctx.db.query(`UPDATE checks SET name = 'hacked'`)).rowCount,
      ),
      1,
    );
    assert.equal(await asTeam(A, async () => (await ctx.db.query(`DELETE FROM runs`)).rowCount), 1);
    assert.equal(
      (await ctx.db.query(`SELECT name FROM checks WHERE slug = 'beta-check'`)).rows[0].name,
      'beta-check',
      'the other team was untouched',
    );
    await assert.rejects(
      asTeam(A, () =>
        ctx.db.query(
          `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id) VALUES ('x','x','http','https://x',60,$1)`,
          [B],
        ),
      ),
      /row-level security/,
    );
    await assert.rejects(
      asTeam(A, () => ctx.db.query(`UPDATE checks SET org_id = $1`, [B])),
      /row-level security/,
      'cannot hand a row to another team either',
    );
  });

  it('covers child tables through their parent', async () => {
    assert.deepEqual(
      await asTeam(B, async () =>
        (await ctx.db.query('SELECT run_uid FROM run_steps')).rows.map((r) => r.run_uid),
      ),
      ['run-beta-check'],
    );
    assert.equal(
      await asTeam(
        A,
        async () =>
          (
            await ctx.db.query(
              `SELECT count(*)::int AS n FROM run_steps WHERE run_uid = 'run-beta-check'`,
            )
          ).rows[0].n,
      ),
      0,
    );
    await assert.rejects(
      asTeam(A, () =>
        ctx.db.query(
          `INSERT INTO run_steps (run_uid, step, ms, org_id, ts) VALUES ('run-beta-check','evil',1, app_org(), now())`,
        ),
      ),
      /row-level security/,
    );
  });

  it('applies to transactions too, and does not leak scope into the next user of a connection', async () => {
    const seen = await asTeam(A, async () => {
      const c = await ctx.db.connect();
      try {
        await c.query('BEGIN');
        const n = (await c.query('SELECT count(*)::int AS n FROM checks')).rows[0].n;
        await c.query('COMMIT');
        return n;
      } finally {
        c.release();
      }
    });
    assert.equal(seen, 1);
    for (let i = 0; i < 25; i++)
      assert.equal(
        (await ctx.db.query('SELECT count(*)::int AS n FROM checks')).rows[0].n,
        2,
        'unscoped code still sees both teams',
      );
    assert.equal(
      await asTeam(A, () =>
        asSystem(
          async () => (await ctx.db.query('SELECT count(*)::int AS n FROM checks')).rows[0].n,
        ),
      ),
      2,
      'asSystem steps out of the scope',
    );
    const roles = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        i % 2
          ? asTeam(B, async () => (await ctx.db.query('SELECT slug FROM checks')).rows[0].slug)
          : asTeam(A, async () => (await ctx.db.query('SELECT slug FROM checks')).rows[0].slug),
      ),
    );
    assert.deepEqual(
      roles,
      Array.from({ length: 12 }, (_, i) => (i % 2 ? 'beta-check' : 'alpha-check')),
      'concurrent requests keep their own team',
    );
  });

  it('holds even when a route forgets its team filter', async () => {
    const tokenA = await token(A, 'alpha');
    const tokenB = await token(B, 'beta');
    const list = (h: Record<string, string>) =>
      ctx.app.inject({ method: 'GET', url: '/api/v1/org/checks', headers: h });
    const original = ctx.db.query.bind(ctx.db) as (...a: unknown[]) => unknown;
    // Simulate the bug: the checks list loses its "WHERE c.org_id = $1".
    (ctx.db as { query: unknown }).query = (text: unknown, ...rest: unknown[]) =>
      original(
        typeof text === 'string' && text.includes('FROM checks c LEFT JOIN day d')
          ? text.replace('c.org_id = $1', '$1::uuid IS NOT NULL')
          : text,
        ...rest,
      );
    try {
      assert.deepEqual(
        (await list(tokenA)).json().checks.map((c: { slug: string }) => c.slug),
        ['alpha-check'],
      );
      assert.deepEqual(
        (await list(tokenB)).json().checks.map((c: { slug: string }) => c.slug),
        ['beta-check'],
      );
      // Control: without the database layer the same broken query shows everything.
      ctx.db.rls = false;
      assert.equal(
        (await list(tokenA)).json().checks.length,
        2,
        'the bug is real; only RLS was hiding it',
      );
    } finally {
      ctx.db.rls = true;
      (ctx.db as { query: unknown }).query = original;
    }
  });

  it('falls back to query filters when the role is not available', async () => {
    ctx.db.rls = false;
    try {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/checks',
        headers: { ...ADMIN, cookie: 'cs_org=alpha' },
      });
      assert.equal(r.statusCode, 200);
      assert.match(r.body, /hacked/, 'alpha check (renamed earlier)');
      assert.ok(!r.body.includes('beta-check'));
    } finally {
      ctx.db.rls = true;
    }
  });

  it('still works for the things that must cross teams', async () => {
    // site admin's team list counts every team's checks
    const page = (
      await ctx.app.inject({ method: 'GET', url: '/settings?tab=teams', headers: ADMIN })
    ).body;
    assertText(page, /Alpha[\s\S]{0,200}\b1\b/);
    assertText(page, /Beta[\s\S]{0,200}\b1\b/);
    // scheduler (system) creates jobs for both teams; each agent only sees its own team's job
    await ctx.db.query(
      `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('beta-agent', 'x', $1, $2)`,
      [sha256('syn_beta_agent'), B],
    );
    await ctx.db.query(`UPDATE checks SET all_agents = true`);
    await scheduleTick(ctx.db);
    const lease = async (h: Record<string, string>) => {
      const r = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/agent/jobs/next?wait=0',
        headers: h,
      });
      return r.statusCode === 200 ? r.json().check.slug : null;
    };
    assert.equal(await lease({ authorization: 'Bearer syn_beta_agent' }), 'beta-check');
    assert.equal(await lease({ authorization: 'Bearer syn_beta_agent' }), null);
    // public status page (no sign-in) reads a team's data
    await ctx.db.query(
      `INSERT INTO status_pages (org_id, slug, title, published) VALUES ($1,'beta','Beta',true)`,
      [B],
    );
    assert.equal((await ctx.app.inject({ method: 'GET', url: '/status/beta' })).statusCode, 200);
    // deleting a team
    const del = await post('/settings/orgs/beta/delete', { confirm: 'Beta' });
    assert.match(String(del.headers.location), /ok=/);
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM checks WHERE org_id = $1`, [B])).rows[0]
        .n,
      0,
    );
    assert.equal(
      (await ctx.db.query(`SELECT count(*)::int AS n FROM checks WHERE org_id = $1`, [A])).rows[0]
        .n,
      1,
    );
  });
});

describe('row-level security of jobs', () => {
  let ctx: TestCtx;
  let A: string, B: string;
  before(async () => {
    ctx = await makeApp();
    const { rows } = await ctx.db.query<{ id: string }>(
      `INSERT INTO orgs (slug, name) VALUES ('alpha', 'Alpha'), ('beta', 'Beta') RETURNING id`,
    );
    [A, B] = rows.map((r) => r.id);
  });
  after(() => ctx.close());

  it('shows a job to its team, and to someone limited to some folders when they may see its check', async () => {
    const { rows: agents } = await ctx.db.query<{ id: string }>(
      `INSERT INTO agents (name, site, token_hash, org_id) VALUES ('rls-a', 'x', 'rls-a', $1), ('rls-b', 'x', 'rls-b', $2) RETURNING id`,
      [A, B],
    );
    await ctx.db.query(
      `INSERT INTO checks (slug, name, type, target, interval_seconds, org_id, group_name, enabled)
       VALUES ('j-web', 'j-web', 'http', 'https://x.test', 60, $1, 'web', false), ('j-erp', 'j-erp', 'http', 'https://x.test', 60, $1, 'erp', false),
              ('j-beta', 'j-beta', 'http', 'https://x.test', 60, $2, 'web', false)`,
      [A, B],
    );
    const queue = `INSERT INTO jobs (check_id, agent_id, status) SELECT id, $2, $3 FROM checks WHERE slug = $1`;
    await ctx.db.query(queue, ['j-web', agents[0].id, 'pending']);
    await ctx.db.query(queue, ['j-erp', agents[0].id, 'pending']);
    await ctx.db.query(queue, ['j-beta', agents[1].id, 'pending']);
    // one from before jobs had a team of their own
    await ctx.db.query(queue, ['j-erp', agents[0].id, 'done']);
    await ctx.db.query(`UPDATE jobs SET org_id = NULL, lane = NULL WHERE status = 'done'`);
    const seen = async () =>
      (
        await ctx.db.query(
          `SELECT c.slug || ' ' || j.status AS job FROM jobs j JOIN checks c ON c.id = j.check_id ORDER BY 1`,
        )
      ).rows.map((r) => r.job);
    const count = async () =>
      Number((await ctx.db.query('SELECT count(*) FROM jobs')).rows[0].count);
    assert.deepEqual(await asTeam(A, seen), ['j-erp done', 'j-erp pending', 'j-web pending']);
    assert.deepEqual(await asTeam(B, seen), ['j-beta pending']);
    assert.equal(await asTeam(A, count), 3, 'without a look at the checks too');
    assert.equal(await asTeam(A, count, ['web']), 1);
    assert.equal(await asTeam(A, count, ['erp']), 2);
    assert.equal(await asTeam(A, count, []), 0);
    const cancel = async () =>
      (await ctx.db.query('UPDATE jobs SET cancelled_at = now()')).rowCount;
    assert.equal(await asTeam(A, cancel, ['web']), 1, 'only theirs can be changed');
    const add = async (slug: string, folders: string[] | null) => {
      const { rows } = await ctx.db.query('SELECT id FROM checks WHERE slug = $1', [slug]);
      const values = [rows[0].id, agents[0].id, A];
      return asTeam(
        A,
        () =>
          ctx.db.query(
            `INSERT INTO jobs (check_id, agent_id, manual, org_id, lane) VALUES ($1, $2, true, $3, 'manual')`,
            values,
          ),
        folders,
      );
    };
    await add('j-web', ['web']);
    await assert.rejects(add('j-erp', ['web']), /row-level security/, 'a check they cannot see');
    await assert.rejects(add('j-beta', null), /row-level security/, 'a check of another team');
  });
});
