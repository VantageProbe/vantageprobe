/**
 * Two runs side by side: a failed run and the last one that passed (or any two runs of a check). What answered, how, along which path,
 * how long each step took, what the server sent back and what changed in the check or around it in between, each difference marked, so
 * "what changed?" is answered on one page instead of by opening two runs and comparing them by eye.
 */
import type { User } from './auth';
import type { Db } from './db';
import type { HopRow, RunRow } from './dbtypes';
import { head } from './pages.kit';
import { fmtMs, html, layout, raw, type Raw, when } from './views';

type Json = Record<string, unknown>;

export interface FactDiff {
  label: string;
  a: string;
  b: string;
  changed: boolean;
  /** how much it matters when it changed: 3 the answer itself, 2 where it came from, 1 a detail */
  weight: number;
  /** for numbers: the failed (a) run's value against the good (b) one's, when both are numbers */
  delta?: number;
}
export interface StepDiff {
  step: string;
  a: number | null;
  b: number | null;
  /** slower, faster, missing (the run did not get there), new (only in the run looked at), same */
  kind: 'slower' | 'faster' | 'missing' | 'new' | 'same';
}
export interface HeaderDiff {
  name: string;
  a: string | null;
  b: string | null;
}
export interface PathDiff {
  same: boolean;
  /** the first hop whose router differs, 1-based; null when the paths are the same or one is missing */
  firstDiff: number | null;
  hopsA: number;
  hopsB: number;
  lossA: number | null;
  lossB: number | null;
  rows: {
    hop: number;
    a: string;
    b: string;
    lossA: number | null;
    lossB: number | null;
    differs: boolean;
  }[];
}
export interface RunDiff {
  facts: FactDiff[];
  steps: StepDiff[];
  headers: HeaderDiff[];
  path: PathDiff | null;
  other: { key: string; a: string; b: string }[];
  summary: string[];
}

const str = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.map(str).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// headers that change on every answer, whatever happened: a difference in them says nothing
const VOLATILE_HEADERS = new Set([
  'date',
  'age',
  'expires',
  'set-cookie',
  'x-request-id',
  'x-correlation-id',
  'request-id',
  'x-amzn-requestid',
  'x-amz-request-id',
  'x-amz-cf-id',
  'x-amz-id-2',
  'cf-ray',
  'traceparent',
  'tracestate',
  'x-trace-id',
  'x-b3-traceid',
  'x-runtime',
  'x-served-by',
  'x-timer',
  'report-to',
  'nel',
  'server-timing',
  'x-cache-hits',
]);

// keys of the run's data that the facts already show, or that are times (which the steps show), or too big to compare as text
const SHOWN = new Set([
  'status_code',
  'status_text',
  'failed_phase',
  'remote_addr',
  'proxy_addr',
  'proto',
  'tls',
  'final_url',
  'redirects',
  'bytes',
  'wire_bytes',
  'ttfb_ms',
  'answers',
  'request',
  'response',
  'url',
  'hops',
  'multipath',
  'api_steps',
  'console',
  'content',
  'timings',
  'phases',
  'send_ms',
  'throughput_mbs',
  'tcp',
  'probe',
  'trace_id',
  'path',
  'path_note',
  'path_target',
  'selectors',
  'locator_fallbacks',
  'groups',
]);

function flatten(o: unknown, prefix = '', out: Record<string, string> = {}, depth = 0) {
  if (o === null || o === undefined) return out;
  if (typeof o !== 'object' || Array.isArray(o) || depth >= 3) {
    const s = str(o);
    if (s.length <= 200) out[prefix] = s;
    return out;
  }
  for (const [k, v] of Object.entries(o as Json)) {
    if (!prefix && SHOWN.has(k)) continue;
    if (/(_ms|_at|^ts|time|duration|elapsed|latency)$/i.test(k)) continue; // timings are compared as steps
    flatten(v, prefix ? `${prefix}.${k}` : k, out, depth + 1);
  }
  return out;
}

/** What is known of the way to the site or to the proxy only when it was measured: a run without it says nothing about it. */
const WAY = /^(hop_count|destination_reached|mtu|proxy\.(sent|received|loss_pct|path_note))/;

