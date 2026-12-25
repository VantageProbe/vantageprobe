// What the alerting pages show: rules, a channel, a history of firing and resolving, one alert still firing, and maintenance windows.
import type { Db } from '../db';

export async function seedAlerts(
  db: Db,
  agentIds: Map<string, string>,
  checkIds: Map<string, string>,
  now: number,
): Promise<void> {
  const H = 3600_000;
  // Alerts: one rule per kind, a Slack channel, history of fire/resolve, and one alert still
  // firing.
  const ch = (
    await db.query(
      `INSERT INTO alert_channels (name, kind, url) VALUES ('noc-slack','slack','https://hooks.slack.example.com/services/T000/B000/demo') RETURNING id`,
    )
  ).rows[0].id;
  const rule = async (name: string, slug: string | null, kind: string, thr: number, n: number) =>
    (
      await db.query(
        'INSERT INTO alert_rules (name, check_id, kind, threshold, consecutive, channel_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [name, slug ? checkIds.get(slug) : null, kind, thr, n, ch],
      )
    ).rows[0].id;
  const rDown = await rule('Check failing', null, 'consecutive_failures', 0, 2);
  const rSlow = await rule('Checkout slow', 'shop-checkout', 'duration_over_ms', 24000, 3);
  const rLoss = await rule('Packet loss to destination', 'path-shop', 'dest_loss_over_pct', 15, 2);
  const ev = (
    hoursAgo: number,
    rn: string,
    slug: string,
    agent: string,
    state: string,
    msg: string,
  ) =>
    db.query(
      'INSERT INTO alert_events (ts, rule_name, check_slug, agent_name, state, message, delivered) VALUES ($1,$2,$3,$4,$5,$6,true)',
      [new Date(now - hoursAgo * H), rn, slug, agent, state, msg],
    );
  await ev(
    26,
    'Packet loss to destination',
    'path-shop',
    'dallas-dc',
    'firing',
    '[FIRING] Packet loss to destination: Path to shop.example.com (demo) from dallas-dc: destination loss over 15% for 2 runs in a row (now 22% loss). The other 2 locations are passing.',
  );
  await ev(
    24.5,
    'Packet loss to destination',
    'path-shop',
    'dallas-dc',
    'ok',
    '[RESOLVED] Packet loss to destination: Path to shop.example.com (demo) from dallas-dc. It lasted 90 min. Now 0% loss.',
  );
  await ev(
    40.2,
    'Check failing',
    'pricing-api',
    'chicago-hq',
    'firing',
    '[FIRING] Check failing: Pricing API (demo) from chicago-hq: failed 2 times in a row. The server answered 503 (Service Unavailable) instead of the answer the check expects. The service is overloaded, down for maintenance, or has no healthy servers behind its load balancer. The other 2 locations are passing.',
  );
  await ev(
    39.9,
    'Check failing',
    'pricing-api',
    'chicago-hq',
    'ok',
    '[RESOLVED] Check failing: Pricing API (demo) from chicago-hq. It lasted 18 min.',
  );
  await ev(
    4.6,
    'Checkout slow',
    'shop-checkout',
    'singapore-hub',
    'firing',
    '[FIRING] Checkout slow: Shop checkout (demo) from singapore-hub: took over 24000 ms for 3 runs in a row (now 26180 ms).',
  );
  await db.query(
    `INSERT INTO alert_state (rule_id, check_id, agent_id, state, since) VALUES ($1,$2,$3,'firing',$4)`,
    [rSlow, checkIds.get('shop-checkout'), agentIds.get('singapore-hub'), new Date(now - 4.6 * H)],
  );
  void rDown;
  void rLoss;

  // Maintenance: one finished, one weekly, one coming up.
  const mw = (
    name: string,
    slug: string | null,
    agent: string | null,
    startH: number,
    lenMin: number,
    weekly = false,
  ) =>
    db.query(
      'INSERT INTO maintenance_windows (name, check_id, agent_id, starts_at, ends_at, weekly, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [
        name,
        slug ? checkIds.get(slug) : null,
        agent ? agentIds.get(agent) : null,
        new Date(now + startH * H),
        new Date(now + startH * H + lenMin * 60000),
        weekly,
        'demo',
      ],
    );
  await mw('Dallas DC core switch upgrade', null, 'dallas-dc', -30, 180);
  await mw('Weekly patching, ERP gateway', 'erp-gateway', null, -(24 * 6 + 3), 90, true);
  await mw('Firewall firmware, Chicago HQ', null, 'chicago-hq', 30, 120);
}
