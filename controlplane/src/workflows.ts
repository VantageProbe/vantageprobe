import vm from 'node:vm';
import type { Sender } from './alertoutbox';
import { inBackground } from './background';
import { jsonText } from './bulk';
import { Coalescer } from './coalesce';
import { asTeam, type Db } from './db';
import { deliver, type AlertEvent, type Channel } from './notify';
import { checkDestination, outboundFetch } from './destinations';
import { ask, redact } from './ai';
import { redactBody } from './redact';
import { loadSecretValues, secretRefs, unavailableSecrets } from './secrets';
import { render, SAMPLE, TemplateError, type Fields } from './templating';

/**
 * Workflows: what happens after an alert opens or closes. A workflow is a graph. It starts at the trigger and follows the connections:
 * a step runs, and what it returned decides which connection is followed next. Steps:
 *
 *   request    a call to another service (a ticketing system, a chat tool, an internal API); the answer can be picked apart into named values
 *   lookup     the same, written as a question: GET something and keep what is needed from the answer
 *   condition  yes or no on a value
 *   wait       pause, then optionally stop if the alert has recovered meanwhile
 *   notify     tell one of the alert channels
 *   ai         ask the team's language model (ai.ts) a question written with the same fields; its answer is kept as {{<step>_text}}
 *
 * Every step can use the fields of the alert ({{check}}, {{error}}, {{link}}...) and what earlier steps returned, which are named after the
 * step: a step called "Find ticket" that extracted "id" gives {{find_ticket_id}}. Everything a run did is recorded step by step.
 */

export type NodeType = 'trigger' | 'request' | 'lookup' | 'condition' | 'wait' | 'notify' | 'ai';
export const NODE_TYPES: NodeType[] = [
  'trigger',
  'request',
  'lookup',
  'condition',
  'wait',
  'notify',
  'ai',
];

export interface WfNode {
  id: string;
  type: NodeType;
  name: string;
  x?: number;
  y?: number;
  config: Record<string, unknown>;
}
export interface WfEdge {
  from: string;
  to: string;
  branch?: string;
}
export interface Graph {
  nodes: WfNode[];
  edges: WfEdge[];
}

export interface StepResult {
  id: string;
  name: string;
  type: NodeType;
  status: 'ok' | 'error' | 'skipped';
  ms: number;
  at: string;
  detail: Record<string, unknown>;
  error?: string;
}

export type WfFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const LIMITS = {
  nodes: 40,
  steps: 60, // steps one run may take (a graph cannot loop, but a long chain is still bounded)
  waitSeconds: 3600,
  bodyKept: 4000,
  timeoutMs: 10_000,
  retries: 2,
};

const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const KEY = /^[a-z][a-z0-9_]{0,31}$/;
export const slug = (name: string): string => {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(s) ? s.slice(0, 32) : `n_${s}`.slice(0, 32);
};