function headersOf(d: Json): Record<string, string> {
  const h = ((d.response as Json | undefined)?.headers ?? {}) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = str(v);
  return out;
}

/** The differences between run `a` (the one looked at, usually the failed one) and `b` (the one it is compared with). */
export function diffRuns(
  a: Pick<
    RunRow,
    | 'status'
    | 'error'
    | 'duration_ms'
    | 'agent_id'
    | 'check_version'
    | 'request_count'
    | 'failed_requests'
    | 'console_errors'
    | 'page_errors'
    | 'path_sig'
    | 'dest_loss_pct'
    | 'extra'
  >,
  b: Pick<
    RunRow,
    | 'status'
    | 'error'
    | 'duration_ms'
    | 'agent_id'
    | 'check_version'
    | 'request_count'
    | 'failed_requests'
    | 'console_errors'
    | 'page_errors'
    | 'path_sig'
    | 'dest_loss_pct'
    | 'extra'
  >,
  stepsA: { step: string; ms: number }[],
  stepsB: { step: string; ms: number }[],
  hopsA: Pick<HopRow, 'hop' | 'ip' | 'rdns' | 'loss_pct'>[],
  hopsB: Pick<HopRow, 'hop' | 'ip' | 'rdns' | 'loss_pct'>[],
): RunDiff {
  const da = ((a.extra as Json | null)?.data ?? {}) as Json;
  const db = ((b.extra as Json | null)?.data ?? {}) as Json;
  const tlsA = (da.tls ?? {}) as Json;
  const tlsB = (db.tls ?? {}) as Json;
  const facts: FactDiff[] = [];
  const fact = (
    label: string,
    va: unknown,
    vb: unknown,
    weight: number,
    numeric = false,
    said = true,
  ) => {
    const sa = str(va),
      sb = str(vb);
    if (!sa && !sb) return;
    const na = num(va),
      nb = num(vb);
    let changed = sa !== sb;
    // numbers differ on every run: only a clear change counts
    if (numeric && na !== null && nb !== null)
      changed =
        Math.abs(na - nb) >
        Math.max(nb * 0.25, label.includes('ms') || label.includes('time') ? 100 : 0);
    facts.push({
      label,
      a: sa,
      b: sb,
      changed: changed && said,
      weight,
      ...(numeric && na !== null && nb !== null ? { delta: na - nb } : {}),
    });
  };
  fact('Result', a.status, b.status, 3);
  fact('Error', a.error, b.error, 3);
  fact('Status', da.status_text ?? da.status_code, db.status_text ?? db.status_code, 3);
  fact('Stopped in', da.failed_phase, db.failed_phase, 3);
  fact('Check version', a.check_version, b.check_version, 3);
  fact('Agent', a.agent_id, b.agent_id, 2);
  fact('Answered by', da.remote_addr, db.remote_addr, 2);
  fact('Through the proxy', da.proxy_addr, db.proxy_addr, 2);
  fact('Name resolved to', da.answers, db.answers, 2);
  fact('Protocol', da.proto, db.proto, 1);
  fact('TLS', tlsA.version, tlsB.version, 1);
  fact(
    'Certificate',
    [tlsA.subject, tlsA.issuer && `issued by ${tlsA.issuer}`].filter(Boolean).join(' '),
    [tlsB.subject, tlsB.issuer && `issued by ${tlsB.issuer}`].filter(Boolean).join(' '),
    2,
  );
  fact(
    'Certificate valid until',
    str(tlsA.not_after).slice(0, 10),
    str(tlsB.not_after).slice(0, 10),
    2,
  );
  fact('Final address', da.final_url, db.final_url, 2);
  fact(
    'Redirects',
    (da.redirects as Json | undefined)?.count,
    (db.redirects as Json | undefined)?.count,
    1,
  );
  fact(
    'Response size (bytes)',
    (da.response as Json | undefined)?.body_bytes ?? da.bytes,
    (db.response as Json | undefined)?.body_bytes ?? db.bytes,
    1,
    true,
  );
  fact('Time to first byte (ms)', da.ttfb_ms, db.ttfb_ms, 1, true);
  fact('Total time (ms)', a.duration_ms, b.duration_ms, 1, true);
  fact('Requests', a.request_count, b.request_count, 1, true);
  fact('Failed requests', a.failed_requests, b.failed_requests, 2);
  fact('Console errors', a.console_errors, b.console_errors, 2);
  fact('Page errors', a.page_errors, b.page_errors, 2);
  // a run without a network path (still to come, or it could not be measured) says nothing about the loss
  const lost = a.dest_loss_pct !== null && a.dest_loss_pct !== (b.dest_loss_pct ?? 0);
  fact('Loss at the destination (%)', a.dest_loss_pct, b.dest_loss_pct, 2, false, lost);

  // steps: in the order the good run had them, then any only the other run has
  const ma = new Map(
    stepsA.filter((s) => s.step.toUpperCase() !== 'TOTAL').map((s) => [s.step, Number(s.ms)]),
  );
  const mb = new Map(
    stepsB.filter((s) => s.step.toUpperCase() !== 'TOTAL').map((s) => [s.step, Number(s.ms)]),
  );
  const names = [...mb.keys(), ...[...ma.keys()].filter((k) => !mb.has(k))];
  const steps: StepDiff[] = names.map((step) => {
    const va = ma.has(step) ? (ma.get(step) as number) : null;
    const vb = mb.has(step) ? (mb.get(step) as number) : null;
    const kind: StepDiff['kind'] =
      va === null
        ? 'missing'
        : vb === null
          ? 'new'
          : va - vb > Math.max(100, vb * 0.5)
            ? 'slower'
            : vb - va > Math.max(100, vb * 0.5)
              ? 'faster'
              : 'same';
    return { step, a: va, b: vb, kind };
  });

  // response headers that changed, without those that change on every answer
  const ha = headersOf(da),
    hb = headersOf(db);
  const headers: HeaderDiff[] = [...new Set([...Object.keys(hb), ...Object.keys(ha)])]
    .filter((k) => !VOLATILE_HEADERS.has(k) && ha[k] !== hb[k])
    .sort()
    .map((name) => ({ name, a: ha[name] ?? null, b: hb[name] ?? null }));

  // the path, router by router, when both runs have one
  let path: PathDiff | null = null;
  if (hopsA.length && hopsB.length) {
    const byA = new Map(hopsA.map((h) => [h.hop, h]));
    const byB = new Map(hopsB.map((h) => [h.hop, h]));
    const last = Math.max(0, ...hopsA.map((h) => h.hop), ...hopsB.map((h) => h.hop));
    const label = (h?: Pick<HopRow, 'ip' | 'rdns'>) => (h ? h.rdns || h.ip || '*' : '');
    const rows: PathDiff['rows'] = [];
    let firstDiff: number | null = null;
    for (let i = 1; i <= last; i++) {
      const x = byA.get(i),
        y = byB.get(i);
      // a router that did not answer in one run is not a different router
      const differs = !!x && !!y && !!x.ip && !!y.ip && x.ip !== y.ip;
      if (differs && firstDiff === null) firstDiff = i;
      rows.push({
        hop: i,
        a: label(x),
        b: label(y),
        lossA: x?.loss_pct ?? null,
        lossB: y?.loss_pct ?? null,
        differs: differs || !x !== !y,
      });
    }
    path = {
      same: firstDiff === null && hopsA.length === hopsB.length,
      firstDiff,
      hopsA: hopsA.length,
      hopsB: hopsB.length,
      lossA: a.dest_loss_pct ?? null,
      lossB: b.dest_loss_pct ?? null,
      rows,
    };
  }

  // anything else the check type reports (a DNS answer, a server version, a reply), compared as text
  const fa = flatten(da),
    fb = flatten(db);
  const other = [...new Set([...Object.keys(fb), ...Object.keys(fa)])]
    .filter((k) => (fa[k] ?? '') !== (fb[k] ?? '') && !(WAY.test(k) && !(k in fa && k in fb)))
    .sort()
    .slice(0, 40)
    .map((key) => ({ key, a: fa[key] ?? '', b: fb[key] ?? '' }));

  // the sentence on top: the differences that matter most, in plain words
  const summary: string[] = [];
  for (const f of facts.filter(
    (x) => x.changed && x.weight >= 2 && x.label !== 'Result' && x.label !== 'Error',
  ))
    summary.push(`${f.label.toLowerCase()} ${f.b || 'none'} → ${f.a || 'none'}`);
  const slow = steps.filter((s) => s.kind === 'slower').sort((x, y) => y.a! - y.b! - (x.a! - x.b!));
  for (const s of slow.slice(0, 2)) summary.push(`step "${s.step}" ${fmtMs(s.a! - s.b!)} slower`);
  const missing = steps.filter((s) => s.kind === 'missing');
  if (
    missing.length &&
    missing.length === steps.filter((s) => s.b !== null).length &&
    !steps.some((s) => s.a !== null)
  )
    summary.push(
      `finished none of the ${missing.length} step${missing.length === 1 ? '' : 's'} the last good run went through`,
    );
  else if (missing.length)
    summary.push(
      `stopped before "${missing[0].step}"${missing.length > 1 ? ` (and ${missing.length - 1} more step${missing.length > 2 ? 's' : ''} after it)` : ''}`,
    );
  if (path && path.firstDiff !== null) summary.push(`the route changed from hop ${path.firstDiff}`);
  if (headers.length)
    summary.push(`${headers.length} response header${headers.length === 1 ? '' : 's'} changed`);
  return { facts, steps, headers, path, other, summary };
}

