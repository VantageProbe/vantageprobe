import type { User } from './auth';
import { typeLabel } from './pages.kit';
import { binLabel } from './dashpages';
import { stepLabel } from './stepphases';
import { dot, esc, fmtMs, html, layout, type Num } from './views';
import type { CheckRow, RunRow } from './dbtypes';
import type { DashError, DashOrigin } from './dashpages';

/** The headline numbers for the window; maintenance runs are counted apart. */
export interface WindowKpi {
  runs: number;
  failed: number;
  avail: Num;
  p50: Num;
  p95: Num;
  maint: number;
}

/** A run in the window, with the name of its check. */
export type WindowRun = Pick<
  RunRow,
  | 'uid'
  | 'ts'
  | 'check_id'
  | 'test_id'
  | 'agent_id'
  | 'agent_site'
  | 'status'
  | 'duration_ms'
  | 'error'
  | 'dest_loss_pct'
  | 'retry'
  | 'maintenance'
> & { check_name: string | null };

/** One check across the window. */
export interface WindowCheckRow {
  check_id: string;
  name: string;
  type: string;
  runs: number;
  failed: number;
  p50: Num;
  max: Num;
}

/** One agent's runs of the selected check across the window. */
export interface WindowAgentRow {
  agent_id: string | null;
  agent_site: string | null;
  runs: number;
  failed: number;
  p50: Num;
  max: Num;
}

/** A step's average time in the window and in the day before it. */
export interface WindowStep {
  step: string;
  now_ms: Num;
  base_ms: Num;
}

/** An alert event that fell in the window. */
export interface WindowAlert {
  ts: Date;
  rule_name: string;
  check_slug: string;
  agent_name: string;
  state: string;
  message: string | null;
}

export interface WindowView {
  from: Date;
  to: Date;
  check: Pick<CheckRow, 'id' | 'name' | 'slug' | 'type' | 'interval_seconds'> | null; // selected check, if any
  kpi: WindowKpi;
  runs: WindowRun[];
  perCheck: WindowCheckRow[];
  perAgent: WindowAgentRow[];
  steps: WindowStep[];
  alerts: WindowAlert[];
  maint: { name: string }[];
  origins: DashOrigin[];
  errors: DashError[];
  truncated: boolean;
}

const pct = (n: unknown) =>
  n === null || n === undefined || !Number.isFinite(Number(n))
    ? '–'
    : `${Number(Number(n).toFixed(Number(n) >= 99 && Number(n) < 100 ? 2 : 1))}%`;
const t = (d: Date | string) =>
  html`<time datetime="${new Date(d).toISOString()}">${new Date(d).toISOString().slice(0, 16).replace('T', ' ')} UTC</time>`;
const link = (from: number, to: number, check: string) =>
  `/window?from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}${check ? `&check=${check}` : ''}`;

