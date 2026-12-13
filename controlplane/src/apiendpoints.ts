import { createEnrollToken, fleet } from './endpoints';
import type { Input } from './views';
import type { ApiKit } from './apicommon';
import { isUuid } from './apicommon';
import { param } from './input';

export function registerApiEndpoints(kit: ApiKit): void {
  const { api, db, org, notFound } = kit;
  // ---- endpoints ----
  api.get('/endpoints', async (req) => ({
    endpoints: (await fleet(db, org(req))).map((e) => ({
      id: e.id,
      hostname: e.hostname,
      user: e.username,
      os: e.os,
      status: e.status,
      problem: e.domain,
      diagnosis: e.diagnosis,
      network: e.net_type,
      ssid: e.ssid,
      isp: e.isp,
      wifi_rssi_dbm: e.rssi,
      gateway_ms: e.gateway_ms,
      dns_ms: e.dns_ms,
      vpn: e.vpn,
      last_seen: e.last_seen,
    })),
  }));
  api.post('/endpoints/enroll-tokens', async (req, reply) =>
    reply.code(201).send({
      token: await createEnrollToken(
        db,
        org(req),
        String((req.body as Input)?.name ?? 'api'),
        `token:${req.apiToken!.name}`,
      ),
    }),
  );
  api.get('/endpoint-tests', async (req) => {
    const { rows } = await db.query(
      `SELECT t.id, t.name, t.type, t.target, t.interval_seconds, t.enabled, t.alert_pct,
          (SELECT count(DISTINCT endpoint_id)::int FROM endpoint_results r WHERE r.test_id = t.id AND r.ts > now() - interval '24 hours') AS devices,
          (SELECT round(100.0 * count(*) FILTER (WHERE status = 'passed') / NULLIF(count(*), 0), 1)::float8 FROM endpoint_results r WHERE r.test_id = t.id AND r.ts > now() - interval '24 hours') AS success_24h
        FROM endpoint_tests t WHERE t.org_id = $1 ORDER BY t.name`,
      [org(req)],
    );
    return { tests: rows };
  });
  api.post('/endpoint-tests', async (req, reply) => {
    const b = (req.body ?? {}) as Input;
    if (!b.name || !['http', 'tcp', 'dns', 'ping', 'ssl'].includes(String(b.type)) || !b.target)
      return reply
        .code(400)
        .send({ error: 'send name, type (http, tcp, dns, ping, ssl) and target' });
    try {
      const id = (
        await db.query(
          `INSERT INTO endpoint_tests (org_id, name, type, target, interval_seconds, alert_pct) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [
            org(req),
            String(b.name).slice(0, 60),
            b.type,
            String(b.target),
            Number(b.interval_seconds) || 300,
            Number(b.alert_pct) || 30,
          ],
        )
      ).rows[0].id;
      return reply.code(201).send({ id });
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return reply.code(409).send({ error: 'a test with that name exists' });
      if ((e as { code?: string }).code === '23514')
        return reply
          .code(400)
          .send({ error: 'interval_seconds is 30 to 86400 and alert_pct 1 to 100' });
      throw e;
    }
  });
  api.delete('/endpoint-tests/:id', async (req, reply) => {
    const id = param(req, 'id');
    return isUuid(id) &&
      ((await db.query('DELETE FROM endpoint_tests WHERE id = $1 AND org_id = $2', [id, org(req)]))
        .rowCount ?? 0) > 0
      ? reply.code(204).send()
      : notFound(reply);
  });
}