/** The run to compare with: the last run of the same check from the same agent that passed before it, or from any agent when that has none. */
export async function baselineFor(db: Db, run: RunRow): Promise<RunRow | undefined> {
  if (!run.check_id) return undefined;
  const q = (sameAgent: boolean) =>
    db.query<RunRow>(
      `SELECT * FROM runs WHERE check_id = $1 AND org_id = $2 AND status = 'passed' AND uid <> $3 AND ts < $4 AND NOT maintenance
        ${sameAgent ? 'AND agent_uuid IS NOT DISTINCT FROM $5' : ''} AND ts > $4::timestamptz - interval '90 days'
       ORDER BY ts DESC LIMIT 1`,
      sameAgent
        ? [run.check_id, run.org_id, run.uid, run.ts, run.agent_uuid]
        : [run.check_id, run.org_id, run.uid, run.ts],
    );
  return (await q(true)).rows[0] ?? (await q(false)).rows[0];
}

/** One of the runs this run can be set against, offered on the compare page as a choice of its own. */
export interface ComparePreset {
  key: string;
  label: string;
  /** what this run is, for the heading over its column */
  role: string;
  hint: string;
  uid: string;
}

/**
 * The runs worth setting a run against, each found for the person: the last good run, a typical run of the same agent
 * (the one closest to its median over the day before), the same moment on each other agent, and the same agent a day and
 * a week earlier. A choice with no run behind it is left out.
 */
