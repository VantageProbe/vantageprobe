import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config';
import type { Mailer } from './mailer';
import type { User } from './auth';
import type { Db } from './db';
import type { UiKit } from './uikit';
import { can } from './permissions';
import { isUuid } from './checkform';
import { param } from './input';
import { html, layout, raw, when, type Input, type Raw } from './views';
import { FIELDS } from './templating';
import {
  BRANCHES,
  CONDITION_OPS,
  testWorkflow,
  validateGraph,
  type Graph,
  type StepResult,
} from './workflows';

interface WfRow {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  graph: Graph;
  on_state: 'firing' | 'ok' | 'both';
  rule_id: string | null;
  check_id: string | null;
  tag: string | null;
  check_type: string | null;
  updated_at: Date;
}
interface RunView {
  id: string;
  trigger: string;
  status: string;
  started_at: Date;
  finished_at: Date | null;
  steps: StepResult[];
}

const STARTERS: Record<string, { label: string; graph: (channel: string) => Graph }> = {
  blank: {
    label: 'Start from nothing',
    graph: () => ({
      nodes: [{ id: 'trigger', type: 'trigger', name: 'Alert', x: 40, y: 40, config: {} }],
      edges: [],
    }),
  },
  ticket: {
    label: 'Open a ticket if there is not one already',
    graph: () => ({
      nodes: [
        { id: 'trigger', type: 'trigger', name: 'Alert', x: 40, y: 40, config: {} },
        {
          id: 'find',
          type: 'lookup',
          name: 'Find open ticket',
          x: 40,
          y: 230,
          config: {
            method: 'GET',
            url: 'https://tickets.example.com/api/search?q={{check}}',
            headers: [{ name: 'authorization', value: 'Bearer {{secret.TICKET_TOKEN}}' }],
            extract: [{ name: 'count', path: 'total' }],
          },
        },
        {
          id: 'open',
          type: 'condition',
          name: 'Already open',
          x: 40,
          y: 420,
          config: { left: '{{find_open_ticket_count}}', op: 'ne', right: '0' },
        },
        {
          id: 'create',
          type: 'request',
          name: 'Open ticket',
          x: 40,
          y: 610,
          config: {
            method: 'POST',
            url: 'https://tickets.example.com/api/create',
            headers: [{ name: 'authorization', value: 'Bearer {{secret.TICKET_TOKEN}}' }],
            body: '{"title":"{{check}} is failing","detail":"{{error}}","link":"{{link}}"}',
            extract: [{ name: 'id', path: 'id' }],
          },
        },
      ],
      edges: [
        { from: 'trigger', to: 'find' },
        { from: 'find', to: 'open' },
        { from: 'open', to: 'create', branch: 'no' },
      ],
    }),
  },
  followup: {
    label: 'Wait, and tell a channel if it is still failing',
    graph: (channel) => ({
      nodes: [
        { id: 'trigger', type: 'trigger', name: 'Alert', x: 40, y: 40, config: {} },
        {
          id: 'wait',
          type: 'wait',
          name: 'Give it time',
          x: 40,
          y: 230,
          config: { seconds: 600, stop_if_recovered: true },
        },
        {
          id: 'tell',
          type: 'notify',
          name: 'Still failing',
          x: 40,
          y: 420,
          config: {
            channel_id: channel,
            message: '{{check}} has been failing for 10 minutes: {{error}} {{link}}',
          },
        },
      ],
      edges: [
        { from: 'trigger', to: 'wait' },
        { from: 'wait', to: 'tell' },
      ],
    }),
  },
};

const STEP_KIND: Record<string, string> = {
  trigger: 'Alert',
  request: 'Request',
  lookup: 'Lookup',
  condition: 'Condition',
  wait: 'Wait',
  notify: 'Notify',
  ai: 'Ask a model',
};
const STEP_RESULT: Record<string, string> = {
  ok: 'Succeeded',
  error: 'Failed',
  skipped: 'Not sent',
};
const RUN_RESULT: Record<string, string> = {
  running: 'Running',
  waiting: 'Waiting',
  done: 'Done',
  failed: 'Failed',
};
const RUN_FOR: Record<string, string> = { firing: 'Opening', ok: 'Recovery', test: 'Test run' };

