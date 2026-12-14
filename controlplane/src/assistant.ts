import type { Db } from './db';
import { isUuid } from './checkform';
import { chat, LIMITS, type AiDeps, type ChatMessage, type ToolDef } from './ai';

/**
 * The assistant answers questions about the team's checks. It does not see the database: it can call a few read-only questions (the tools
 * below), each limited to the asking user's team and capped in size, and it says which runs and checks its answer is based on so they can be opened.
 * Nothing here changes anything.
 */
export interface Source {
  label: string;
  url: string;
}

/** What the assistant is called in the interface. */
export const ASSISTANT_NAME = 'Argus';

const SYSTEM = `You are ${ASSISTANT_NAME}, the assistant inside VantageProbe, a synthetic monitoring tool. Answer questions about the user's checks, runs and alerts using only what the tools return. If the tools do not show it, say so; never guess numbers or causes. Be brief and concrete: name the check, the time, the error. Times are UTC. When you mention a run or a check, the tool results include its id so it can be linked.`;

const tool = (
  name: string,
  description: string,
  properties: Record<string, unknown> = {},
  required: string[] = [],
): ToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

export const TOOLS: ToolDef[] = [
  tool(
    'list_checks',
    'The team’s checks with their kind, tags and the latest result from each agent. Up to 50.',
    {
      tag: { type: 'string', description: 'only checks with this tag' },
      failing: { type: 'boolean', description: 'only checks whose latest result failed' },
    },
  ),
  tool(
    'check_summary',
    'How one check did over a period: runs, failures, availability, median and 95th percentile time, and its latest failures.',
    {
      check: { type: 'string', description: 'slug or id of the check' },
      hours: { type: 'number', description: 'how far back, 1 to 720 (default 24)' },
    },
    ['check'],
  ),
  tool(
    'recent_failures',
    'The most recent failed runs, newest first (up to 20), optionally for one check.',
    {
      hours: { type: 'number', description: 'how far back, 1 to 720 (default 24)' },
      check: { type: 'string', description: 'slug or id of one check' },
    },
  ),
  tool(
    'firing_alerts',
    'The alerts that are firing now, with the check, rule, severity and since when.',
  ),
  tool(
    'get_run',
    'One run: its status, error, time, agent and check.',
    { uid: { type: 'string', description: 'the run id, such as job-123' } },
    ['uid'],
  ),
];

const hoursOf = (v: unknown): number => Math.min(720, Math.max(1, Number(v) || 24));
const clip = (v: unknown, n = 300): string => String(v ?? '').slice(0, n);

async function checkOf(
  db: Db,
  org: string,
  ref: unknown,
): Promise<{ id: string; slug: string; name: string } | null> {
  const r = String(ref ?? '');
  const row = (
    await db.query(
      'SELECT id, slug, name FROM checks WHERE org_id = $1 AND (slug = $2 OR ($3 AND id = $2::uuid))',
      [org, r, isUuid(r)],
    )
  ).rows[0];
  return row ?? null;
}

/** Runs one tool for one team. Returns what the model sees and the pages it may link to. */
export async function runTool(
  db: Db,
  org: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ result: unknown; sources: Source[] }> {
  const sources: Source[] = [];
  const check = (c: { id: string; slug: string; name: string }) =>
    sources.push({ label: c.name, url: `/checks/${c.id}` });
  if (name === 'list_checks') {
    const rows = (
      await db.query(
        `SELECT c.id, c.slug, c.name, c.type, c.tags, c.enabled,
                (SELECT jsonb_agg(jsonb_build_object('agent', l.agent_name, 'status', l.status, 'ms', l.duration_ms, 'at', l.ts, 'error', left(l.error, 200)))
                   FROM run_latest l WHERE l.check_id = c.id) AS latest
           FROM checks c WHERE c.org_id = $1 AND ($2::text IS NULL OR $2 = ANY(c.tags))
            AND (NOT $3 OR EXISTS (SELECT 1 FROM run_latest l WHERE l.check_id = c.id AND l.status = 'failed'))
          ORDER BY c.name LIMIT 50`,
        [org, args.tag ? String(args.tag) : null, args.failing === true],
      )
    ).rows;
    for (const c of rows) check(c);
    return { result: rows, sources };
  }
  if (name === 'check_summary') {
    const c = await checkOf(db, org, args.check);
    if (!c) return { result: { error: 'no such check' }, sources };
    check(c);
    const h = hoursOf(args.hours);
    const s = (
      await db.query(
        `SELECT count(*)::int AS runs, count(*) FILTER (WHERE status = 'failed')::int AS failed,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p50,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p95
           FROM runs WHERE check_id = $1 AND org_id = $2 AND ts > now() - make_interval(hours => $3) AND NOT coalesce(manual, false)`,
        [c.id, org, h],
      )
    ).rows[0];
    const fails = (
      await db.query(
        `SELECT uid, ts, agent_id AS agent, left(error, 200) AS error FROM runs WHERE check_id = $1 AND org_id = $2 AND status = 'failed' AND ts > now() - make_interval(hours => $3) ORDER BY ts DESC LIMIT 5`,
        [c.id, org, h],
      )
    ).rows;
    for (const f of fails)
      sources.push({
        label: `${c.name} failure ${new Date(f.ts).toISOString().slice(0, 16)}`,
        url: `/runs/${f.uid}`,
      });
    return {
      result: {
        check: c.slug,
        hours: h,
        runs: s.runs,
        failed: s.failed,
        availability_pct: s.runs ? Math.round(((s.runs - s.failed) / s.runs) * 10000) / 100 : null,
        p50_ms: s.p50 === null ? null : Math.round(s.p50),
        p95_ms: s.p95 === null ? null : Math.round(s.p95),
        latest_failures: fails,
      },
      sources,
    };
  }
  if (name === 'recent_failures') {
    const c = args.check ? await checkOf(db, org, args.check) : null;
    if (args.check && !c) return { result: { error: 'no such check' }, sources };
    const rows = (
      await db.query(
        `SELECT r.uid, r.ts, ch.slug AS check, r.agent_id AS agent, left(r.error, 200) AS error
           FROM runs r JOIN checks ch ON ch.id = r.check_id
          WHERE r.org_id = $1 AND r.status = 'failed' AND r.ts > now() - make_interval(hours => $2) AND ($3::uuid IS NULL OR r.check_id = $3)
          ORDER BY r.ts DESC LIMIT 20`,
        [org, hoursOf(args.hours), c?.id ?? null],
      )
    ).rows;
    for (const r of rows)
      sources.push({
        label: `${r.check} ${new Date(r.ts).toISOString().slice(0, 16)}`,
        url: `/runs/${r.uid}`,
      });
    return { result: rows, sources };
  }
  if (name === 'firing_alerts') {
    const rows = (
      await db.query(
        `SELECT r.name AS rule, c.slug AS check, c.id AS check_id, r.severity, s.since, left(s.reading, 200) AS reading
           FROM alert_state s JOIN alert_rules r ON r.id = s.rule_id JOIN checks c ON c.id = s.check_id
          WHERE s.state = 'firing' AND c.org_id = $1 ORDER BY s.since LIMIT 30`,
        [org],
      )
    ).rows;
    for (const r of rows)
      sources.push({ label: `${r.rule}: ${r.check}`, url: `/checks/${r.check_id}` });
    return { result: rows, sources };
  }
  if (name === 'get_run') {
    const uid = clip(args.uid, 80);
    const r = (
      await db.query(
        `SELECT r.uid, r.ts, r.status, left(r.error, 300) AS error, r.duration_ms, r.agent_id AS agent, ch.slug AS check, ch.id AS check_id
           FROM runs r JOIN checks ch ON ch.id = r.check_id WHERE r.uid = $1 AND r.org_id = $2`,
        [uid, org],
      )
    ).rows[0];
    if (!r) return { result: { error: 'no such run' }, sources };
    sources.push({ label: `${r.check} run`, url: `/runs/${r.uid}` });
    return { result: r, sources };
  }
  return { result: { error: `unknown tool ${name}` }, sources };
}