export async function comparePresets(db: Db, run: RunRow): Promise<ComparePreset[]> {
  if (!run.check_id) return [];
  const base = [run.check_id, run.org_id, run.uid, run.ts, run.agent_uuid];
  const near = (ago: string) =>
    db.query<{ uid: string }>(
      `SELECT uid FROM runs WHERE check_id = $1 AND org_id = $2 AND uid <> $3 AND agent_uuid IS NOT DISTINCT FROM $5
          AND ts BETWEEN $4::timestamptz - interval '${ago}' - interval '1 hour' AND $4::timestamptz - interval '${ago}' + interval '1 hour'
        ORDER BY abs(extract(epoch FROM ts - ($4::timestamptz - interval '${ago}'))) LIMIT 1`,
      base,
    );
  const [good, typical, others, day, week] = await Promise.all([
    baselineFor(db, run),
    db.query<{ uid: string; med: number; n: string }>(
      `WITH w AS (SELECT uid, duration_ms FROM runs WHERE check_id = $1 AND org_id = $2 AND uid <> $3
            AND agent_uuid IS NOT DISTINCT FROM $5 AND status = 'passed' AND NOT maintenance AND duration_ms IS NOT NULL
            AND ts < $4 AND ts > $4::timestamptz - interval '24 hours'),
         m AS (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS med, count(*) AS n FROM w)
       SELECT w.uid, m.med, m.n FROM w, m ORDER BY abs(w.duration_ms - m.med) LIMIT 1`,
      base,
    ),
    db.query<{ uid: string; agent_id: string | null }>(
      `SELECT * FROM (SELECT DISTINCT ON (agent_uuid) uid, agent_id, ts FROM runs
          WHERE check_id = $1 AND org_id = $2 AND uid <> $3 AND agent_uuid IS DISTINCT FROM $5
            AND ts BETWEEN $4::timestamptz - interval '1 hour' AND $4::timestamptz + interval '1 hour'
          ORDER BY agent_uuid, abs(extract(epoch FROM ts - $4::timestamptz))) x ORDER BY agent_id LIMIT 8`,
      base,
    ),
    near('1 day'),
    near('7 days'),
  ]);
  const out: ComparePreset[] = [];
  const own = run.agent_id ?? 'this agent';
  if (good)
    out.push({
      key: 'good',
      label: 'Last good run',
      role: 'Last good run',
      hint: 'The last run before this one that passed, on the same agent when it has one',
      uid: good.uid,
    });
  const t = typical.rows[0];
  if (t)
    out.push({
      key: 'typical',
      label: `A typical run on ${own}`,
      role: 'A typical run',
      hint: `The run closest to the median time of ${own}'s ${Number(t.n)} passing run${Number(t.n) === 1 ? '' : 's'} in the 24 hours before (${fmtMs(Number(t.med))})`,
      uid: t.uid,
    });
  for (const o of others.rows)
    out.push({
      key: `agent:${o.agent_id ?? ''}`,
      label: `Same time on ${o.agent_id ?? 'another agent'}`,
      role: `Same time on ${o.agent_id ?? 'another agent'}`,
      hint: `The run of ${o.agent_id ?? 'that agent'} nearest to this one, to tell a problem at one place from a problem everywhere`,
      uid: o.uid,
    });
  if (day.rows[0])
    out.push({
      key: 'day',
      label: 'A day earlier',
      role: 'A day earlier',
      hint: `${own}'s run nearest to the same time the day before`,
      uid: day.rows[0].uid,
    });
  if (week.rows[0])
    out.push({
      key: 'week',
      label: 'A week earlier',
      role: 'A week earlier',
      hint: `${own}'s run nearest to the same time a week before`,
      uid: week.rows[0].uid,
    });
  return out;
}