const scopeText = (w: WfRow, names: { rule?: string; check?: string }): string => {
  const on =
    w.on_state === 'both' ? 'opens or recovers' : w.on_state === 'ok' ? 'recovers' : 'opens';
  const parts = [
    names.rule ? `rule ${names.rule}` : 'any rule',
    names.check ? `check ${names.check}` : w.tag ? `tag ${w.tag}` : 'any check',
    ...(w.check_type ? [`${w.check_type} checks`] : []),
  ];
  return `When an alert ${on}: ${parts.join(', ')}`;
};

export interface WorkflowInput {
  name?: unknown;
  description?: unknown;
  enabled?: unknown;
  on_state?: unknown;
  rule_id?: unknown;
  check_id?: unknown;
  tag?: unknown;
  check_type?: unknown;
  graph?: unknown;
}

/** Checks what was sent and saves it as a new workflow (id absent) or over an existing one. Says what is wrong, with the status to answer. */
export async function saveWorkflow(
  db: Db,
  org: string,
  id: string | null,
  b: WorkflowInput,
  actor: string,
): Promise<{ id: string } | { error: string; status: number }> {
  const name = String(b.name ?? '').trim();
  if (!name || name.length > 80)
    return { error: 'Give the workflow a name of up to 80 characters.', status: 400 };
  const bad = validateGraph(b.graph);
  if (bad) return { error: bad, status: 400 };
  const onState = ['firing', 'ok', 'both'].includes(String(b.on_state))
    ? String(b.on_state)
    : 'firing';
  const ruleId = String(b.rule_id ?? '');
  const checkId = String(b.check_id ?? '');
  if (
    ruleId &&
    !(
      isUuid(ruleId) &&
      (await db.query('SELECT 1 FROM alert_rules WHERE id = $1 AND org_id = $2', [ruleId, org]))
        .rowCount
    )
  )
    return { error: 'That alert rule does not exist.', status: 400 };
  if (
    checkId &&
    !(
      isUuid(checkId) &&
      (await db.query('SELECT 1 FROM checks WHERE id = $1 AND org_id = $2', [checkId, org]))
        .rowCount
    )
  )
    return { error: 'That check does not exist.', status: 400 };
  const values = [
    name,
    String(b.description ?? '').slice(0, 300) || null,
    b.enabled !== false,
    JSON.stringify(b.graph),
    onState,
    ruleId || null,
    checkId || null,
    String(b.tag ?? '')
      .trim()
      .slice(0, 64) || null,
    String(b.check_type ?? '')
      .trim()
      .slice(0, 32) || null,
  ];
  try {
    if (id) {
      await db.query(
        `UPDATE workflows SET name = $3, description = $4, enabled = $5, graph = $6, on_state = $7, rule_id = $8, check_id = $9, tag = $10, check_type = $11, updated_at = now()
          WHERE id = $1 AND org_id = $2`,
        [id, org, ...values],
      );
      return { id };
    }
    const { rows } = await db.query(
      `INSERT INTO workflows (org_id, name, description, enabled, graph, on_state, rule_id, check_id, tag, check_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [org, ...values, actor],
    );
    return { id: rows[0].id };
  } catch (e) {
    if ((e as { code?: string }).code === '23505')
      return { error: `A workflow named "${name}" already exists.`, status: 409 };
    throw e;
  }
}

export function registerWorkflowRoutes(k: UiKit): void {
  const { ui, deps, db, page, U } = k;

  const load = async (org: string, id: string): Promise<WfRow | null> =>
    isUuid(id)
      ? ((await db.query('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [id, org]))
          .rows[0] ?? null)
      : null;

  const ctxOf = async (org: string) => ({
    rules: (
      await db.query('SELECT id, name FROM alert_rules WHERE org_id = $1 ORDER BY name', [org])
    ).rows as { id: string; name: string }[],
    checks: (
      await db.query('SELECT id, name, slug FROM checks WHERE org_id = $1 ORDER BY name', [org])
    ).rows as { id: string; name: string; slug: string }[],
    channels: (
      await db.query('SELECT id, name FROM alert_channels WHERE org_id = $1 ORDER BY name', [org])
    ).rows as { id: string; name: string }[],
    secrets: (
      await db.query('SELECT name FROM secrets WHERE org_id = $1 ORDER BY name', [org])
    ).rows.map((r: { name: string }) => r.name),
  });

  // ---- pages ----

  const listPage = async (u: User, err?: string): Promise<string> => {
    const rows = (
      await db.query(
        `SELECT w.*, r.name AS rule_name, c.name AS check_name,
                (SELECT status FROM workflow_runs x WHERE x.workflow_id = w.id ORDER BY started_at DESC LIMIT 1) AS last_status,
                (SELECT started_at FROM workflow_runs x WHERE x.workflow_id = w.id ORDER BY started_at DESC LIMIT 1) AS last_at,
                (SELECT count(*)::int FROM workflow_runs x WHERE x.workflow_id = w.id AND x.trigger <> 'test' AND x.started_at > now() - interval '7 days') AS runs7
           FROM workflows w LEFT JOIN alert_rules r ON r.id = w.rule_id LEFT JOIN checks c ON c.id = w.check_id
          WHERE w.org_id = $1 ORDER BY w.name`,
        [u.orgId],
      )
    ).rows as (WfRow & {
      rule_name: string | null;
      check_name: string | null;
      last_status: string | null;
      last_at: Date | null;
      runs7: number;
    })[];
    const edit = can(u, 'alerts.edit');
    return layout(
      'Workflows',
      u,
      '/workflows',
      html`
      <div class="head"><div><h1>Workflows</h1><div class="sub">What happens after an alert opens or recovers: look something up, call another service, branch on the answer, wait, tell a channel.</div></div><a class="btn" href="/alerts">Alerts</a></div>
      ${err ? html`<div class="err" role="alert">${err}</div>` : ''}
      ${
        rows.length
          ? html`<div class="card flush"><table><thead><tr><th style="padding-left:18px">Workflow</th><th>Runs when</th><th>Steps</th><th>Last 7 days</th><th>Last run</th></tr></thead><tbody>${rows.map(
              (
                w,
              ) => html`<tr><td style="padding-left:18px"><a href="/workflows/${w.id}"><b>${w.name}</b></a>${w.enabled ? '' : html` <span class="badge muted">Off</span>`}</td>
                <td class="mut">${scopeText(w, { rule: w.rule_name ?? undefined, check: w.check_name ?? undefined })}</td>
                <td>${Math.max(0, w.graph.nodes.length - 1)}</td><td>${w.runs7} run${w.runs7 === 1 ? '' : 's'}</td>
                <td>${w.last_at ? html`<span class="badge ${w.last_status === 'failed' ? 'bad' : w.last_status === 'done' ? 'ok' : 'muted'}">${RUN_RESULT[w.last_status ?? ''] ?? w.last_status}</span> ${when(w.last_at)}` : html`<span class="mut">Never</span>`}</td></tr>`,
            )}</tbody></table></div>`
          : html`<div class="card empty"><b>No workflows yet</b>${edit ? 'Create one below: pick a starting point, then change it on the canvas.' : ''}</div>`
      }
      ${
        edit
          ? html`<div class="card"><h2 style="margin-top:0">New workflow</h2><form method="post" action="/workflows" class="inl"><input type="text" name="name" placeholder="Name, e.g. Open a ticket" required maxlength="80" style="width:260px">
            <select name="start" aria-label="Starting point" style="width:auto">${Object.entries(STARTERS).map(([id, s]) => html`<option value="${id}">${s.label}</option>`)}</select>
            <button class="pri">Create</button></form></div>`
          : ''
      }`,
    );
  };

  const stepsView = (steps: StepResult[]): Raw =>
    html`<ol class="wf-steps">${steps.map(
      (
        s,
      ) => html`<li class="${s.status}"><div class="wf-step-head"><b>${s.name}</b> <span class="mut">${STEP_KIND[s.type] ?? s.type}</span> <span class="badge ${s.status === 'ok' ? 'ok' : s.status === 'error' ? 'bad' : 'muted'}">${STEP_RESULT[s.status] ?? s.status}</span> <span class="mut">${s.ms} ms</span></div>
        ${s.error ? html`<div class="wf-err">${s.error}</div>` : ''}
        <details><summary class="mut">What it did</summary><pre class="wf-detail">${JSON.stringify(s.detail, null, 2)}</pre></details></li>`,
    )}</ol>`;

  const detailPage = async (u: User, w: WfRow, open?: string): Promise<string> => {
    const org = u.orgId;
    const runs = (
      await db.query(
        `SELECT id, trigger, status, started_at, finished_at, steps FROM workflow_runs WHERE workflow_id = $1 AND org_id = $2 ORDER BY started_at DESC LIMIT 50`,
        [w.id, org],
      )
    ).rows as RunView[];
    const names = {
      rule: w.rule_id
        ? (await db.query('SELECT name FROM alert_rules WHERE id = $1', [w.rule_id])).rows[0]?.name
        : undefined,
      check: w.check_id
        ? (await db.query('SELECT name FROM checks WHERE id = $1', [w.check_id])).rows[0]?.name
        : undefined,
    };
    const edit = can(u, 'alerts.edit');
    return layout(
      w.name,
      u,
      '/workflows',
      html`
      <div class="head"><div><h1>${w.name}${w.enabled ? '' : html` <span class="badge muted">Off</span>`}</h1><div class="sub">${scopeText(w, names)}${w.description ? html`. ${w.description}` : ''}</div></div>
        <div class="inl">${edit ? html`<form method="post" action="/workflows/${w.id}/test" style="display:inline"><button class="btn">Test run</button></form><a class="btn pri" href="/workflows/${w.id}/edit">Open canvas</a>` : ''}<a class="btn" href="/workflows">All workflows</a></div></div>
      <div class="card flush" id="runs">${
        runs.length
          ? html`<table><thead><tr><th style="padding-left:18px">Started</th><th>For</th><th>Result</th><th>Steps</th></tr></thead><tbody>${runs.map(
              (
                r,
              ) => html`<tr><td style="padding-left:18px">${when(r.started_at)}</td><td>${r.trigger === 'test' ? html`<span class="badge muted">Test run</span>` : (RUN_FOR[r.trigger] ?? r.trigger)}</td>
                <td><span class="badge ${r.status === 'done' ? 'ok' : r.status === 'failed' ? 'bad' : 'muted'}">${RUN_RESULT[r.status] ?? r.status}</span></td>
                <td><details ${open === r.id ? raw('open') : ''}><summary>${r.steps.length} step${r.steps.length === 1 ? '' : 's'}</summary>${stepsView(r.steps)}</details></td></tr>`,
            )}</tbody></table>`
          : html`<div class="empty" style="padding:24px"><b>No runs yet</b> A run is recorded each time an alert in this workflow's scope opens or recovers. ${edit ? 'Use Test run to see what it would do with sample data; nothing is sent.' : ''}</div>`
      }</div>
      ${edit ? html`<form method="post" action="/workflows/${w.id}/delete" onsubmit="return confirm('Delete this workflow and its history?')"><button class="btn">Delete workflow</button></form>` : ''}`,
    );
  };

  const editPage = async (u: User, w: WfRow): Promise<string> => {
    const c = await ctxOf(u.orgId);
    const data = {
      id: w.id,
      name: w.name,
      description: w.description ?? '',
      enabled: w.enabled,
      on_state: w.on_state,
      rule_id: w.rule_id ?? '',
      check_id: w.check_id ?? '',
      tag: w.tag ?? '',
      check_type: w.check_type ?? '',
      graph: w.graph,
      rules: c.rules,
      checks: c.checks,
      channels: c.channels,
      secrets: c.secrets,
      fields: FIELDS.map((f) => ({ name: f.name, desc: f.desc })),
      branches: BRANCHES,
      ops: CONDITION_OPS,
    };
    return layout(
      `${w.name}: canvas`,
      u,
      '/workflows',
      html`
      <div class="head"><div><h1>${w.name}</h1><div class="sub">Drag steps to arrange them. Drag from a step's round handle to another step to connect them, or choose the next step in the panel.</div></div><div class="inl"><a class="btn" href="/workflows/${w.id}">Runs</a></div></div>
      <div id="wf" data-wf="${JSON.stringify(data)}"><noscript><div class="card">The canvas needs JavaScript.</div></noscript></div>
      <script src="/assets/workflows.js" defer></script>`,
    );
  };

  // ---- routes ----

  ui.get('/workflows', async (req, reply) => page(reply, await listPage(U(req))));

  ui.post('/workflows', async (req, reply) => {
    const b = req.body as Input;
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 80)
      return page(
        reply.code(400),
        await listPage(U(req), 'Give the workflow a name of up to 80 characters.'),
      );
    const start = STARTERS[String(b.start)] ?? STARTERS.blank;
    const channel =
      (
        await db.query('SELECT id FROM alert_channels WHERE org_id = $1 ORDER BY name LIMIT 1', [
          U(req).orgId,
        ])
      ).rows[0]?.id ?? '';
    try {
      const { rows } = await db.query(
        'INSERT INTO workflows (org_id, name, graph, created_by) VALUES ($1, $2, $3, $4) RETURNING id',
        [U(req).orgId, name, JSON.stringify(start.graph(channel)), U(req).name],
      );
      return reply.redirect(`/workflows/${rows[0].id}/edit`);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return page(
          reply.code(409),
          await listPage(U(req), `A workflow named "${name}" already exists.`),
        );
      throw e;
    }
  });

  ui.get('/workflows/:id', async (req, reply) => {
    const w = await load(U(req).orgId, param(req, 'id'));
    if (!w) return reply.code(404).send('Workflow not found');
    const q = (req.query as Input).run;
    return page(reply, await detailPage(U(req), w, typeof q === 'string' ? q : undefined));
  });

  ui.get('/workflows/:id/edit', async (req, reply) => {
    const w = await load(U(req).orgId, param(req, 'id'));
    if (!w) return reply.redirect('/workflows');
    return page(reply, await editPage(U(req), w));
  });

  // the canvas saves as JSON and gets the problem back as text it can show
  ui.post('/workflows/:id', async (req, reply: FastifyReply) => {
    const org = U(req).orgId;
    const w = await load(org, param(req, 'id'));
    if (!w) return reply.code(404).send({ error: 'This workflow is gone.' });
    const r = await saveWorkflow(db, org, w.id, (req.body ?? {}) as WorkflowInput, U(req).name);
    return 'error' in r ? reply.code(r.status).send({ error: r.error }) : { ok: true };
  });

  ui.post('/workflows/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM workflows WHERE id = $1 AND org_id = $2', [id, U(req).orgId]);
    return reply.redirect('/workflows');
  });

  // a run with sample data; nothing is sent. From the canvas the answer is the steps, from the runs page it is a redirect to them
  ui.post('/workflows/:id/test', async (req: FastifyRequest, reply: FastifyReply) => {
    const org = U(req).orgId;
    const w = await load(org, param(req, 'id'));
    if (!w) return reply.code(404).send({ error: 'This workflow is gone.' });
    const b = (req.body ?? {}) as Input;
    const run = await testWorkflow(
      { db, cfg: deps.cfg, mail: deps.mail },
      w.id,
      org,
      b.state === 'ok' ? 'ok' : 'firing',
    );
    if (!run) return reply.code(400).send({ error: 'This workflow has no trigger.' });
    if (String(req.headers.accept ?? '').includes('application/json')) {
      const r = (await db.query('SELECT status, steps FROM workflow_runs WHERE id = $1', [run]))
        .rows[0];
      return { run, status: r.status, steps: r.steps };
    }
    return reply.redirect(`/workflows/${w.id}?run=${run}#runs`);
  });
}