export const BRANCHES: Record<NodeType, string[]> = {
  trigger: ['ok'],
  request: ['ok', 'error'],
  lookup: ['ok', 'error'],
  condition: ['yes', 'no'],
  wait: ['ok'],
  notify: ['ok', 'error'],
  ai: ['ok', 'error'],
};
const defaultBranch = (t: NodeType): string => (t === 'condition' ? 'yes' : 'ok');
export const CONDITION_OPS = ['eq', 'ne', 'contains', 'matches', 'empty', 'notempty', 'gt', 'lt'];

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** What is wrong with a workflow, or null. Saved graphs are always checked here, whoever wrote them (the canvas, the API, Terraform). */
export function validateGraph(g: unknown): string | null {
  if (!g || typeof g !== 'object') return 'a workflow is a graph with nodes and connections';
  const { nodes, edges } = g as Graph;
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return 'a workflow has nodes and edges';
  if (nodes.length > LIMITS.nodes) return `a workflow can have at most ${LIMITS.nodes} steps`;
  const ids = new Set<string>();
  const names = new Set<string>();
  let triggers = 0;
  for (const n of nodes) {
    if (!n || typeof n !== 'object') return 'a step is not readable';
    if (!ID.test(String(n.id))) return `step id "${String(n.id)}" is not valid`;
    if (ids.has(n.id)) return `two steps share the id ${n.id}`;
    ids.add(n.id);
    if (!NODE_TYPES.includes(n.type)) return `step ${n.id}: unknown kind ${String(n.type)}`;
    if (n.type === 'trigger') {
      triggers++;
      continue;
    }
    const name = str(n.name).trim();
    if (!name) return `a ${n.type} step has no name`;
    const s = slug(name);
    if (names.has(s))
      return `two steps are named "${name}" (names must differ, they become the prefix of what a step returns)`;
    names.add(s);
    const c = (n.config ?? {}) as Record<string, unknown>;
    const bad = checkConfig(n.type, c);
    if (bad) return `${name}: ${bad}`;
  }
  if (triggers !== 1) return 'a workflow needs exactly one trigger';
  const succ = new Map<string, string[]>();
  for (const e of edges) {
    if (!ids.has(e?.from) || !ids.has(e?.to))
      return 'a connection points at a step that is not there';
    const from = nodes.find((n) => n.id === e.from)!;
    const b = e.branch ?? defaultBranch(from.type);
    if (!BRANCHES[from.type].includes(b)) return `a ${from.type} step has no "${b}" connection`;
    if (nodes.find((n) => n.id === e.to)!.type === 'trigger')
      return 'nothing can lead back into the trigger';
    succ.set(e.from, [...(succ.get(e.from) ?? []), e.to]);
  }
  // no loops: a run must always end
  const state = new Map<string, 1 | 2>();
  const loops = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const t of succ.get(id) ?? []) if (loops(t)) return true;
    state.set(id, 2);
    return false;
  };
  for (const n of nodes)
    if (loops(n.id)) return 'connections must not lead back to an earlier step';
  return null;
}

function checkConfig(type: NodeType, c: Record<string, unknown>): string | null {
  if (type === 'request' || type === 'lookup') {
    const method = str(c.method || (type === 'lookup' ? 'GET' : 'POST')).toUpperCase();
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method))
      return `method ${method} is not supported`;
    const url = str(c.url).trim();
    if (!url) return 'a URL is needed';
    if (!/^https?:\/\//i.test(url) && !/^\{\{/.test(url))
      return 'the URL must start with http:// or https://';
    for (const t of [url, str(c.body), ...headersOf(c).flatMap((h) => [h.name, h.value])]) {
      const e = badTemplate(t);
      if (e) return e;
    }
    for (const x of extractsOf(c))
      if (!KEY.test(x.name) || !x.path)
        return `a value to keep needs a name (lowercase letters, digits, _) and a path`;
    if (c.retries !== undefined && !(Number(c.retries) >= 0 && Number(c.retries) <= LIMITS.retries))
      return `retries can be 0 to ${LIMITS.retries}`;
  } else if (type === 'condition') {
    if (!CONDITION_OPS.includes(str(c.op))) return 'choose how to compare';
    if (!str(c.left).trim()) return 'say what to compare';
    for (const t of [str(c.left), str(c.right)]) {
      const e = badTemplate(t);
      if (e) return e;
    }
    if (c.op === 'matches') {
      try {
        new RegExp(str(c.right));
      } catch {
        return 'the pattern is not a valid regular expression';
      }
      if (str(c.right).length > 200) return 'the pattern is too long';
    }
  } else if (type === 'wait') {
    const s = Number(c.seconds);
    if (!(s >= 1 && s <= LIMITS.waitSeconds))
      return `wait between 1 and ${LIMITS.waitSeconds} seconds`;
  } else if (type === 'ai') {
    if (!str(c.prompt).trim()) return 'write what to ask';
    for (const t of [str(c.prompt), str(c.system)]) {
      const e = badTemplate(t);
      if (e) return e;
    }
    if (str(c.prompt).length > 6000) return 'the question is too long';
  } else if (type === 'notify') {
    if (!/^[0-9a-f-]{36}$/i.test(str(c.channel_id))) return 'choose a channel';
    if (c.message !== undefined) {
      const e = badTemplate(str(c.message));
      if (e) return e;
    }
  }
  return null;
}