/** The preset a run opens on: a failed run against the last good one; a run that passed against a typical run, since the last good run is usually the run just before it and alike. */
export function defaultPreset(
  run: Pick<RunRow, 'status'>,
  presets: ComparePreset[],
): ComparePreset | undefined {
  const by = (k: string) => presets.find((p) => p.key === k);
  return run.status === 'passed'
    ? (by('typical') ?? by('good') ?? presets[0])
    : (by('good') ?? presets[0]);
}

export interface CompareData {
  a: RunRow;
  b: RunRow;
  diff: RunDiff;
  checkName: string;
  shotsA: string[];
  shotsB: string[];
  versions: { version: number; created_by: string; created_at: Date; changes: unknown }[];
  events: { ts: Date; kind: string; title: string }[];
  recent: Pick<RunRow, 'uid' | 'ts' | 'status' | 'agent_id'>[];
  /** the ready-made choices, and which of them b is (none when a run was picked from the list) */
  presets: ComparePreset[];
  chosen: string | null;
}

const tone = (k: StepDiff['kind']) =>
  k === 'slower' || k === 'missing' ? 'bad' : k === 'faster' ? 'ok' : k === 'new' ? 'warn' : '';
const kindLabel: Record<StepDiff['kind'], string> = {
  slower: 'slower',
  faster: 'faster',
  missing: 'not reached',
  new: 'only in this run',
  same: '',
};
const runHead = (r: RunRow, label: string) =>
  html`<div class="cmp-run ${r.status === 'passed' ? 'ok' : 'bad'}"><span class="cmp-role">${label}</span>
    <b><span class="dot ${r.status === 'passed' ? 'ok' : 'bad'}"></span>${r.status === 'passed' ? 'Passed' : 'Failed'}</b>
    <span>${when(r.ts)}</span><span class="mut">${r.agent_id ?? ''}${r.check_version ? ` · check v${r.check_version}` : ''}</span>
    <a href="/runs/${encodeURIComponent(r.uid)}">Open this run</a></div>`;

