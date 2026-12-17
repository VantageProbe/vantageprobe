/* eslint-disable @typescript-eslint/no-explicit-any */
import { outboundFetch } from './destinations';
import type { FastifyRequest } from 'fastify';
import { ManageError, saveRule, validateRule } from './manage';
import { SAMPLE } from './templating';
import { deliver } from './notify';
import {
  acknowledge,
  deleteRules,
  muteRule,
  readingOf,
  resolveFiring,
  METRIC_RULES,
  type FetchLike,
} from './alerts';
import { addTicket, removeTicket, ticketsByAlert } from './alerttickets';
import { listMeasureAlerts } from './measurealerts';
import { explainRun } from './why';
import { recentChangesText } from './changes';
import * as P from './pages';
import type { Input } from './views';
import { isUuid } from './checkform';
import type { UiKit } from './uikit';
import { param } from './input';
import type { AlertChannelRow, AlertEventRow, CheckRow } from './dbtypes';
import {
  BLANK_RULE,
  RULE_TEMPLATES,
  type AlertDetail,
  type AlertRuleView,
  type FiringRule,
  type RuleForm,
} from './pages.alerts';

export function registerAlertRoutes(k: UiKit): void {
  const { ui, deps, db, cfg, page, U } = k;
  // ---------- alerts ----------
  const alertsData = async (req: FastifyRequest, flash?: string) => {
    const org = U(req).orgId;
    const [channels, rules, events, firing, checks] = await Promise.all([
      db.query<AlertChannelRow>('SELECT * FROM alert_channels WHERE org_id = $1 ORDER BY name', [
        org,
      ]),
      db.query<AlertRuleView>(
        `SELECT r.*, (r.muted_until IS NOT NULL AND r.muted_until > now()) AS muted, c.slug AS check_slug, c.name AS check_name, ch.name AS channel_name,
                (SELECT coalesce(array_agg(x.name ORDER BY x.name), '{}') FROM alert_rule_channels rc JOIN alert_channels x ON x.id = rc.channel_id WHERE rc.rule_id = r.id) AS extra_channels,
                (SELECT count(*)::int FROM alert_state s WHERE s.rule_id = r.id AND s.state = 'firing') AS firing_now,
                (SELECT max(e.ts) FROM alert_events e WHERE e.rule_id = r.id AND e.state = 'firing') AS last_fired
         FROM alert_rules r LEFT JOIN checks c ON c.id = r.check_id
                LEFT JOIN alert_channels ch ON ch.id = r.channel_id WHERE r.org_id = $1 ORDER BY r.name`,
        [org],
      ),
      db.query<AlertEventRow>(
        'SELECT * FROM alert_events WHERE org_id = $1 ORDER BY ts DESC LIMIT 50',
        [org],
      ),
      db.query<FiringRule>(
        `SELECT r.id AS rule_id, c.id AS check_id, a.id AS agent_id, r.name AS rule, c.slug AS check, c.name AS check_name, r.severity, r.kind, r.threshold::text AS threshold,
                (CASE WHEN a.system THEN (CASE WHEN c.type = 'heartbeat' THEN 'heartbeat' ELSE 'several locations' END) ELSE a.name END) AS agent,
                s.since, s.acked_by, s.acked_at, s.ack_note, s.reading, s.last_notified, s.escalated_at, s.fired_run_uid AS run_uid
         FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id
                JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id WHERE s.state = 'firing' AND c.org_id = $1
         ORDER BY (r.severity = 'critical') DESC, s.since`,
        [org],
      ),
      db.query<Pick<CheckRow, 'id' | 'name'>>(
        'SELECT id, name FROM checks WHERE org_id = $1 ORDER BY name',
        [org],
      ),
    ]);
    const [tickets, measures] = await Promise.all([
      ticketsByAlert(db, org),
      listMeasureAlerts(db, org),
    ]);
    return {
      channels: channels.rows,
      rules: rules.rows,
      events: events.rows,
      firing: firing.rows.map((f) => ({
        ...f,
        tickets: tickets.get(`${f.rule_id}/${f.check_id}/${f.agent_id}`) ?? [],
      })),
      checks: checks.rows,
      measures,
      flash,
    };
  };
  ui.get('/alerts', async (req, reply) => page(reply, P.alertsPage(U(req), await alertsData(req))));

  ui.post('/alerts/channels/:id/test', async (req, reply) => {
    const id = param(req, 'id');
    const ch = isUuid(id)
      ? (
          await db.query('SELECT * FROM alert_channels WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    if (!ch) return reply.redirect('/alerts');
    const msg = `[TEST] This is a test alert from ${U(req).orgName} sent by ${U(req).name}.`;
    const r = await deliver(db, cfg, (deps.fetch ?? outboundFetch) as FetchLike, deps.mail, ch, {
      state: 'test',
      rule: 'Test alert',
      check: '',
      agent: '',
      message: msg,
      fields: { ...SAMPLE.test, team: U(req).orgName, message: msg },
    });
    return page(
      reply,
      P.alertsPage(
        U(req),
        await alertsData(
          req,
          r.delivered ? `Test sent to ${ch.name}.` : `Test to ${ch.name} failed: ${r.error}`,
        ),
      ),
    );
  });
  ui.post('/alerts/channels/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM alert_channels WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ]);
    return reply.redirect('/alerts');
  });
  ui.post('/alerts/rules', async (req, reply) => {
    try {
      await saveRule(
        db,
        U(req).orgId,
        await validateRule(db, U(req).orgId, ruleInput(req.body as Input)),
      );
    } catch (e) {
      if (e instanceof ManageError)
        return page(reply.code(400), await formPage(req, formOf(req.body as Input), e.message));
      throw e;
    }
    return reply.redirect('/alerts');
  });
  ui.post('/alerts/ack', async (req, reply) => {
    const b = req.body as Input;
    if ([b.rule_id, b.check_id, b.agent_id].every((x) => isUuid(String(x))))
      await acknowledge(
        db,
        U(req).orgId,
        String(b.rule_id),
        String(b.check_id),
        String(b.agent_id),
        U(req).name,
        String(b.note ?? ''),
      );
    return reply.redirect(
      b.back === 'detail' ? `/alerts/state/${b.rule_id}/${b.check_id}/${b.agent_id}` : '/alerts',
    );
  });
  ui.post('/alerts/tickets', async (req, reply) => {
    const b = req.body as Input;
    const u = U(req);
    const to = `/alerts/state/${b.rule_id}/${b.check_id}/${b.agent_id}`;
    if (![b.rule_id, b.check_id, b.agent_id].every((x) => isUuid(String(x))))
      return reply.redirect('/alerts');
    const r = await addTicket(
      db,
      u.orgId,
      String(b.rule_id),
      String(b.check_id),
      String(b.agent_id),
      b.ticket,
      u.name,
    );
    if (r === null) return reply.redirect('/alerts');
    return reply.redirect(typeof r === 'string' ? `${to}?err=${encodeURIComponent(r)}` : to);
  });
  ui.post('/alerts/tickets/:id/delete', async (req, reply) => {
    const u = U(req);
    const b = req.body as Input;
    const id = param(req, 'id');
    if (isUuid(id)) await removeTicket(db, u.orgId, id);
    return reply.redirect(
      String(b.back ?? '').startsWith('/alerts/state/') ||
        String(b.back ?? '').startsWith('/checks/')
        ? String(b.back)
        : '/alerts',
    );
  });
  ui.post('/alerts/rules/:id/mute', async (req, reply) => {
    const id = param(req, 'id');
    const m = Number((req.body as Input).minutes);
    if (isUuid(id) && Number.isInteger(m) && m >= 0 && m <= 60 * 24 * 14)
      await muteRule(db, U(req).orgId, id, m);
    const back = String((req.body as Input).back ?? '');
    return reply.redirect(
      /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/.test(back)
        ? `/alerts/state/${back}`
        : '/alerts',
    );
  });
  ui.post('/alerts/rules/:id/toggle', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id)) {
      const r = await db.query(
        'UPDATE alert_rules SET enabled = NOT enabled WHERE id = $1 AND org_id = $2 RETURNING enabled',
        [id, U(req).orgId],
      );
      if (r.rows[0] && !r.rows[0].enabled) await resolveFiring(db, U(req).orgId, [id]);
    }
    return reply.redirect('/alerts');
  });
  ui.post('/alerts/rules/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id)) await deleteRules(db, U(req).orgId, [id]);
    return reply.redirect('/alerts');
  });

  // ---------- the rule editor
  const formOf = (b: Input): RuleForm => {
    const list = (v: unknown) =>
      (Array.isArray(v) ? v : v === undefined || v === '' ? [] : [v]).map(String);
    const scope = ['check', 'tag', 'type'].includes(String(b.scope))
      ? (String(b.scope) as RuleForm['scope'])
      : b.check_id
        ? 'check'
        : 'all';
    return {
      ...BLANK_RULE,
      name: String(b.name ?? ''),
      description: String(b.description ?? ''),
      scope,
      check_id: String(b.check_id ?? ''),
      tag: String(b.tag ?? ''),
      check_type: String(b.check_type ?? ''),
      kind: String(b.kind ?? 'consecutive_failures'),
      threshold: String(b.threshold ?? '0'),
      consecutive: String(b.consecutive ?? '2'),
      error_contains: String(b.error_contains ?? ''),
      min_agents: String(b.min_agents ?? ''),
      channel_ids: b.channels !== undefined ? list(b.channels) : list(b.channel_id),
      severity: String(b.severity ?? 'critical'),
      renotify_minutes: String(b.renotify_minutes ?? ''),
      escalate_channel_id: String(b.escalate_channel_id ?? ''),
      escalate_after_minutes: String(b.escalate_after_minutes ?? ''),
      message_template: String(b.message_template ?? ''),
      enabled: b.enabled === undefined ? true : b.enabled === 'on' || b.enabled === true,
    };
  };
  /** The editor's fields as the rule validator reads them (scope picks which of check, tag and kind counts; the first channel is the main one). */
  const ruleInput = (b: Input): Input => {
    const o: Input = { ...b };
    if (b.scope !== undefined) {
      if (b.scope !== 'check') o.check_id = '';
      if (b.scope !== 'tag') o.tag = '';
      if (b.scope !== 'type') o.check_type = '';
      o.enabled = b.enabled === 'on' ? 'true' : 'false';
    }
    if (b.channels !== undefined) {
      const ids = (Array.isArray(b.channels) ? b.channels : [b.channels])
        .map(String)
        .filter(Boolean);
      o.channel_id = ids[0] ?? '';
      o.extra_channels = ids.slice(1);
    }
    return o;
  };
  const formPage = async (req: FastifyRequest, form: RuleForm, error?: string) => {
    const org = U(req).orgId;
    const [channels, checks, tags, types] = await Promise.all([
      db.query(
        'SELECT id, name, kind FROM alert_channels WHERE org_id = $1 AND enabled ORDER BY name',
        [org],
      ),
      db.query<Pick<CheckRow, 'id' | 'name'>>(
        'SELECT id, name FROM checks WHERE org_id = $1 ORDER BY name',
        [org],
      ),
      db.query('SELECT DISTINCT unnest(tags) AS t FROM checks WHERE org_id = $1 ORDER BY 1', [org]),
      db.query('SELECT DISTINCT type FROM checks WHERE org_id = $1 ORDER BY 1', [org]),
    ]);
    return P.ruleFormPage(U(req), {
      form,
      channels: channels.rows,
      checks: checks.rows,
      tags: tags.rows.map((r) => r.t),
      types: types.rows.map((r) => r.type),
      error,
    });
  };
  ui.get('/alerts/rules/new', async (req, reply) => {
    const t = RULE_TEMPLATES.find((x) => x.id === String((req.query as Input).template));
    const cid = String((req.query as Input).check ?? '');
    return page(
      reply,
      await formPage(req, {
        ...BLANK_RULE,
        ...(isUuid(cid) ? { check_id: cid } : {}),
        ...(t?.form ?? {}),
      }),
    );
  });
  ui.get('/alerts/rules/:id', async (req, reply) => {
    const id = param(req, 'id');
    const r = isUuid(id)
      ? (
          await db.query('SELECT * FROM alert_rules WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    if (!r) return reply.redirect('/alerts');
    const extra = (
      await db.query('SELECT channel_id FROM alert_rule_channels WHERE rule_id = $1', [id])
    ).rows.map((x) => x.channel_id as string);
    const scope: RuleForm['scope'] = r.check_id
      ? 'check'
      : r.tag
        ? 'tag'
        : r.check_type
          ? 'type'
          : 'all';
    return page(
      reply,
      await formPage(req, {
        id,
        name: r.name,
        description: r.description ?? '',
        scope,
        check_id: r.check_id ?? '',
        tag: r.tag ?? '',
        check_type: r.check_type ?? '',
        kind: r.kind,
        threshold: String(Number(r.threshold)),
        consecutive: String(r.consecutive),
        error_contains: r.error_contains ?? '',
        min_agents: r.min_agents ? String(r.min_agents) : '',
        channel_ids: [r.channel_id, ...extra].filter(Boolean),
        severity: r.severity,
        renotify_minutes: r.renotify_minutes ? String(r.renotify_minutes) : '',
        escalate_channel_id: r.escalate_channel_id ?? '',
        escalate_after_minutes: r.escalate_after_minutes ? String(r.escalate_after_minutes) : '',
        message_template: r.message_template ?? '',
        enabled: r.enabled,
      }),
    );
  });
  ui.post('/alerts/rules/bulk', async (req, reply) => {
    const b = req.body as Input;
    const ids = (Array.isArray(b.ids) ? b.ids : [b.ids]).map(String).filter(isUuid);
    const org = U(req).orgId;
    const action = String(b.action ?? '');
    if (ids.length) {
      if (action === 'enable' || action === 'disable') {
        await db.query(
          'UPDATE alert_rules SET enabled = $3 WHERE org_id = $1 AND id = ANY($2::uuid[])',
          [org, ids, action === 'enable'],
        );
        if (action === 'disable') await resolveFiring(db, org, ids);
      } else if (action === 'delete') await deleteRules(db, org, ids);
      else if (/^mute\d+$/.test(action) || action === 'unmute')
        for (const id of ids)
          await muteRule(db, org, id, action === 'unmute' ? 0 : Number(action.slice(4)));
    }
    return reply.redirect('/alerts');
  });
  ui.post('/alerts/rules/starter', async (req, reply) => {
    const org = U(req).orgId;
    const ch = String((req.body as Input).channel_id ?? '');
    const set = ['outage', 'slow', 'loss'];
    for (const id of set) {
      const t = RULE_TEMPLATES.find((x) => x.id === id)!;
      const f = { ...BLANK_RULE, ...t.form, channel_ids: [ch] } as RuleForm;
      const exists = (
        await db.query('SELECT 1 FROM alert_rules WHERE org_id = $1 AND name = $2', [org, f.name])
      ).rowCount;
      if (exists) continue;
      try {
        await saveRule(
          db,
          org,
          await validateRule(
            db,
            org,
            ruleInput({ ...f, channels: f.channel_ids, enabled: 'on' } as Input),
          ),
        );
      } catch (e) {
        if (e instanceof ManageError)
          return page(reply.code(400), await formPage(req, f, e.message));
        throw e;
      }
    }
    return reply.redirect('/alerts');
  });
  ui.post('/alerts/rules/:id/duplicate', async (req, reply) => {
    const id = param(req, 'id');
    if (!isUuid(id)) return reply.redirect('/alerts');
    const copy = (
      await db.query(
        `INSERT INTO alert_rules (name, check_id, kind, threshold, consecutive, channel_id, org_id, message_template, error_contains, renotify_minutes, severity, escalate_channel_id, escalate_after_minutes, enabled, min_agents, tag, check_type, description)
         SELECT left(name, 110) || ' (copy)', check_id, kind, threshold, consecutive, channel_id, org_id, message_template, error_contains, renotify_minutes, severity, escalate_channel_id, escalate_after_minutes, false, min_agents, tag, check_type, description
         FROM alert_rules WHERE id = $1 AND org_id = $2 RETURNING id`,
        [id, U(req).orgId],
      )
    ).rows[0];
    if (!copy) return reply.redirect('/alerts');
    await db.query(
      'INSERT INTO alert_rule_channels (rule_id, channel_id) SELECT $1, channel_id FROM alert_rule_channels WHERE rule_id = $2',
      [copy.id, id],
    );
    return reply.redirect(`/alerts/rules/${copy.id}`);
  });
  ui.post('/alerts/rules/:id', async (req, reply) => {
    const id = param(req, 'id');
    if (!isUuid(id)) return reply.redirect('/alerts');
    try {
      await saveRule(
        db,
        U(req).orgId,
        await validateRule(db, U(req).orgId, ruleInput(req.body as Input)),
        id,
      );
    } catch (e) {
      if (e instanceof ManageError)
        return page(
          reply.code(e.status === 404 ? 404 : 400),
          await formPage(req, { ...formOf(req.body as Input), id }, e.message),
        );
      throw e;
    }
    return reply.redirect('/alerts');
  });

  // ---------- one alert
  ui.get('/alerts/state/:rule/:check/:agent', async (req, reply) => {
    const [ruleId, checkId, agentId] = [
      param(req, 'rule'),
      param(req, 'check'),
      param(req, 'agent'),
    ];
    if (![ruleId, checkId, agentId].every(isUuid)) return reply.redirect('/alerts');
    const org = U(req).orgId;
    const row = (
      await db.query(
        `SELECT s.*, (s.state = 'firing') AS firing, r.name AS rule_name,
                c.name AS check_name, c.slug AS check_slug, c.type AS check_type, a.name AS agent_name, a.site AS agent_site, ec.name AS escalate_channel
         FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id JOIN agents a ON a.id = s.agent_id
              LEFT JOIN alert_channels ec ON ec.id = r.escalate_channel_id
         WHERE s.rule_id = $1 AND s.check_id = $2 AND s.agent_id = $3 AND r.org_id = $4 AND c.org_id = $4`,
        [ruleId, checkId, agentId, org],
      )
    ).rows[0];
    if (!row) return reply.redirect('/alerts');
    const rule = (
      await db.query<AlertRuleView>(
        `SELECT r.*, (r.muted_until IS NOT NULL AND r.muted_until > now()) AS muted, c.slug AS check_slug, c.name AS check_name, ch.name AS channel_name,
                (SELECT coalesce(array_agg(x.name ORDER BY x.name), '{}') FROM alert_rule_channels rc JOIN alert_channels x ON x.id = rc.channel_id WHERE rc.rule_id = r.id) AS extra_channels,
                0 AS firing_now, NULL::timestamptz AS last_fired
         FROM alert_rules r LEFT JOIN checks c ON c.id = r.check_id LEFT JOIN alert_channels ch ON ch.id = r.channel_id WHERE r.id = $1`,
        [ruleId],
      )
    ).rows[0];
    const m = (
      METRIC_RULES as Record<
        string,
        { read: (d: Record<string, unknown>) => number | null; unit: string }
      >
    )[rule.kind];
    const runs = (
      await db.query(
        `SELECT uid, ts, status, duration_ms, dest_loss_pct, error, extra->'data' AS data FROM runs
         WHERE check_id = $1 AND agent_uuid = $2 AND NOT manual ORDER BY ts DESC, uid DESC LIMIT 12`,
        [checkId, agentId],
      )
    ).rows;
    const events = (
      await db.query<AlertEventRow>(
        `SELECT * FROM alert_events WHERE org_id = $1 AND rule_id = $2 AND check_id = $3 AND ($4::uuid IS NULL OR agent_id = $4) ORDER BY ts DESC LIMIT 40`,
        [org, ruleId, checkId, agentId],
      )
    ).rows;
    const [why, changes] = await Promise.all([
      row.firing && row.fired_run_uid
        ? explainRun(db, checkId, agentId, row.fired_run_uid).catch(() => '')
        : '',
      row.firing ? recentChangesText(db, org, checkId).catch(() => '') : '',
    ]);
    const d: AlertDetail = {
      firing: row.firing,
      rule,
      check: { id: checkId, name: row.check_name, slug: row.check_slug, type: row.check_type },
      agent: { id: agentId, name: row.agent_name, site: row.agent_site },
      state: row,
      escalateChannel: row.escalate_channel,
      why,
      changes,
      runs: runs.map((x) => ({
        uid: x.uid,
        ts: x.ts,
        status: x.status,
        duration_ms: x.duration_ms,
        error: x.error,
        reading:
          readingOf(
            rule as never,
            {
              status: x.status,
              duration_ms: x.duration_ms,
              dest_loss_pct: x.dest_loss_pct,
              error: x.error,
              data: x.data,
            } as never,
          ) || (m && x.data ? String(m.read(x.data) ?? '') : ''),
      })),
      events,
      tickets:
        (await ticketsByAlert(db, org, { ruleId, checkId })).get(
          `${ruleId}/${checkId}/${agentId}`,
        ) ?? [],
      flash: String((req.query as Input).err ?? '') || undefined,
    };
    return page(reply, P.alertDetailPage(U(req), d));
  });
}