function badTemplate(src: string): string | null {
  try {
    render(src, {});
    return null;
  } catch (e) {
    return e instanceof TemplateError ? e.message : String(e);
  }
}

const headersOf = (c: Record<string, unknown>): { name: string; value: string }[] =>
  (Array.isArray(c.headers) ? c.headers : [])
    .filter((h): h is { name: unknown; value: unknown } => !!h && typeof h === 'object')
    .map((h) => ({ name: str(h.name), value: str(h.value) }))
    .filter((h) => h.name);
const extractsOf = (c: Record<string, unknown>): { name: string; path: string }[] =>
  (Array.isArray(c.extract) ? c.extract : [])
    .filter((x): x is { name: unknown; path: unknown } => !!x && typeof x === 'object')
    .map((x) => ({ name: str(x.name), path: str(x.path) }));

/** a.b[0].c on parsed JSON; anything missing gives undefined */
export function pick(value: unknown, path: string): unknown {
  let cur = value;
  const parts = path.replace(/^\$\.?/, '').match(/[^.[\]]+|\[\d+\]/g) ?? [];
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (p.startsWith('[')) cur = Array.isArray(cur) ? cur[Number(p.slice(1, -1))] : undefined;
    else if (typeof cur === 'object')
      cur = Object.hasOwn(cur, p) ? (cur as Record<string, unknown>)[p] : undefined; // never Object.prototype
    else return undefined;
  }
  return cur;
}
const text = (v: unknown): string =>
  v === undefined || v === null
    ? ''
    : typeof v === 'string'
      ? v
      : typeof v === 'object'
        ? JSON.stringify(v)
        : String(v);

// ---------------------------------------------------------------------------------------------------------------------------------------------
// running