function stepBars(steps: StepDiff[]): Raw {
  const max = Math.max(1, ...steps.map((s) => Math.max(s.a ?? 0, s.b ?? 0)));
  return html`<div class="cmp-steps">${steps.map(
    (s) => html`<div class="cmp-step ${s.kind}">
      <div class="cmp-sn" title="${s.step}">${s.step}</div>
      <div class="cmp-bars">
        <div class="cmp-bar b" style="width:${(((s.b ?? 0) / max) * 100).toFixed(1)}%"></div>
        <div class="cmp-bar a ${tone(s.kind)}" style="width:${(((s.a ?? 0) / max) * 100).toFixed(1)}%"></div>
      </div>
      <div class="cmp-sv"><span class="mut">${s.b === null ? '–' : fmtMs(s.b)}</span> → <b>${s.a === null ? '–' : fmtMs(s.a)}</b>${kindLabel[s.kind] ? html` <span class="chip ${tone(s.kind)}">${s.kind === 'slower' || s.kind === 'faster' ? `${s.kind === 'slower' ? '+' : '−'}${fmtMs(Math.abs((s.a ?? 0) - (s.b ?? 0)))} ` : ''}${kindLabel[s.kind]}</span>` : ''}</div>
    </div>`,
  )}</div>`;
}

