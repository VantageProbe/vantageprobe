import { recordChange, sendSoon, type Sender } from './alertoutbox';
import { mapLimit } from './coalesce';
import { asTeam, inTransaction } from './db';
import { spanText } from './spantext';

/**
 * Alerts on the tests that devices run: one alert for a test, when a large enough share of the devices fails it. It ends when the share is
 * under half of what set it off, so a share that hovers around the limit does not start one alert after another.
 */

const PLACE: Record<string, string> = {
  wifi: 'Wi-Fi',
  local: 'the local network',
  vpn: 'the VPN',
  dns: 'DNS',
  device: 'the devices themselves',
};

interface Test {
  id: string;
  org_id: string;
  name: string;
  enabled: boolean;
  alert_pct: number;
  channel_id: string | null;
  firing: boolean;
  devices: number;
  failing: number;
  /** What most of the failures point at, as each device judged it. */
  domain: string | null;
}

/** Looks at the tests of every team. Returns how many alerts started or ended. */
export async function fleetTick(s: Sender): Promise<number> {
  // a device counts with its latest result, and only while that is recent
  const { rows } = await s.db.query<Test>(
    `SELECT t.id, t.org_id, t.name, t.enabled, t.alert_pct, t.channel_id, COALESCE(s.state = 'firing', false) AS firing, n.*
       FROM endpoint_tests t LEFT JOIN endpoint_alert_state s ON s.test_id = t.id
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS devices, count(*) FILTER (WHERE l.status <> 'passed')::int AS failing,
               mode() WITHIN GROUP (ORDER BY l.domain) FILTER (WHERE l.status <> 'passed') AS domain
          FROM (SELECT DISTINCT ON (r.endpoint_id) r.status, r.domain FROM endpoint_results r
                 WHERE r.test_id = t.id AND r.ts > now() - make_interval(secs => GREATEST(900, 2 * t.interval_seconds))
                 ORDER BY r.endpoint_id, r.ts DESC) l) n
      WHERE t.enabled OR s.state = 'firing'`,
  );
  const changed = rows.filter((t) => {
    const pct = (100 * t.failing) / Math.max(1, t.devices);
    if (!t.firing) return t.devices >= 2 && pct >= t.alert_pct;
    return !t.enabled || (t.devices > 0 && pct < t.alert_pct / 2);
  });
  await mapLimit(changed, 4, (t) =>
    asTeam(t.org_id, () => turn(s, t)).catch((e) =>
      console.error(
        `the alert of the endpoint test ${t.name} could not be changed:`,
        (e as Error).message,
      ),
    ),
  );
  return changed.length;
}

/** Starts the alert of a test, or ends it. */
async function turn(s: Sender, t: Test): Promise<void> {
  const lanes = await inTransaction(s.db, async (client) => {
    const { rows } = await client.query<{ since: Date }>(
      t.firing
        ? `WITH was AS (SELECT test_id, since FROM endpoint_alert_state WHERE test_id = $1 AND state = 'firing' FOR UPDATE)
           UPDATE endpoint_alert_state s SET state = 'ok', since = now() FROM was WHERE s.test_id = was.test_id RETURNING was.since`
        : `INSERT INTO endpoint_alert_state (test_id, state) VALUES ($1, 'firing')
           ON CONFLICT (test_id) DO UPDATE SET state = 'firing', since = now() WHERE endpoint_alert_state.state = 'ok' RETURNING since`,
      [t.id],
    );
    if (!rows[0]) return []; // another server was faster
    const { since } = rows[0];
    const lasted = t.firing ? spanText(Date.now() - since.getTime()) : '';
    const share = `${t.failing} of ${t.devices} devices${t.failing ? ` (${Math.round((100 * t.failing) / t.devices)}%)` : ''}`;
    const points = t.domain
      ? `Most failures point at ${PLACE[t.domain] ?? t.domain}.`
      : 'The devices and their networks look healthy, so this points at the service or the internet path to it.';
    const now = t.enabled ? `now ${share} fail it` : 'the test was turned off';
    return recordChange(client, {
      org: t.org_id,
      alert: `endpoint:${t.id}`,
      since,
      channel: t.channel_id,
      event: {
        state: t.firing ? 'ok' : 'firing',
        rule: `Endpoint: ${t.name}`,
        check: t.name,
        agent: 'endpoints',
        message: t.firing
          ? `[RESOLVED] Endpoint test ${t.name}: ${now}. It lasted ${lasted}.`
          : `[FIRING] Endpoint test ${t.name}: ${share} are failing it. ${points}`,
        dedup: `endpoint:${t.id}`,
        severity: 'warning',
        fields: {
          condition: `failed on ${t.alert_pct}% of the devices or more`,
          threshold: String(t.alert_pct),
          why: t.firing ? '' : points,
          since: since.toISOString(),
          lasted,
        },
      },
    });
  });
  sendSoon(s, lanes);
}
