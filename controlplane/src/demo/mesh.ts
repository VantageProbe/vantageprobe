import { parsePaths } from '../a2a';
import type { Db } from '../db';

/**
 * An agent-to-agent check over the four demo sites: every agent listening, round trips that follow
 * geography, one path that loses packets on the way back only, and one that
 * a firewall blocks in one direction, so the Mesh page has something to explain.
 */
export async function seedMesh(db: Db): Promise<void> {
  const ag = (
    await db.query(
      `SELECT id, name, site FROM agents WHERE name IN ('chicago-hq','dallas-dc','raleigh-dc','singapore-hub')`,
    )
  ).rows as { id: string; name: string; site: string }[];
  if (ag.length < 2) return;
  const seen: Record<string, [string, string | null]> = {
    'chicago-hq': ['203.0.113.21', '10.10.0.5'],
    'dallas-dc': ['203.0.113.34', null],
    'raleigh-dc': ['198.51.100.57', '10.30.0.5'],
    'singapore-hub': ['198.51.100.140', null],
  };
  for (const a of ag)
    await db.query(
      'UPDATE agents SET echo_port = 7070, seen_ip = $2, echo_address = $3 WHERE id = $1',
      [a.id, seen[a.name][0], seen[a.name][1]],
    );
  const check = (
    await db.query(`INSERT INTO checks (slug, name, type, target, config, interval_seconds, timeout_seconds, enabled, all_agents, group_name)
    VALUES ('agent-mesh','Agent mesh (demo)','a2a','agents','{"peers_mode":"all","max_loss_pct":5}',60,60,true,true,'Network') RETURNING id`)
  ).rows[0].id;
  const base: Record<string, number> = {
    'chicago-hq|dallas-dc': 24,
    'chicago-hq|raleigh-dc': 26,
    'chicago-hq|singapore-hub': 218,
    'dallas-dc|raleigh-dc': 33,
    'dallas-dc|singapore-hub': 196,
    'raleigh-dc|singapore-hub': 235,
  };
  const rtt = (x: string, y: string) => base[`${x}|${y}`] ?? base[`${y}|${x}`] ?? 50;
  let n = 0;
  for (const from of ag) {
    const peers = ag
      .filter((b) => b.id !== from.id)
      .map((to) => {
        const r = rtt(from.name, to.name),
          host = seen[to.name][1] ?? seen[to.name][0];
        const common = {
          id: to.id,
          name: to.name,
          host,
          port: 7070,
          sent: 50,
          directional: true,
          rtt_min_ms: Math.round(r * 0.96 * 10) / 10,
          rtt_max_ms: Math.round(r * 1.12 * 10) / 10,
          jitter_ms: Math.round((0.4 + r / 160) * 10) / 10,
          mos: r > 200 ? 4.1 : 4.4,
        };
        if (from.name === 'raleigh-dc' && to.name === 'singapore-hub')
          return {
            ...common,
            status: 'unreachable',
            class: 'filtered',
            error:
              'no answer on UDP or TCP port 7070: a firewall is dropping it, or the address is not reachable from here',
            received: 0,
            loss_pct: 100,
            loss_fwd_pct: 0,
            loss_ret_pct: 0,
            rtt_avg_ms: 0,
            directional: false,
          };
        if (from.name === 'dallas-dc' && to.name === 'singapore-hub')
          return {
            ...common,
            status: 'bad',
            class: '',
            error: 'packet loss 8.0% (limit 5%), mostly on the way back (1% there, 7% back)',
            received: 46,
            loss_pct: 8,
            loss_fwd_pct: 1,
            loss_ret_pct: 7,
            rtt_avg_ms: r,
          };
        return {
          ...common,
          status: 'ok',
          class: '',
          error: '',
          received: 50,
          loss_pct: 0,
          loss_fwd_pct: 0,
          loss_ret_pct: 0,
          rtt_avg_ms: Math.round(r * (1 + (from.name < to.name ? 0.01 : -0.01)) * 10) / 10,
        };
      });
    const failing = peers.filter((p) => p.status !== 'ok');
    const worst = Math.max(0, ...peers.map((p) => p.loss_pct));
    const uid = `job-${900000 + n++}`;
    await db.query(
      `INSERT INTO runs (uid, run_id, retry, ts, check_id, agent_uuid, agent_id, agent_site, test_id, test_name, suite, target, project, status, raw_status, error, duration_ms, dest_loss_pct, extra)
      VALUES ($1,$1,0, now() - make_interval(secs => $2), $3,$4,$5,$6,'agent-mesh','Agent mesh (demo)','a2a','agents','a2a',$7,$7,$8,1800,$9,$10::jsonb)`,
      [
        uid,
        20 + n * 7,
        check,
        from.id,
        from.name,
        from.site,
        failing.length ? 'failed' : 'passed',
        failing.length
          ? `${failing.length} of ${peers.length} paths failing: ${failing.map((p) => `${p.name} (${p.class || 'loss'})`).join(', ')}`
          : null,
        worst,
        JSON.stringify({ data: { peers: parsePaths(peers), dest_loss_pct: worst } }),
      ],
    );
  }
}