export function windowPage(u: User, d: WindowView) {
  const a = d.from.getTime(),
    b = d.to.getTime(),
    span = b - a,
    cid = d.check?.id ?? '';
  const k = d.kpi;
  const delta = (now: unknown, base: unknown) => {
    const x = Number(now),
      y = Number(base);
    if (!Number.isFinite(x) || !Number.isFinite(y) || y === 0)
      return html`<span class="muted">no baseline</span>`;
    const c = ((x - y) / y) * 100;
    return Math.abs(c) < 5
      ? html`<span class="muted">normal</span>`
      : html`<span style="color:var(${c > 0 ? '--bad' : '--ok'})">${c > 0 ? '+' : ''}${c.toFixed(0)}% vs previous 24 h</span>`;
  };
  return layout(
    'Time window',
    u,
    '/dashboards',
    html`
    <div class="head"><div><h1>${d.check ? d.check.name : 'All checks'}</h1>
      <div class="sub">${t(d.from)} to ${t(d.to)} · ${binLabel(span / 1000)}</div></div>
      <div class="acts" style="display:flex;gap:8px;flex-wrap:wrap">
        <a class="btn" href="${link(a - span, a, cid)}">‹ Earlier</a><a class="btn" href="${link(b, b + span, cid)}">Later ›</a>
        <a class="btn" href="${link(a - span / 2, b + span / 2, cid)}">Zoom out</a>
        ${d.check ? html`<a class="btn" href="${link(a, b, '')}">All checks</a><a class="btn" href="/checks/${cid}">Open check</a>` : ''}
        <a class="btn" href="/dashboards${d.check ? `?check=${cid}` : ''}">Fleet dashboard</a></div></div>
    <div class="grid dk">
      <div class="kpi ${Number(k.failed) ? 'bad' : Number(k.runs) ? 'ok' : ''}"><span class="v">${pct(k.avail)}</span><span class="l">Availability · ${k.runs} runs${Number(k.failed) ? `, ${k.failed} failed` : ''}</span></div>
      <div class="kpi"><span class="v">${fmtMs(k.p50)}</span><span class="l">Median</span></div>
      <div class="kpi"><span class="v">${fmtMs(k.p95)}</span><span class="l">95th percentile</span></div>
      <div class="kpi"><span class="v">${Number(k.maint) || 0}</span><span class="l">Runs during maintenance</span></div>
    </div>
    ${d.maint.length ? html`<div class="banner" style="border-color:var(--warn);background:var(--warnbg);color:var(--warn)">${dot('warn')}<b>Maintenance overlapped this window</b><span>${d.maint.map((m) => m.name).join(', ')}</span></div>` : ''}
    ${d.alerts.length ? html`<h2>Alerts in this window</h2><div class="card">${d.alerts.map((e) => html`<div class="rule">${dot(e.state === 'firing' ? 'bad' : 'ok')}<div class="grow"><b>${e.rule_name}</b><div class="cond">${e.message}</div></div><span class="muted">${t(e.ts)}</span></div>`)}</div>` : ''}

    ${
      d.check
        ? html`
      <div class="two"><div>
        <h2>By agent</h2><div class="card"><table class="tbl"><thead><tr><th>Agent</th><th class="n">Runs</th><th class="n">Failed</th><th class="n">Median</th><th class="n">Slowest</th></tr></thead><tbody>
          ${d.perAgent.map((r) => html`<tr><td><b>${r.agent_id}</b> <span class="muted">${r.agent_site}</span></td><td class="n">${r.runs}</td><td class="n">${r.failed}</td><td class="n">${fmtMs(r.p50)}</td><td class="n">${fmtMs(r.max)}</td></tr>`)}</tbody></table></div>
      </div><div>
        <h2>Steps in this window</h2>
        <div class="card">${
          d.steps.length
            ? d.steps.map(
                (s) =>
                  html`<div class="rule"><div class="grow"><b>${stepLabel(s.step, d.check?.type)}</b></div><span class="mono">${fmtMs(s.now_ms)}</span><span style="min-width:150px;text-align:right">${delta(s.now_ms, s.base_ms)}</span></div>`,
              )
            : html`<div class="empty"><b>No step timings</b>Browser checks with timed steps appear here.</div>`
        }</div>
      </div></div>`
        : html`
      <h2>By check</h2><div class="card"><table class="tbl"><thead><tr><th>Check</th><th class="n">Runs</th><th class="n">Failed</th><th class="n">Median</th><th class="n">Slowest</th><th></th></tr></thead><tbody>
        ${d.perCheck.map((r) => html`<tr><td><b>${r.name}</b> <span class="badge">${typeLabel(r.type)}</span></td><td class="n">${r.runs}</td><td class="n">${Number(r.failed) ? html`<span style="color:var(--bad)">${r.failed}</span>` : 0}</td><td class="n">${fmtMs(r.p50)}</td><td class="n">${fmtMs(r.max)}</td><td><a href="${link(a, b, r.check_id)}">Focus on this check</a></td></tr>`)}</tbody></table></div>`
    }

    ${d.origins.length ? html`<h2>Where packet loss started</h2><div class="card">${d.origins.map((o) => html`<div class="rule"><div class="grow"><b>${o.asn ? html`<a href="/networks/${o.asn}">AS${o.asn} ${o.org ?? ''}</a>` : (o.org ?? 'Unknown owner')}</b><div class="cond">${o.runs} runs · seen from ${o.sites}</div></div><span class="chip bad">${Number(o.avg_loss).toFixed(0)}% avg loss</span></div>`)}</div>` : ''}
    ${d.errors.length ? html`<h2>Errors</h2><div class="card">${d.errors.map((e) => html`<div class="rule"><div class="grow"><span class="mono" style="font-size:12px">${String(e.error).slice(0, 160)}</span><div class="cond">${e.checks}</div></div><span class="chip">${e.n}×</span></div>`)}</div>` : ''}

    <h2>Every run in this window <span class="muted" style="font-weight:400">${d.runs.length}${d.truncated ? ' shown, more exist' : ''}</span></h2>
    <div class="card">${
      d.runs.length
        ? html`<table class="tbl"><thead><tr><th>When</th>${d.check ? '' : html`<th>Check</th>`}<th>Agent</th><th>Result</th><th class="n">Time</th><th class="n">Loss</th><th>Detail</th></tr></thead><tbody>
      ${d.runs.map(
        (
          r,
        ) => html`<tr><td class="mono" style="font-size:12px">${t(r.ts)}</td>${d.check ? '' : html`<td>${r.check_name ?? r.test_id}</td>`}<td>${r.agent_id} <span class="muted">${r.agent_site}</span></td>
        <td><a href="/runs/${r.uid}"><span class="chip ${r.status === 'passed' ? '' : 'bad'}">${r.status}</span></a>${Number(r.retry) ? html` <span class="muted">after ${r.retry} ${Number(r.retry) === 1 ? 'retry' : 'retries'}</span>` : ''}${r.maintenance ? html` <span class="badge warn">Maintenance</span>` : ''}</td>
        <td class="n">${fmtMs(r.duration_ms)}</td><td class="n">${r.dest_loss_pct === null ? '–' : `${Number(r.dest_loss_pct).toFixed(0)}%`}</td><td class="muted">${r.error ? esc(String(r.error).slice(0, 110)) : ''}</td></tr>`,
      )}</tbody></table>`
        : html`<div class="empty"><b>No runs in this window</b>Nothing ran here, or the check had no agent online.</div>`
    }</div>
`,
  );
}
