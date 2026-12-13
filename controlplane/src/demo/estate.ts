// The agents and checks of the demo team.
import { createHash } from 'node:crypto';
import type { Db } from '../db';
import { VERSION } from '../metrics';
import { CHECKS, SITES } from './world';

/** Creates the demo agents and checks and returns their ids by name and slug. */
export async function seedEstate(
  db: Db,
): Promise<{ agentIds: Map<string, string>; checkIds: Map<string, string> }> {
  const agentIds = new Map<string, string>();
  const checkIds = new Map<string, string>();
  for (const s of SITES) {
    const g = s.geo as {
      lat: number;
      lon: number;
      label: string;
      source: string;
      provider?: string;
      region?: string;
    };
    const id = (
      await db.query(
        `INSERT INTO agents (name, site, token_hash, version, hostname, browser, last_seen, lat, lon, location_label, location_source, provider, region)
      VALUES ($1,$2,$3,$11,$4,true, CASE WHEN $1 = 'raleigh-dc' THEN now() - interval '17 minutes' ELSE now() - interval '9 seconds' END, $5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          s.name,
          s.site,
          createHash('sha256')
            .update('demo-' + s.name)
            .digest('hex'),
          `demo-${s.name}-01`,
          g.lat,
          g.lon,
          g.label,
          g.source,
          g.provider ?? null,
          g.region ?? null,
          VERSION,
        ],
      )
    ).rows[0].id;
    agentIds.set(s.name, id);
  }
  for (const c of CHECKS) {
    const id = (
      await db.query(
        `INSERT INTO checks (slug, name, type, target, config, interval_seconds, timeout_seconds, enabled, all_agents, group_name)
      VALUES ($1,$2,$3,$4,$5,$6,$7,true,true,$8) RETURNING id`,
        [
          c.slug,
          c.name,
          c.type,
          c.target,
          JSON.stringify(c.config),
          c.every * 60,
          c.type === 'browser' ? 120 : 30,
          c.group ?? null,
        ],
      )
    ).rows[0].id;
    checkIds.set(c.slug, id);
  }
  return { agentIds, checkIds };
}
