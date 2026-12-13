/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyRequest } from 'fastify';
import * as P from './pages';
import { ACTIVE_NOW } from './maintenance';
import type { Input } from './views';
import { isUuid } from './checkform';
import type { UiKit } from './uikit';
import { param } from './input';
import type { AgentRow, CheckRow } from './dbtypes';
import type { MaintenanceWindow } from './pages.ops';

export function registerMaintenanceRoutes(k: UiKit): void {
  const { ui, db, page, U } = k;
  // ---------- maintenance ----------
  const maintData = async (req: FastifyRequest, flash?: string) => {
    const org = U(req).orgId;
    const [wins, checks, agents] = await Promise.all([
      db.query<MaintenanceWindow>(
        `SELECT w.*, c.name AS check_name, a.name AS agent_name, (${ACTIVE_NOW}) AS active FROM maintenance_windows w
                LEFT JOIN checks c ON c.id = w.check_id LEFT JOIN agents a ON a.id = w.agent_id
                WHERE w.org_id = $1 AND (w.weekly OR w.ends_at > now() - interval '14 days') ORDER BY w.starts_at DESC LIMIT 100`,
        [org],
      ),
      db.query<Pick<CheckRow, 'id' | 'name'>>(
        'SELECT id, name FROM checks WHERE org_id = $1 ORDER BY name',
        [org],
      ),
      db.query<Pick<AgentRow, 'id' | 'name'>>(
        'SELECT id, name FROM agents WHERE org_id = $1 AND NOT system ORDER BY name',
        [org],
      ),
    ]);
    return { windows: wins.rows, checks: checks.rows, agents: agents.rows, flash };
  };
  ui.get('/maintenance', async (req, reply) =>
    page(reply, P.maintenancePage(U(req), await maintData(req))),
  );
  ui.post('/maintenance', async (req, reply) => {
    const b = req.body as Input;
    const name = String(b.name ?? '').trim();
    const dur = Number(b.duration_minutes);
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(b.start ?? ''));
    const off = Number(b.tz_offset ?? 0); // minutes, from the browser's Date.getTimezoneOffset()
    if (
      !name ||
      !Number.isFinite(dur) ||
      dur < 5 ||
      dur > 60 * 24 * 14 ||
      (!m && b.start_now !== 'on') ||
      !Number.isFinite(off)
    ) {
      return page(
        reply.code(400),
        P.maintenancePage(
          U(req),
          await maintData(
            req,
            'Give the window a name, a start time (or "start now") and a length between 5 minutes and 14 days.',
          ),
        ),
      );
    }
    const start =
      b.start_now === 'on'
        ? new Date()
        : new Date(Date.UTC(+m![1], +m![2] - 1, +m![3], +m![4], +m![5]) + off * 60000);
    if (Number.isNaN(start.getTime()))
      return page(
        reply.code(400),
        P.maintenancePage(U(req), await maintData(req, 'That start time is not valid.')),
      );
    await db.query(
      `INSERT INTO maintenance_windows (name, check_id, agent_id, starts_at, ends_at, weekly, created_by, org_id)
      VALUES ($1,(SELECT id FROM checks WHERE id = $2 AND org_id = $8),(SELECT id FROM agents WHERE id = $3 AND org_id = $8),$4,$5,$6,$7,$8)`,
      [
        name.slice(0, 120),
        isUuid(String(b.check_id)) ? b.check_id : null,
        isUuid(String(b.agent_id)) ? b.agent_id : null,
        start.toISOString(),
        new Date(start.getTime() + dur * 60000).toISOString(),
        b.weekly === 'on',
        U(req).name,
        U(req).orgId,
      ],
    );
    return reply.redirect('/maintenance');
  });
  ui.post('/maintenance/:id/end', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query(
        `UPDATE maintenance_windows SET ends_at = now() WHERE id = $1 AND NOT weekly AND starts_at < now() AND ends_at > now() AND org_id = $2`,
        [id, U(req).orgId],
      );
    return reply.redirect('/maintenance');
  });
  ui.post('/maintenance/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM maintenance_windows WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ]);
    return reply.redirect('/maintenance');
  });
}
