/* eslint-disable @typescript-eslint/no-explicit-any */
import { registerManage } from './manage';
import { registerBoardsApi } from './boardpages';
import { registerWorkflowsApi } from './workflowroutes';
import {
  clearVariable,
  createEnvironment,
  deleteEnvironment,
  environmentByName,
  listVariables,
  setVariable,
  VariableError,
  VAR_NAME,
} from './variables';
import { deleteSecret, listSecrets, putExternalSecret, putSecret, SecretError } from './secrets';
import type { Input } from './views';
import type { ApiKit } from './apicommon';
import { param } from './input';
import {
  deleteProxyProfile,
  listProxyProfiles,
  ProxyProfileError,
  putProxyProfile,
} from './proxyprofiles';

export function registerApiVariables(kit: ApiKit): void {
  const { api, db, cfg, deps, org, notFound } = kit;
  api.get('/proxies', async (req) => ({
    proxies: (await listProxyProfiles(db, org(req))).map((p) => ({
      name: p.name,
      url: p.url,
      used_by: p.used_by,
      updated_at: p.updated_at,
      updated_by: p.updated_by,
    })),
  }));
  api.put('/proxies/:name', async (req, reply) => {
    const body = (req.body as Input | undefined) ?? {};
    try {
      await putProxyProfile(
        db,
        org(req),
        param(req, 'name'),
        String(body.url ?? ''),
        `token:${req.apiToken!.name}`,
      );
    } catch (e) {
      if (e instanceof ProxyProfileError) return reply.code(400).send({ error: e.message });
      throw e;
    }
    return { saved: param(req, 'name') };
  });
  api.delete('/proxies/:name', async (req, reply) => {
    try {
      await deleteProxyProfile(db, org(req), param(req, 'name'));
    } catch (e) {
      if (e instanceof ProxyProfileError) return reply.code(409).send({ error: e.message });
      throw e;
    }
    return { deleted: param(req, 'name') };
  });
  api.get('/secrets', async (req) => ({
    secrets: (await listSecrets(db, org(req))).map((s) => ({
      name: s.name,
      ...(s.provider ? { provider: s.provider, reference: s.reference } : {}),
      used_by: s.used_by,
      updated_at: s.updated_at,
      updated_by: s.updated_by,
    })),
  }));
  api.put('/secrets/:name', async (req, reply) => {
    const body = (req.body as Input | undefined) ?? {};
    const v = body.value;
    const actor = `token:${req.apiToken!.name}`;
    if (typeof body.provider === 'string') {
      try {
        await putExternalSecret(
          db,
          org(req),
          param(req, 'name'),
          body.provider,
          body.reference,
          actor,
        );
      } catch (e) {
        if (e instanceof SecretError) return reply.code(400).send({ error: e.message });
        throw e;
      }
      return { saved: param(req, 'name').toUpperCase() };
    }
    if (typeof v !== 'string')
      return reply
        .code(400)
        .send({ error: 'send {"value": "..."} or {"provider": "...", "reference": {...}}' });
    try {
      await putSecret(db, cfg, org(req), param(req, 'name'), v, actor);
    } catch (e) {
      if (e instanceof SecretError) return reply.code(400).send({ error: e.message });
      throw e;
    }
    return { saved: param(req, 'name').toUpperCase() };
  });
  api.delete('/secrets/:name', async (req, reply) =>
    (await deleteSecret(db, org(req), param(req, 'name'))) ? { deleted: true } : notFound(reply),
  );

  // ---- variables & environments ----
  const vwrap = async (reply: any, fn: () => Promise<unknown>) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof VariableError) return reply.code(400).send({ error: e.message });
      throw e;
    }
  };
  api.get('/variables', async (req) => {
    const l = await listVariables(db, org(req));
    const envName = new Map(l.environments.map((e) => [e.id, e.name]));
    return {
      environments: l.environments.map((e) => ({ name: e.name, checks: e.checks })),
      variables: l.variables.map((v) => ({
        name: v.name,
        default: v.default,
        overrides: Object.fromEntries(
          Object.entries(v.overrides).map(([k, x]) => [envName.get(k), x]),
        ),
        used_by: v.used_by,
      })),
    };
  });
  api.put('/variables/:name', async (req, reply) =>
    vwrap(reply, async () => {
      const name = param(req, 'name');
      const b = (req.body ?? {}) as Input;
      if (typeof b.value !== 'string')
        return reply.code(400).send({ error: 'send {"value": "...", "environment": "staging"?}' });
      let env: string | null = null;
      if (b.environment) {
        env = await environmentByName(db, org(req), String(b.environment));
        if (!env) return reply.code(400).send({ error: `Unknown environment "${b.environment}".` });
      }
      await setVariable(db, org(req), name, env, b.value, `token:${req.apiToken!.name}`);
      return { name, environment: b.environment ?? null };
    }),
  );
  api.delete('/variables/:name', async (req, reply) =>
    vwrap(reply, async () => {
      const name = param(req, 'name');
      const e = (req.query as Input).environment;
      let env: string | null = null;
      if (e) {
        env = await environmentByName(db, org(req), String(e));
        if (!env) return reply.code(404).send({ error: 'Unknown environment.' });
      }
      if (!VAR_NAME.test(name) || !(await clearVariable(db, org(req), name, env)))
        return notFound(reply);
      return reply.code(204).send();
    }),
  );
  api.post('/environments', async (req, reply) =>
    vwrap(reply, async () => {
      const n = String((req.body as Input)?.name ?? '');
      await createEnvironment(db, org(req), n);
      return reply.code(201).send({ name: n.trim() });
    }),
  );
  api.delete('/environments/:name', async (req, reply) =>
    vwrap(reply, async () => {
      const id = await environmentByName(db, org(req), param(req, 'name'));
      if (!id) return notFound(reply);
      await deleteEnvironment(db, org(req), id);
      return reply.code(204).send();
    }),
  );

  registerManage(api, db, cfg, !!deps.mail, org, (req) => `token:${req.apiToken!.name}`);
  registerBoardsApi(api, db, org, (req) => `token:${req.apiToken!.name}`);
  registerWorkflowsApi(api, db, deps, org, (req) => `token:${req.apiToken!.name}`);
}
