import { createSlo, deleteSlo, listSlos, sloStatus, SloError } from './slo';
import type { Input } from './views';
import type { ApiKit } from './apicommon';
import { isUuid } from './apicommon';
import { param } from './input';

export function registerApiSlos(kit: ApiKit): void {
  const { api, db, org, notFound } = kit;
  // ---- SLOs ----
  api.get('/slos', async (req) => {
    const out = [];
    for (const s of await listSlos(db, org(req))) {
      const st = await sloStatus(db, s);
      out.push({
        id: s.id,
        name: s.name,
        scope: s.scope,
        objective: s.objective,
        window_days: s.window_days,
        enabled: s.enabled,
        channel: s.channel_name,
        sli: st.sli,
        state: st.state,
        burn_level: st.level,
        budget_left_pct: st.budget_left_pct,
        runs: st.total,
        failed_runs: st.bad,
        burn: st.burn,
      });
    }
    return { slos: out };
  });
  api.post('/slos', async (req, reply) => {
    try {
      const b = (req.body ?? {}) as Input;
      let channel_id = b.channel_id;
      if (b.check) {
        const c = (
          await db.query('SELECT id FROM checks WHERE org_id = $1 AND slug = $2', [
            org(req),
            String(b.check),
          ])
        ).rows[0];
        if (!c) return reply.code(400).send({ error: `Unknown check "${b.check}".` });
        b.check_id = c.id;
      }
      if (b.channel) {
        const c = (
          await db.query('SELECT id FROM alert_channels WHERE org_id = $1 AND name = $2', [
            org(req),
            String(b.channel),
          ])
        ).rows[0];
        if (!c) return reply.code(400).send({ error: `Unknown channel "${b.channel}".` });
        channel_id = c.id;
      }
      return reply.code(201).send({
        id: await createSlo(
          db,
          org(req),
          { ...b, channel_id, group_name: b.group, tag: b.tag },
          `token:${req.apiToken!.name}`,
        ),
      });
    } catch (e) {
      if (e instanceof SloError) return reply.code(400).send({ error: e.message });
      throw e;
    }
  });
  api.delete('/slos/:id', async (req, reply) => {
    const id = param(req, 'id');
    return isUuid(id) && (await deleteSlo(db, org(req), id))
      ? reply.code(204).send()
      : notFound(reply);
  });
}