export function comparePage(u: User, d: CompareData): string {
  const { a, b, diff } = d;
  const role = d.presets.find((p) => p.key === d.chosen)?.role ?? 'Compared with';
  const href = (k: string) =>
    `/runs/${encodeURIComponent(a.uid)}/compare?vs=${encodeURIComponent(k)}`;
  const dur = (() => {
    const x = Number(a.duration_ms),
      y = Number(b.duration_ms);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !x || !y) return '';
    const pct = Math.round((100 * (x - y)) / y);
    return `This run took ${fmtMs(x)}, ${pct === 0 ? 'the same as' : `${Math.abs(pct)}% ${pct > 0 ? 'slower than' : 'faster than'}`} ${role.charAt(0).toLowerCase()}${role.slice(1)} (${fmtMs(y)}).`;
  })();
  const changedFacts = diff.facts.filter((f) => f.changed);
  const sameFacts = diff.facts.filter((f) => !f.changed);
  const art = (uid: string, f: string) =>
    `/artifacts/${encodeURIComponent(uid)}/${f.split('/').map(encodeURIComponent).join('/')}`;
  const lastA = d.shotsA[d.shotsA.length - 1];
  const lastB = d.shotsB[d.shotsB.length - 1];
  return layout(
    `Compare runs · ${d.checkName}`,
    u,
    '/checks',
    html`
    ${head(
      'Compare two runs',
      html`<a href="/checks/${a.check_id}">${d.checkName}</a>`,
      html`<form class="inline cmp-pick" method="get" action="/runs/${encodeURIComponent(a.uid)}/compare"><label class="mut" for="cmpwith">Compare with</label>
        <select id="cmpwith" name="with" onchange="this.form.submit()">${d.recent.map(
          (r) =>
            html`<option value="${r.uid}" ${r.uid === b.uid ? raw('selected') : ''}>${r.status === 'passed' ? '✓' : '✗'} ${new Date(r.ts).toISOString().replace('T', ' ').slice(0, 19)} UTC · ${r.agent_id ?? ''}</option>`,
        )}</select><noscript><button>Compare</button></noscript></form>`,
    )}
    ${d.presets.length ? html`<nav class="cmp-presets" aria-label="What to compare this run with"><span class="mut">Compare with</span>${d.presets.map((p) => html`<a class="chip ${p.key === d.chosen ? 'on' : ''}" href="${href(p.key)}" title="${p.hint}" ${p.key === d.chosen ? raw('aria-current="true"') : ''}>${p.label}</a>`)}</nav>` : ''}
    <div class="cmp-heads">${runHead(a, 'This run')}<div class="cmp-vs">vs</div>${runHead(b, role)}</div>
    <div class="card cmp-summary ${diff.summary.length ? '' : 'quiet'}">
      <h3>${diff.summary.length ? 'What changed' : 'Nothing stands out'}</h3>
      ${diff.summary.length ? html`<ul>${diff.summary.map((s) => html`<li>${s}</li>`)}</ul>${dur ? html`<p class="mut">${dur}</p>` : ''}` : html`<p class="mut">The two runs went to the same place the same way. ${dur} ${a.status !== b.status ? 'The difference is in the answer itself: see the error below.' : ''}</p>`}
      ${
        d.versions.length || d.events.length
          ? html`<div class="cmp-between"><b>In between</b>
        <ul>${d.versions.map(
          (v) =>
            html`<li><span class="chip warn">check edited</span> v${v.version} by ${v.created_by}, ${when(v.created_at)}${
              Array.isArray(v.changes) && v.changes.length
                ? html` <span class="mut">(${(v.changes as { field?: string }[])
                    .map((c) => c.field)
                    .filter(Boolean)
                    .slice(0, 5)
                    .join(', ')})</span>`
                : ''
            }</li>`,
        )}
        ${d.events.map((e) => html`<li><span class="chip">${e.kind}</span> ${e.title}, ${when(e.ts)}</li>`)}</ul></div>`
          : ''
      }
    </div>

    ${a.error || b.error ? html`<div class="card cmp-errors"><h3>Errors</h3><div class="cmp-2"><div><span class="cmp-role">This run</span><pre class="mono">${a.error ?? '—'}</pre></div><div><span class="cmp-role">${role}</span><pre class="mono">${b.error ?? '—'}</pre></div></div></div>` : ''}

    ${
      diff.facts.length
        ? html`<div class="card"><h3>Facts <span class="mut">${changedFacts.length} of ${diff.facts.length} differ</span></h3>
      <table class="tight cmp-facts"><thead><tr><th></th><th>${role}</th><th>This run</th></tr></thead><tbody>
      ${[...changedFacts, ...sameFacts].map(
        (f) =>
          html`<tr class="${f.changed ? 'diff' : 'same'}"><th scope="row">${f.label}</th><td class="mono">${f.b || '—'}</td><td class="mono">${f.a || '—'}${f.changed && f.delta !== undefined ? html` <span class="chip ${f.delta > 0 ? 'bad' : 'ok'}">${f.delta > 0 ? '+' : ''}${Math.round(f.delta).toLocaleString('en-US')}</span>` : ''}</td></tr>`,
      )}</tbody></table></div>`
        : ''
    }

    ${diff.steps.length ? html`<div class="card"><h3>Steps <span class="mut">${diff.steps.filter((s) => s.kind !== 'same').length} differ · grey is ${role.toLowerCase()}, colour this run</span></h3>${stepBars(diff.steps)}</div>` : ''}

    ${
      lastA || lastB
        ? html`<div class="card"><h3>The page at the end</h3><div class="cmp-2 cmp-shots">
      <figure>${lastB ? html`<img loading="lazy" src="${art(b.uid, lastB)}" alt="Last screenshot of the run compared with">` : html`<div class="empty mut">No picture</div>`}<figcaption>${role}</figcaption></figure>
      <figure>${lastA ? html`<img loading="lazy" src="${art(a.uid, lastA)}" alt="Last screenshot of this run">` : html`<div class="empty mut">No picture</div>`}<figcaption>This run</figcaption></figure></div></div>`
        : ''
    }

    ${
      diff.path
        ? html`<div class="card"><h3>Network path <span class="mut">${diff.path.same ? 'the same route' : diff.path.firstDiff !== null ? `differs from hop ${diff.path.firstDiff}` : `${diff.path.hopsB} hops → ${diff.path.hopsA} hops`}</span></h3>
      <table class="tight cmp-path"><thead><tr><th>Hop</th><th>${role}</th><th>This run</th></tr></thead><tbody>
      ${diff.path.rows.map((r) => html`<tr class="${r.differs ? 'diff' : ''}"><td class="n">${r.hop}</td><td class="mono">${r.b || '—'}${r.lossB ? html` <span class="chip warn">${r.lossB}% loss</span>` : ''}</td><td class="mono">${r.a || '—'}${r.lossA ? html` <span class="chip ${r.lossA >= 50 ? 'bad' : 'warn'}">${r.lossA}% loss</span>` : ''}</td></tr>`)}
      </tbody></table></div>`
        : ''
    }

    ${
      diff.headers.length
        ? html`<div class="card"><h3>Response headers that changed <span class="mut">headers that change on every answer (date, request ids) are left out</span></h3>
      <table class="tight cmp-facts"><thead><tr><th>Header</th><th>${role}</th><th>This run</th></tr></thead><tbody>
      ${diff.headers.map((h) => html`<tr class="diff"><th scope="row" class="mono">${h.name}</th><td class="mono">${h.b ?? html`<span class="mut">absent</span>`}</td><td class="mono">${h.a ?? html`<span class="mut">absent</span>`}</td></tr>`)}
      </tbody></table></div>`
        : ''
    }

    ${
      diff.other.length
        ? html`<details class="card"><summary><b>Everything else the check reported that differs</b> <span class="mut">${diff.other.length}</span></summary>
      <table class="tight cmp-facts"><tbody>${diff.other.map((o) => html`<tr class="diff"><th scope="row" class="mono">${o.key}</th><td class="mono">${o.b || '—'}</td><td class="mono">${o.a || '—'}</td></tr>`)}</tbody></table></details>`
        : ''
    }
    `,
  );
}