/** What the person is looking at, from the address of the page they asked on: a check, or a run (and the check it belongs to). Team-scoped. */
export async function pageContext(db: Db, org: string, page: unknown): Promise<string> {
  let u: URL;
  try {
    u = new URL(String(page ?? ''), 'http://x');
  } catch {
    return '';
  }
  const lines: string[] = [];
  const run =
    /^\/runs\/(job-\d+)$/.exec(u.pathname)?.[1] ??
    (/^job-\d+$/.test(u.searchParams.get('run') ?? '') ? u.searchParams.get('run') : null);
  if (run) {
    const r = (
      await db.query(
        `SELECT r.uid, r.status, left(r.error, 300) AS error, r.ts, ch.name, ch.slug FROM runs r JOIN checks ch ON ch.id = r.check_id WHERE r.uid = $1 AND r.org_id = $2`,
        [run, org],
      )
    ).rows[0];
    if (r)
      lines.push(
        `They are looking at the run ${r.uid} of the check "${r.name}" (${r.slug}): ${r.status}${r.error ? `, error: ${r.error}` : ''}, at ${new Date(r.ts).toISOString()}.`,
      );
  }
  const cid = /^\/checks\/([0-9a-f-]{36})(\/|$)/.exec(u.pathname)?.[1];
  if (cid && !lines.length) {
    const c = (
      await db.query('SELECT name, slug FROM checks WHERE id = $1 AND org_id = $2', [cid, org])
    ).rows[0];
    if (c)
      lines.push(
        `They are looking at the page of the check "${c.name}" (${c.slug}). Questions like "this" or "it" are about that check.`,
      );
  }
  return lines.join(' ');
}

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
}

/** Answers the latest question given the conversation so far. The model may call tools up to five times before it must answer. */
export async function answer(
  deps: AiDeps,
  org: string,
  history: Turn[],
  where = '',
): Promise<{ answer: string; sources: Source[] }> {
  const messages: ChatMessage[] = [
    { role: 'system', content: where ? `${SYSTEM}\n${where}` : SYSTEM },
    ...history
      .slice(-10)
      .map((t): ChatMessage => ({ role: t.role, content: String(t.content ?? '').slice(0, 2000) })),
  ];
  const sources: Source[] = [];
  for (let round = 0; round < 6; round++) {
    const m = await chat(deps, org, messages, round < 5 ? TOOLS : undefined);
    if (!m.tool_calls?.length) {
      const seen = new Set<string>();
      return {
        answer: (m.content ?? '').trim().slice(0, LIMITS.answer) || 'I have no answer for that.',
        sources: sources.filter((s) => (seen.has(s.url) ? false : seen.add(s.url))).slice(0, 8),
      };
    }
    messages.push({ role: 'assistant', content: m.content ?? null, tool_calls: m.tool_calls });
    for (const call of m.tool_calls.slice(0, 4)) {
      let out: { result: unknown; sources: Source[] };
      try {
        out = await runTool(
          deps.db,
          org,
          call.function.name,
          JSON.parse(call.function.arguments || '{}'),
        );
      } catch (e) {
        out = { result: { error: String((e as Error).message ?? e) }, sources: [] };
      }
      sources.push(...out.sources);
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(out.result).slice(0, 6000),
      });
    }
  }
  return {
    answer: 'I could not finish looking that up. Try a narrower question.',
    sources: sources.slice(0, 8),
  };
}