interface RunRow {
  id: string;
  workflow_id: string;
  org_id: string;
  trigger: string;
  queue: string[];
  context: Fields & { _dry?: string };
  steps: StepResult[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * What a language model wrote is text from an untrusted source (it may have read a monitored page that was written to steer it), so
 * it must never decide where a request goes. The fields an AI step produced are listed in `_ai`; a request whose URL takes its host
 * (or scheme) from one is refused, while the same field in a path, a query or a body is still fine (those are encoded for where they go).
 */
const markModelOutput = (fields: Fields, name: string): void => {
  const have = new Set(
    String(fields._ai ?? '')
      .split(',')
      .filter(Boolean),
  );
  have.add(name);
  fields._ai = [...have].join(',');
};
export function modelOutputInHost(urlTemplate: string, fields: Fields): string | null {
  const ai = new Set(
    String(fields._ai ?? '')
      .split(',')
      .filter(Boolean),
  );
  if (!ai.size) return null;
  const host = urlTemplate.replace(/^\s*[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0];
  const lead = /^\s*\{\{/.test(urlTemplate) ? urlTemplate.split(/[/?#]/)[0] : '';
  for (const m of `${host} ${lead}`.matchAll(/\{\{\s*([A-Za-z0-9_.]+)/g))
    if (ai.has(m[1])) return m[1];
  return null;
}

async function request(
  deps: Sender,
  node: WfNode,
  fields: Fields,
  dry: boolean,
): Promise<{ out: Fields; result: Omit<StepResult, 'id' | 'name' | 'type' | 'at' | 'ms'> }> {
  const c = node.config;
  const method = str(c.method || (node.type === 'lookup' ? 'GET' : 'POST')).toUpperCase();
  const bodyIsJson = str(c.body_format || 'json') === 'json';
  const names = new Set<string>();
  for (const src of [str(c.url), str(c.body), ...headersOf(c).map((h) => h.value)])
    for (const n of secretRefs(src, null)) names.add(n);
  const { values, missing, external } = await loadSecretValues(
    deps.db,
    deps.cfg,
    String(fields._org),
    names,
  );
  const fromModel = modelOutputInHost(str(c.url), fields);
  if (fromModel)
    return {
      out: {},
      result: {
        status: 'error',
        detail: { method, url: str(c.url) },
        error: `The address of this request comes from {{${fromModel}}}, which a language model wrote. A model's answer can be steered by the pages it read, so it may fill in a path, a query or a body, but not decide the host.`,
      },
    };
  const shown = {
    method,
    url: render(str(c.url), fields, { mode: 'url' }),
  };
  if (missing.length && !dry)
    return {
      out: {},
      result: {
        status: 'error',
        detail: shown,
        error: unavailableSecrets(missing, external),
      },
    };
  const real = (t: string, mode: 'text' | 'json' | 'url') =>
    render(t, fields, { mode, secrets: values });
  const url = real(str(c.url), 'url');
  const headers: Record<string, string> = {};
  for (const h of headersOf(c)) headers[h.name.toLowerCase()] = real(h.value, 'text');
  const body =
    ['GET', 'DELETE'].includes(method) || !str(c.body)
      ? undefined
      : real(str(c.body), bodyIsJson ? 'json' : 'text');
  if (body !== undefined && !headers['content-type'])
    headers['content-type'] = bodyIsJson ? 'application/json' : 'text/plain';
  const detail: Record<string, unknown> = {
    ...shown,
    headers: headersOf(c).map((h) => h.name),
    body:
      body === undefined
        ? undefined
        : render(str(c.body), fields, { mode: bodyIsJson ? 'json' : 'text' }).slice(
            0,
            LIMITS.bodyKept,
          ),
  };
  if (dry) {
    // nothing is sent: what the step would have kept is shown as a stand-in so the steps after it can be seen
    const out: Fields = { status: '200', ok: 'true', body: '' };
    for (const x of extractsOf(c)) out[x.name] = `(${x.name})`;
    return { out, result: { status: 'skipped', detail: { ...detail, dry_run: true } } };
  }
  const dest = await checkDestination(url, deps.cfg.webhookBlockPrivate);
  if (!dest.ok)
    return {
      out: {},
      result: { status: 'error', detail, error: dest.reason ?? 'that destination is not allowed' },
    };
  const f = (deps.fetch ?? outboundFetch) as unknown as WfFetch;
  const tries = 1 + Math.min(LIMITS.retries, Math.max(0, Number(c.retries ?? 1)));
  let last = '';
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(1000 * i);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), LIMITS.timeoutMs);
    try {
      const res = await f(url, { method, headers, body, signal: ctl.signal });
      const raw = (typeof res.text === 'function' ? await res.text().catch(() => '') : '').slice(
        0,
        200_000,
      );
      const out: Fields = {
        status: String(res.status),
        ok: String(res.ok),
        body: raw.slice(0, LIMITS.bodyKept),
      };
      let parsed: unknown;
      try {
        parsed = raw ? JSON.parse(raw) : undefined;
      } catch {
        /* not JSON: only the text is kept */
      }
      const found: Record<string, string> = {};
      for (const x of extractsOf(c)) {
        const v = parsed === undefined ? '' : text(pick(parsed, x.path));
        out[x.name] = v.slice(0, 1000);
        found[x.name] = out[x.name];
      }
      const d = {
        ...detail,
        status: res.status,
        response: redactBody(raw).slice(0, 1000),
        kept: found,
      };
      if (res.ok) return { out, result: { status: 'ok', detail: d } };
      last = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429)
        return { out, result: { status: 'error', detail: d, error: last } };
    } catch (e) {
      last = ctl.signal.aborted
        ? `no answer in ${LIMITS.timeoutMs / 1000} s`
        : String((e as Error).message ?? e);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    out: { status: '0', ok: 'false', body: '' },
    result: { status: 'error', detail, error: last },
  };
}

const MATCH = new vm.Script('re.test(s)');
/** How long one pattern may take on one value. A pattern that backtracks without end would otherwise stop the server. */
export const MATCH_MS = 50;

/** Whether the pattern matches, or null when it is not a pattern or takes too long. */
export function safeMatch(pattern: string, value: string): boolean | null {
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'i');
  } catch {
    return null;
  }
  try {
    return (
      MATCH.runInContext(vm.createContext({ re, s: value.slice(0, 2000) }), {
        timeout: MATCH_MS,
      }) === true
    );
  } catch {
    return null; // timed out
  }
}

export function compare(op: string, left: string, right: string): boolean {
  switch (op) {
    case 'eq':
      return left === right;
    case 'ne':
      return left !== right;
    case 'contains':
      return left.toLowerCase().includes(right.toLowerCase());
    case 'matches':
      return safeMatch(right, left) === true;
    case 'empty':
      return left.trim() === '';
    case 'notempty':
      return left.trim() !== '';
    case 'gt':
      return Number(left) > Number(right);
    case 'lt':
      return Number(left) < Number(right);
  }
  return false;
}

async function step(
  deps: Sender,
  node: WfNode,
  run: RunRow,
  dry: boolean,
): Promise<{ branch: string; result: StepResult; wait?: number }> {
  const t0 = Date.now();
  const fields = run.context;
  const done = (
    branch: string,
    r: Omit<StepResult, 'id' | 'name' | 'type' | 'at' | 'ms'>,
    wait?: number,
  ) => ({
    branch,
    wait,
    result: {
      id: node.id,
      name: node.name,
      type: node.type,
      at: new Date(t0).toISOString(),
      ms: Date.now() - t0,
      ...r,
    },
  });
  try {
    if (node.type === 'trigger')
      return done('ok', { status: 'ok', detail: { alert: fields.state, check: fields.check } });
    if (node.type === 'request' || node.type === 'lookup') {
      const { out, result } = await request(deps, node, fields, dry);
      const p = slug(node.name);
      for (const [k, v] of Object.entries(out)) fields[`${p}_${k}`] = v;
      return done(result.status === 'error' ? 'error' : 'ok', result);
    }
    if (node.type === 'condition') {
      const c = node.config;
      const left = render(str(c.left), fields);
      // in a pattern, the fields filled in are matched as written: an error message cannot become part of the pattern
      const right = render(str(c.right), fields, { mode: c.op === 'matches' ? 'regex' : 'text' });
      const yes = compare(str(c.op), left, right);
      return done(yes ? 'yes' : 'no', {
        status: 'ok',
        detail: { left: left.slice(0, 500), op: c.op, right: right.slice(0, 500), result: yes },
      });
    }
    if (node.type === 'wait') {
      const s = Math.min(LIMITS.waitSeconds, Math.max(1, Number(node.config.seconds)));
      return done(
        'ok',
        {
          status: dry ? 'skipped' : 'ok',
          detail: { seconds: s, stop_if_recovered: !!node.config.stop_if_recovered },
        },
        dry ? undefined : s,
      );
    }
    if (node.type === 'ai') {
      const prompt = render(str(node.config.prompt), fields);
      const system = node.config.system ? render(str(node.config.system), fields) : undefined;
      if (dry) {
        fields[`${slug(node.name)}_text`] = '(the answer)';
        markModelOutput(fields, `${slug(node.name)}_text`);
        return done('ok', {
          status: 'skipped',
          detail: { dry_run: true, system, prompt: redact(prompt).slice(0, LIMITS.bodyKept) },
        });
      }
      const answer = await ask(deps, run.org_id, prompt, system);
      fields[`${slug(node.name)}_text`] = answer;
      markModelOutput(fields, `${slug(node.name)}_text`);
      return done('ok', {
        status: 'ok',
        detail: {
          prompt: redact(prompt).slice(0, LIMITS.bodyKept),
          answer: answer.slice(0, LIMITS.bodyKept),
        },
      });
    }
    // notify
    const { rows } = await deps.db.query(
      'SELECT kind, url, sign_secret, settings FROM alert_channels WHERE id = $1 AND org_id = $2 AND enabled',
      [str(node.config.channel_id), run.org_id],
    );
    if (!rows[0])
      return done('error', {
        status: 'error',
        detail: {},
        error: 'that channel is gone or switched off',
      });
    const message = node.config.message
      ? render(str(node.config.message), fields).slice(0, 2000)
      : fields.message;
    if (dry) return done('ok', { status: 'skipped', detail: { dry_run: true, message } });
    const ev: AlertEvent = {
      state: fields.state === 'ok' ? 'ok' : 'firing',
      rule: fields.rule,
      check: fields.check,
      agent: fields.agent,
      message,
      run: fields.link || undefined,
      severity: fields.severity,
      fields: { ...fields, message },
    };
    const ch: Channel = { ...(rows[0] as Omit<Channel, 'org_id'>), org_id: run.org_id };
    const r = await deliver(deps.db, deps.cfg, deps.fetch ?? outboundFetch, deps.mail, ch, ev);
    return done(r.delivered ? 'ok' : 'error', {
      status: r.delivered ? 'ok' : 'error',
      detail: { message },
      error: r.error ?? undefined,
    });
  } catch (e) {
    return done(BRANCHES[node.type].includes('error') ? 'error' : 'ok', {
      status: 'error',
      detail: {},
      error: String((e as Error).message ?? e),
    });
  }
}

const next = (g: Graph, node: WfNode, branch: string): string[] =>
  g.edges
    .filter((e) => e.from === node.id && (e.branch ?? defaultBranch(node.type)) === branch)
    .map((e) => e.to);

/** A run that is going pushes its `resume_at` this far ahead with every step. When it is past, whoever was running it has stopped. */
const ALIVE = "interval '10 minutes'";

/**
 * Runs a workflow from where it is (the start, or after a wait) until it ends or reaches a wait. A step that fails sends the run down its
 * "error" connection if it has one; a run in which a step failed and nothing handled it is recorded as failed.
 */
export async function execute(
  deps: Sender,
  runId: string,
  opts: { dry?: boolean } = {},
): Promise<void> {
  const { db } = deps;
  const { rows } = await db.query(
    `SELECT r.id, r.workflow_id, r.org_id, r.trigger, r.queue, r.context, r.steps, w.graph
       FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id WHERE r.id = $1`,
    [runId],
  );
  if (!rows[0]) return;
  const run = rows[0] as RunRow & { graph: Graph };
  const g = run.graph;
  const dry = !!opts.dry || run.trigger === 'test';
  let queue = [...run.queue];
  let failedUnhandled = false;
  let guard = run.steps.length;
  const keep = (set: string, more: unknown[] = []) =>
    db.query(
      `UPDATE workflow_runs SET queue = $2, context = $3, steps = $4, ${set} WHERE id = $1`,
      [run.id, JSON.stringify(queue), jsonText(run.context), jsonText(run.steps), ...more],
    );
  while (queue.length) {
    const id = queue.shift()!;
    const node = g.nodes.find((n) => n.id === id);
    if (!node) continue;
    if (++guard > LIMITS.steps) {
      run.steps.push({
        id: node.id,
        name: node.name,
        type: node.type,
        status: 'error',
        ms: 0,
        at: new Date().toISOString(),
        detail: {},
        error: `a run stops after ${LIMITS.steps} steps`,
      });
      failedUnhandled = true;
      queue = [];
      break;
    }
    const { branch, result, wait } = await step(deps, node, run, dry);
    run.steps.push(result);
    // a test run shows every way a condition can go
    const to =
      dry && node.type === 'condition'
        ? [...next(g, node, 'yes'), ...next(g, node, 'no')]
        : next(g, node, branch);
    if (result.status === 'error' && !to.length) failedUnhandled = true;
    queue.push(...to);
    if (wait) {
      // a wait that stops at recovery is remembered on the run, and checked when it resumes
      run.context = { ...run.context, _stop: node.config.stop_if_recovered ? '1' : '' };
      await keep(`status = 'waiting', resume_at = now() + make_interval(secs => $5)`, [wait]);
      return;
    }
    if (queue.length) await keep(`resume_at = now() + ${ALIVE}`);
  }
  await keep(`status = $5, finished_at = now(), resume_at = NULL`, [
    failedUnhandled ? 'failed' : 'done',
  ]);
}

export interface Trigger {
  orgId: string;
  ruleId: string;
  checkId: string;
  agentId: string;
  tags: string[];
  checkType: string;
  state: 'firing' | 'ok';
  fields: Fields;
}

/**
 * Queues a run of every enabled workflow whose scope fits this alert, and returns their ids for `runWorkflows`. To be called in the
 * transaction that tells people of the alert, so that neither happens without the other. A workflow already running for the same alert is
 * not started again.
 */
export async function queueWorkflows(client: Pick<Db, 'query'>, t: Trigger): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO workflow_runs (workflow_id, org_id, alert_key, trigger, status, resume_at, queue, context)
     SELECT w.id, w.org_id, $7, $2, 'waiting', now(), jsonb_build_array(n.node->>'id'), $8
       FROM workflows w CROSS JOIN LATERAL (
              SELECT node FROM jsonb_array_elements(w.graph->'nodes') AS node WHERE node->>'type' = 'trigger' LIMIT 1) n
      WHERE w.enabled AND w.org_id = $1 AND (w.on_state = 'both' OR w.on_state = $2)
        AND (w.rule_id IS NULL OR w.rule_id = $3) AND (w.check_id IS NULL OR w.check_id = $4)
        AND (w.tag IS NULL OR w.tag = ANY($5)) AND (w.check_type IS NULL OR w.check_type = $6)
     ON CONFLICT (workflow_id, alert_key) WHERE trigger <> 'test' AND status IN ('running', 'waiting') DO NOTHING RETURNING id`,
    [
      t.orgId,
      t.state,
      t.ruleId,
      t.checkId,
      t.tags,
      t.checkType,
      `${t.ruleId}:${t.checkId}:${t.agentId}:${t.state}`,
      jsonText({
        ...t.fields,
        _org: t.orgId,
        _rule: t.ruleId,
        _check: t.checkId,
        _agent: t.agentId,
      }),
    ],
  );
  return rows.map((r) => r.id);
}

/** Workflows running at the same time: for one team, and altogether. Each spends its time waiting for other services. */
const PER_TEAM = 5;
const OVERALL = 20;
type Due = { deps: Sender; id: string };
/** What runs them, and the runs it has been asked for and is not done with. */
const runners = new WeakMap<Db, { runner: Coalescer<Due, void>; asked: Set<string> }>();

/** Runs workflows that have been queued, or whose wait is over, without waiting for them. Each is taken once, whoever asks for it. */
export function runWorkflows(deps: Sender, orgId: string, ids: string[]): void {
  let r = runners.get(deps.db);
  if (!r) {
    const runner = new Coalescer<Due, void>(
      async (org, [due]) => {
        await asTeam(org, () => takeUp(due.deps, due.id));
        return [undefined];
      },
      { perKey: PER_TEAM, overall: OVERALL, maxItems: 1 },
    );
    r = { runner, asked: new Set() };
    runners.set(deps.db, r);
  }
  const { runner, asked } = r;
  for (const id of ids) {
    if (asked.has(id)) continue;
    asked.add(id);
    inBackground(
      'a workflow',
      runner.add(orgId, { deps, id }).finally(() => asked.delete(id)),
    );
  }
}

/** Goes on with a run that is due, unless somebody else has taken it or the alert it waited for has recovered. */
async function takeUp(deps: Sender, id: string): Promise<void> {
  const { db } = deps;
  const run = (
    await db.query<{
      context: Fields & { _stop?: string; _rule?: string; _check?: string; _agent?: string };
    }>(
      `UPDATE workflow_runs SET status = 'running', resume_at = now() + ${ALIVE} WHERE id = $1 AND status = 'waiting' AND resume_at <= now() RETURNING context`,
      [id],
    )
  ).rows[0];
  if (!run) return;
  const { _stop, _rule, _check, _agent } = run.context;
  if (_stop && _rule && _check && _agent) {
    const s = await db.query(
      `SELECT state FROM alert_state WHERE rule_id = $1 AND check_id = $2 AND agent_id = $3`,
      [_rule, _check, _agent],
    );
    if (s.rows[0]?.state !== 'firing') {
      const recovered: StepResult = {
        id: 'recovered',
        name: 'Stopped',
        type: 'wait',
        status: 'ok',
        ms: 0,
        at: new Date().toISOString(),
        detail: { reason: 'the alert recovered while waiting' },
      };
      await db.query(
        `UPDATE workflow_runs SET status = 'done', finished_at = now(), resume_at = NULL, queue = '[]', steps = steps || $2::jsonb WHERE id = $1`,
        [id, JSON.stringify([recovered])],
      );
      return;
    }
  }
  await execute(deps, id);
}

/** A run with sample data, for trying a workflow on the canvas: nothing is sent, and each step shows what it would have sent. */
export async function testWorkflow(
  deps: Sender,
  workflowId: string,
  orgId: string,
  state: 'firing' | 'ok' = 'firing',
): Promise<string | null> {
  const { rows } = await deps.db.query(
    'SELECT graph FROM workflows WHERE id = $1 AND org_id = $2',
    [workflowId, orgId],
  );
  const trig = (rows[0]?.graph as Graph | undefined)?.nodes.find((n) => n.type === 'trigger');
  if (!trig) return null;
  const ins = await deps.db.query(
    `INSERT INTO workflow_runs (workflow_id, org_id, alert_key, trigger, queue, context) VALUES ($1, $2, 'test', 'test', $3, $4) RETURNING id`,
    [
      workflowId,
      orgId,
      JSON.stringify([trig.id]),
      JSON.stringify({ ...SAMPLE[state], _org: orgId, _rule: '', _check: '', _agent: '' }),
    ],
  );
  await execute(deps, ins.rows[0].id, { dry: true });
  return ins.rows[0].id as string;
}

/** Resumes runs whose wait is over, and ends runs that a stopped server left half way. Called every few seconds by the leader. */
export async function workflowTick(deps: Sender): Promise<number> {
  const { db } = deps;
  await db.query(
    `UPDATE workflow_runs SET status = 'failed', finished_at = now(), resume_at = NULL,
            steps = steps || jsonb_build_array(jsonb_build_object('id', 'stalled', 'name', 'Stopped', 'type', 'wait', 'status', 'error', 'ms', 0, 'at', now(), 'detail', '{}'::jsonb, 'error', 'the server restarted while this step was running'))
      WHERE status = 'running' AND trigger <> 'test' AND COALESCE(resume_at, started_at + ${ALIVE}) < now()`,
  );
  const { rows } = await db.query<{ id: string; org_id: string }>(
    `SELECT id, org_id FROM workflow_runs WHERE status = 'waiting' AND resume_at <= now() ORDER BY resume_at LIMIT 200`,
  );
  for (const r of rows) runWorkflows(deps, r.org_id, [r.id]);
  return rows.length;
}
