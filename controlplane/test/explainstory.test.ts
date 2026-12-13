import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, addCheckVia, makeApp, type TestCtx } from './helpers';
import { failureStory } from '../src/explain';
import type { RunRow } from '../src/dbtypes';

// A failed run with what surrounds it: how far it reaches, since when, what changed since the last good run, and where to see it.
describe('a failed run, explained on the page', () => {
  let ctx: TestCtx;
  let org = '';
  let check = '';
  let home = '';
  let homeName = '';
  let paris = '';
  const run = (
    agent: string,
    agentName: string,
    status: string,
    minsAgo: number,
    n: number,
    error: string | null = null,
    version = 1,
  ) =>
    ctx.db.query(
      `INSERT INTO runs (uid, run_id, test_id, org_id, check_id, agent_id, agent_uuid, status, error, duration_ms, ts, suite, check_version, extra)
       VALUES ($1, $1, 't', $2, $3, $4, $5, $6, $7, 120, now() - make_interval(mins => $8), 'http', $9, $10)`,
      [
        `job-${770000 + n}`,
        org,
        check,
        agentName,
        agent,
        status,
        error,
        minsAgo,
        version,
        JSON.stringify({ data: status === 'passed' ? { status_code: 200 } : { status_code: 503 } }),
      ],
    );
  const load = async (uid: string) =>
    (await ctx.db.query<RunRow>('SELECT * FROM runs WHERE uid = $1', [uid])).rows[0];

  before(async () => {
    ctx = await makeApp();
    await addCheckVia(ctx, { name: 'Shop', slug: 'shop', target: 'https://shop.example.com' });
    const c = (await ctx.db.query('SELECT id, org_id FROM checks')).rows[0];
    check = c.id;
    org = c.org_id;
    const a = (await ctx.db.query('SELECT id, name FROM agents ORDER BY name LIMIT 1')).rows[0];
    home = a.id;
    homeName = a.name;
    paris = (
      await ctx.db.query(
        `INSERT INTO agents (name, site, token_hash, org_id, last_seen) VALUES ('paris', 'paris', 'x-paris-2', $1, now()) RETURNING id`,
        [org],
      )
    ).rows[0].id;
    await run(home, homeName, 'passed', 40, 1);
    await ctx.db.query(
      `INSERT INTO change_events (org_id, ts, kind, title, created_by) VALUES ($1, now() - interval '35 minutes', 'deploy', 'shop v42', 'ci')`,
      [org],
    );
    await run(home, homeName, 'failed', 30, 2, 'unexpected HTTP status 503', 2);
    await run(home, homeName, 'failed', 20, 3, 'unexpected HTTP status 503', 2);
    await run(home, homeName, 'failed', 10, 4, 'unexpected HTTP status 503', 2);
    await run(paris, 'paris', 'passed', 5, 5);
  });
  after(async () => {
    await ctx?.close();
  });

  it('says what went wrong, how far it reaches, since when and what changed since it last passed', async () => {
    const s = (await failureStory(ctx.db, org, await load('job-770004'), 'http'))!;
    assert.equal(
      s.headline,
      'The server answered 503 (Service Unavailable) instead of the answer the check expects.',
    );
    assert.match(s.scope!, /fails from 1 of 2 places \(/);
    assert.match(
      s.streak!,
      /^3 failed runs in a row from this agent, for 20 min; it last passed 30 min before this run\.$/,
    );
    assert.ok(
      s.changed.some((c) => /deploy “shop v42”/.test(c)),
      s.changed.join(' | '),
    );
    assert.ok(
      s.changed.some((c) => /settings were changed \(version 1 → 2\)/.test(c)),
      s.changed.join(' | '),
    );
    assert.equal(s.lastGood?.uid, 'job-770001');
    assert.deepEqual(
      s.evidence.map((e) => e.label),
      ['Compare with the last good run'],
    );
    // the first failure says so
    const first = (await failureStory(ctx.db, org, await load('job-770002'), 'http'))!;
    assert.match(first.streak!, /^The first failure after it last passed 10 min before\.$/);
    // a run that passed has no story
    assert.equal(await failureStory(ctx.db, org, await load('job-770001'), 'http'), null);
  });

  it('turns to every place when every place fails', async () => {
    await run(paris, 'paris', 'failed', 1, 6, 'unexpected HTTP status 503');
    const s = (await failureStory(ctx.db, org, await load('job-770006'), 'http'))!;
    assert.match(s.scope!, /fails from every place that runs it \(2 of 2\)/);
  });

  it('shows one card on the check page in place of the separate notes', async () => {
    const body = (
      await ctx.app.inject({
        method: 'GET',
        url: `/checks/${check}?agent=${encodeURIComponent(homeName)}&run=job-770004`,
        headers: ADMIN,
      })
    ).body;
    assert.equal((body.match(/data-failure/g) ?? []).length, 1);
    assert.match(body, /class="fc-what">The server answered 503 \(Service Unavailable\)/);
    assert.match(body, /<dt>How far<\/dt>/);
    assert.match(body, /<dt>Since the last good run<\/dt>/);
    assert.match(body, /href="\/runs\/job-770004\/compare">Compare with the last good run/);
    assert.doesNotMatch(body, /What this points at\./, 'the card replaces the separate notes');
  });
});
