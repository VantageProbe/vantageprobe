// A second team, to show the team switcher.
import { createHash } from 'node:crypto';
import type { Db } from '../db';
import { jitter } from './random';

export async function seedSecondTeam(db: Db, now: number): Promise<void> {
  // A second team, to show the team switcher: its own agent, checks, runs and one person.
  const org2 = (
    await db.query(
      `INSERT INTO orgs (slug, name) VALUES ('partner-portal','Partner Portal') RETURNING id`,
    )
  ).rows[0].id;
  const ag2 = (
    await db.query(
      `INSERT INTO agents (name, site, token_hash, org_id, last_seen, hostname, browser, version) VALUES ('portal-agent','Chicago HQ',$1,$2,now(),'demo-portal',true,'demo') RETURNING id`,
      [createHash('sha256').update('demo-portal-token').digest('hex'), org2],
    )
  ).rows[0].id;
  let jid = 800000;
  for (const [slug, name, type, target, every, base] of [
    ['portal-home', 'Partner portal home (demo)', 'http', 'https://partners.example.com/', 5, 380],
    [
      'portal-orders',
      'Order status API (demo)',
      'http',
      'https://api.partners.example.com/orders/health',
      5,
      210,
    ],
  ] as const) {
    const cid = (
      await db.query(
        `INSERT INTO checks (name, slug, type, target, config, interval_seconds, timeout_seconds, enabled, all_agents, org_id, group_name) VALUES ($1,$2,$3,$4,$5,$6,30,true,true,$7,'Partner portal') RETURNING id`,
        [name, slug, type, target, JSON.stringify({ expect_status: 200 }), every * 60, org2],
      )
    ).rows[0].id;
    for (let m = 24 * 60; m > 0; m -= every) {
      const bad = slug === 'portal-orders' && m > 300 && m < 340;
      const id = ++jid;
      await db.query(
        `INSERT INTO runs (uid, run_id, ts, check_id, agent_uuid, job_id, agent_id, agent_site, test_id, test_name, status, duration_ms, error)
        VALUES ($1,$1,$2,$3,$4,$5,'portal-agent','Chicago HQ',$6,$7,$8,$9,$10)`,
        [
          `job-${id}`,
          new Date(now - m * 60000),
          cid,
          ag2,
          id,
          slug,
          name,
          bad ? 'failed' : 'passed',
          bad ? null : jitter(base, 0.25),
          bad ? 'HTTP 503 from upstream' : null,
        ],
      );
    }
  }
}
