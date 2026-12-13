/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  clearVariable,
  createEnvironment,
  deleteEnvironment,
  listVariables,
  renameEnvironment,
  setVariable,
  VariableError,
} from './variables';
import {
  deleteProxyProfile,
  listProxyProfiles,
  ProxyProfileError,
  putProxyProfile,
} from './proxyprofiles';
import { createInbox, deleteInbox, InboxError, INBOX_NAME, listInboxes } from './inbox';
import * as P from './pages';
import type { Input } from './views';
import { isUuid } from './checkform';
import type { UiKit } from './uikit';
import { param } from './input';

export function registerVariableRoutes(k: UiKit): void {
  const { ui, db, page, U } = k;
  // ---------- variables & environments ----------
  const wantsJson = (req: FastifyRequest) =>
    String(req.headers.accept ?? '').includes('application/json');
  const varsPage = async (
    req: FastifyRequest,
    reply: FastifyReply,
    o: { flash?: string; ok?: string } = {},
  ) =>
    page(
      reply.code(o.flash ? 400 : 200),
      P.variablesPage(U(req), {
        ...(await listVariables(db, U(req).orgId)),
        ...o,
      }),
    );
  const connPage = async (
    req: FastifyRequest,
    reply: FastifyReply,
    o: { flash?: string; ok?: string } = {},
  ) =>
    page(
      reply.code(o.flash ? 400 : 200),
      P.connectionsPage(U(req), {
        proxies: await listProxyProfiles(db, U(req).orgId),
        inboxes: await listInboxes(db, U(req).orgId),
        publicUrl: k.cfg.publicUrl,
        ...o,
      }),
    );
  const act =
    (show: typeof varsPage) =>
    (fn: (req: FastifyRequest) => Promise<string>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const ok = await fn(req);
        return wantsJson(req) ? reply.send({ ok: true }) : show(req, reply, { ok });
      } catch (e) {
        if (e instanceof VariableError || e instanceof ProxyProfileError || e instanceof InboxError)
          return wantsJson(req)
            ? reply.code(400).send({ error: e.message })
            : show(req, reply, { flash: e.message });
        throw e;
      }
    };
  const varAct = act(varsPage);
  const connAct = act(connPage);
  ui.get('/variables', async (req, reply) => varsPage(req, reply));
  ui.get('/variables/connections', async (req, reply) => connPage(req, reply));
  ui.post(
    '/variables/set',
    varAct(async (req) => {
      const b = req.body as Input;
      const name = String(b.name ?? '').trim();
      const env = isUuid(String(b.env_id ?? '')) ? String(b.env_id) : null;
      await setVariable(db, U(req).orgId, name, env, String(b.value ?? ''), U(req).name);
      return `Saved ${name}.`;
    }),
  );
  ui.post(
    '/variables/:name/delete',
    varAct(async (req) => {
      const name = param(req, 'name');
      const env = String((req.query as Input).env ?? '');
      await clearVariable(db, U(req).orgId, name, isUuid(env) ? env : null);
      return isUuid(env) ? `${name} uses the default again.` : `Deleted ${name}.`;
    }),
  );
  ui.post(
    '/variables/proxies',
    connAct(async (req) => {
      const b = req.body as Input;
      await putProxyProfile(
        db,
        U(req).orgId,
        String(b.name ?? ''),
        String(b.url ?? ''),
        U(req).name,
      );
      return `Saved proxy ${String(b.name ?? '').trim()}.`;
    }),
  );
  ui.post(
    '/variables/proxies/:name/delete',
    connAct(async (req) => {
      await deleteProxyProfile(db, U(req).orgId, param(req, 'name'));
      return 'Proxy deleted.';
    }),
  );
  ui.post(
    '/variables/inboxes',
    connAct(async (req) => {
      const n = await createInbox(
        db,
        U(req).orgId,
        String((req.body as Input).name ?? ''),
        U(req).name,
      );
      return `Inbox ${n} added: point your SMS number or forwarding address at its address below.`;
    }),
  );
  ui.post(
    '/variables/inboxes/:name/delete',
    connAct(async (req) => {
      const n = param(req, 'name');
      if (INBOX_NAME.test(n)) await deleteInbox(db, U(req).orgId, n);
      return 'Inbox deleted.';
    }),
  );
  ui.post(
    '/variables/env',
    varAct(async (req) => {
      const n = String((req.body as Input).name ?? '');
      await createEnvironment(db, U(req).orgId, n);
      return `Environment ${n.trim()} added.`;
    }),
  );
  ui.post(
    '/variables/env/:id/rename',
    varAct(async (req) => {
      const id = param(req, 'id');
      if (isUuid(id))
        await renameEnvironment(db, U(req).orgId, id, String((req.body as Input).name ?? ''));
      return 'Renamed.';
    }),
  );
  ui.post(
    '/variables/env/:id/delete',
    varAct(async (req) => {
      const id = param(req, 'id');
      if (isUuid(id)) await deleteEnvironment(db, U(req).orgId, id);
      return 'Environment deleted.';
    }),
  );
}