/** The same workflows through the API, so they can be kept as code. */
export function registerWorkflowsApi(
  api: FastifyInstance,
  db: Db,
  deps: { cfg: Config; mail?: Mailer },
  org: (req: FastifyRequest) => string,
  actor: (req: FastifyRequest) => string,
): void {
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });
  const shape = (w: WfRow & { created_at?: Date }) => ({
    id: w.id,
    name: w.name,
    description: w.description,
    enabled: w.enabled,
    on_state: w.on_state,
    rule_id: w.rule_id,
    check_id: w.check_id,
    tag: w.tag,
    check_type: w.check_type,
    graph: w.graph,
    updated_at: w.updated_at,
  });
  const find = async (req: FastifyRequest): Promise<WfRow | null> => {
    const id = param(req, 'id');
    return isUuid(id)
      ? ((await db.query('SELECT * FROM workflows WHERE id = $1 AND org_id = $2', [id, org(req)]))
          .rows[0] ?? null)
      : null;
  };
  api.get('/workflows', async (req) => ({
    workflows: (
      await db.query('SELECT * FROM workflows WHERE org_id = $1 ORDER BY name', [org(req)])
    ).rows.map((w: WfRow) => ({
      ...shape(w),
      graph: undefined,
      steps: Math.max(0, w.graph.nodes.length - 1),
    })),
  }));
  api.get('/workflows/:id', async (req, reply) => {
    const w = await find(req);
    return w ? shape(w) : notFound(reply);
  });
  api.post('/workflows', async (req, reply) => {
    const r = await saveWorkflow(db, org(req), null, (req.body ?? {}) as WorkflowInput, actor(req));
    return 'error' in r
      ? reply.code(r.status).send({ error: r.error })
      : reply.code(201).send({ id: r.id });
  });
  api.put('/workflows/:id', async (req, reply) => {
    const w = await find(req);
    if (!w) return notFound(reply);
    const r = await saveWorkflow(db, org(req), w.id, (req.body ?? {}) as WorkflowInput, actor(req));
    return 'error' in r ? reply.code(r.status).send({ error: r.error }) : { id: r.id };
  });
  api.delete('/workflows/:id', async (req, reply) => {
    const w = await find(req);
    if (!w) return notFound(reply);
    await db.query('DELETE FROM workflows WHERE id = $1 AND org_id = $2', [w.id, org(req)]);
    return reply.code(204).send();
  });
  api.get('/workflows/:id/runs', async (req, reply) => {
    const w = await find(req);
    if (!w) return notFound(reply);
    return {
      runs: (
        await db.query(
          `SELECT id, trigger, status, started_at, finished_at, steps FROM workflow_runs WHERE workflow_id = $1 ORDER BY started_at DESC LIMIT 50`,
          [w.id],
        )
      ).rows,
    };
  });
  api.post('/workflows/:id/test', async (req, reply) => {
    const w = await find(req);
    if (!w) return notFound(reply);
    const state = (req.body as Input | undefined)?.state === 'ok' ? 'ok' : 'firing';
    const run = await testWorkflow({ db, cfg: deps.cfg, mail: deps.mail }, w.id, org(req), state);
    if (!run) return reply.code(400).send({ error: 'This workflow has no trigger.' });
    const r = (await db.query('SELECT status, steps FROM workflow_runs WHERE id = $1', [run]))
      .rows[0];
    return { run, status: r.status, steps: r.steps };
  });
}