/** No run to compare with: this check has not passed in the last 90 days (or the run picked is not one of its runs). */
export function compareNothingPage(u: User, a: RunRow, checkName: string): string {
  return layout(
    `Compare runs · ${checkName}`,
    u,
    '/checks',
    html`${head('Compare two runs', html`<a href="/checks/${a.check_id}">${checkName}</a>`)}
    <div class="card cmp-none"><h3>No good run to compare with</h3>
    <p class="mut">This check has not passed in the 90 days before this run, so there is nothing to set it against. Once it passes, the comparison shows what changed.</p>
    <p><a href="/runs/${encodeURIComponent(a.uid)}">Back to the run</a></p></div>`,
  );
}

export interface RequestLite {
  method: string | null;
  url: string | null;
  status: number | null;
}

const reqKey = (r: RequestLite): string => {
  let u = r.url ?? '';
  try {
    const x = new URL(u);
    u = x.origin + x.pathname; // a query string (ids, timestamps) differs on every run
  } catch {
    u = u.split(/[?#]/)[0];
  }
  return `${(r.method ?? 'GET').toUpperCase()} ${u}`;
};
const failing = (s: number | null) => s === null || s === 0 || s >= 400;

/**
 * The requests that fail in this run but worked in the last good one (or were not made then), as short lines. A page makes the same requests
 * every time, so these are the ones that explain a failure. Requests the failed run never got to make are not reported: it stopped early.
 */
export function diffRequests(failed: RequestLite[], good: RequestLite[], max = 3): string[] {
  const before = new Map<string, number | null>();
  for (const r of good)
    if (!before.has(reqKey(r)) || !failing(r.status)) before.set(reqKey(r), r.status);
  const seen = new Set<string>();
  const out: { key: string; line: string }[] = [];
  for (const r of failed) {
    if (!failing(r.status)) continue;
    const k = reqKey(r);
    if (seen.has(k)) continue;
    seen.add(k);
    if (before.has(k) && failing(before.get(k) ?? null)) continue; // it failed in the good run too: not what changed
    const was = before.has(k) ? `${before.get(k)}` : 'not made';
    out.push({
      key: k,
      line: `${k} answered ${r.status || 'with no response'} (last good run: ${was})`,
    });
  }
  const lines = out.slice(0, max).map((o) => o.line);
  if (out.length > max)
    lines.push(`and ${out.length - max} more requests that failed now and not before`);
  return lines;
}
