/* eslint-disable @typescript-eslint/no-explicit-any */
import { ichart, niceScale, type Band, type ChartEvent, type ChartLimit } from './charts';
import type { Overview, SeriesPart } from './chartdata';
import { diffSnapshots, type Snapshot, type VersionRow } from './versions';
import type { User } from './auth';
import { can } from './permissions';
import { esc, fmtMs, html, raw, type Raw, when } from './views';
import type { CheckRow, RunRow } from './dbtypes';
import { PHASE_COLOR } from './stepphases';

export function legendBtn(key: string, label: string, color: string, extraClass = '') {
  return html`<button type="button" class="chipbtn ${extraClass}" data-toggle="${key}"><i style="background:${color}"></i>${label}</button>`;
}

/** Overall time on top, then every step overlaid on its own scale so none is squashed. Click a step name to hide it. */
/** One step of one run, as the steps chart reads it. */
export interface StepPoint {
  uid: string;
  ts: Date;
  status: string;
  step: string;
  ms: number;
  /** The run's own time. The overall line is this, never a sum of its steps (parts can overlap, or stand for the whole). */
  duration_ms?: number | null;
}

/** A run as the latency and loss charts read it. */
export type ChartRun = Pick<
  RunRow,
  'uid' | 'ts' | 'status' | 'duration_ms' | 'dest_loss_pct' | 'agent_id'
>;

export function stepsChartStatic(rows: StepPoint[]): Raw {
  const runs = new Map<
    string,
    { t: number; failed: boolean; dur: number | null; v: Map<string, number> }
  >();
  for (const r of rows) {
    const x = runs.get(r.uid) ?? {
      t: new Date(r.ts).getTime(),
      failed: r.status === 'failed',
      dur: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
      v: new Map<string, number>(),
    };
    x.v.set(r.step, Number(r.ms));
    runs.set(r.uid, x);
  }
  const list = [...runs.values()].sort((a, b) => a.t - b.t);
  if (list.length < 2)
    return html`<div class="empty"><b>Not enough data yet</b>Step timings over time appear after two runs.</div>`;
  const names = [...new Set(rows.map((r) => r.step))].filter((n) => n !== 'TOTAL').sort();
  const W = 960,
    L = 52,
    R = 10,
    T = 10,
    B = 20;
  const t0 = list[0].t,
    t1 = list[list.length - 1].t || t0 + 1;
  // The run's own time. Steps are parts of it and are not added together: some overlap, some stand for the whole.
  const totalOf = (r: { dur: number | null; v: Map<string, number> }) =>
    r.dur ?? r.v.get('TOTAL') ?? undefined;
  const x = (t: number) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const colorOf = (i: number, name?: string) =>
    (name ? PHASE_COLOR[name] : undefined) ?? `var(--s${(i % 6) + 1})`;
  type S = {
    key: string;
    label: string;
    color: string;
    width: number;
    get: (v: Map<string, number>, run: (typeof list)[number]) => number | undefined;
  };
  const draw = (defs: S[], H: number, max: number, label: string) => {
    const { top, ticks } = niceScale(max);
    const y = (v: number) => T + (1 - v / top) * (H - T - B);
    const grid = ticks
      .map(
        (v) =>
          `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmtMs(v))}</text>`,
      )
      .join('');
    const fails = list
      .filter((r) => r.failed)
      .map(
        (r) =>
          `<line x1="${x(r.t).toFixed(1)}" x2="${x(r.t).toFixed(1)}" y1="${T}" y2="${H - B}" stroke="var(--bad)" stroke-opacity=".3" stroke-width="3"/>`,
      )
      .join('');
    const lines = defs
      .map((d) => {
        const pts = list
          .map((r) => ({ r, m: d.get(r.v, r) }))
          .filter((p): p is { r: (typeof list)[number]; m: number } => p.m !== undefined);
        if (!pts.length) return '';
        const dots = pts
          .map(
            (p) =>
              `<circle cx="${x(p.r.t).toFixed(1)}" cy="${y(p.m).toFixed(1)}" r="3.5" fill="${d.color}" fill-opacity="0"><title>${esc(d.label)}: ${esc(fmtMs(p.m))} at ${new Date(p.r.t).toISOString().slice(0, 19).replace('T', ' ')} UTC</title></circle>`,
          )
          .join('');
        return `<g data-series="${esc(d.key)}"><polyline points="${pts.map((p) => `${x(p.r.t).toFixed(1)},${y(p.m).toFixed(1)}`).join(' ')}" fill="none" stroke="${d.color}" stroke-width="${d.width}" stroke-linejoin="round" stroke-linecap="round"/>${dots}</g>`;
      })
      .join('');
    return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${grid}${fails}${lines}</svg>`;
  };
  const overall: S[] = [
    { key: 'total', label: 'Overall', color: 'var(--ink)', width: 2.6, get: (_v, r) => totalOf(r) },
  ];
  const stepDefs: S[] = names.map((n, i) => ({
    key: 's' + i,
    label: n,
    color: colorOf(i, n),
    width: 1.8,
    get: (v) => v.get(n),
  }));
  const maxStep = Math.max(10, ...list.flatMap((r) => names.map((n) => r.v.get(n) ?? 0)));
  return raw(`<div class="mut" style="margin-bottom:4px"><b style="color:var(--ink)">Overall</b> transaction time</div>
    ${draw(overall, 140, Math.max(...list.map((r) => totalOf(r) ?? 0)), 'Overall transaction time over time')}
    <div class="mut" style="margin:14px 0 6px"><b style="color:var(--ink)">Each step</b> on its own scale. Click a name to hide it.</div>
    <div class="legend">${stepDefs.map((d) => legendBtn(d.key, d.label, d.color).s).join('')}</div>
    ${draw(stepDefs, 260, maxStep, 'Each step over time')}
    <div class="sp mut" style="justify-content:space-between;margin-left:${L}px"><span>${when(new Date(t0).toISOString()).s}</span><span>${when(new Date(t1).toISOString()).s}</span></div>`);
}

export function lossBarsStatic(runs: ChartRun[]): Raw {
  const rs = [...runs]
    .reverse()
    .filter((r) => r.dest_loss_pct !== null && r.dest_loss_pct !== undefined);
  if (rs.length < 2) return html`<div class="empty"><b>No loss data yet</b></div>`;
  const W = 960,
    H = 120,
    L = 52,
    R = 10,
    T = 8,
    B = 18;
  const bw = Math.max(2, Math.min(10, (W - L - R) / rs.length - 1));
  const bars = rs
    .map((r, i) => {
      const v = Number(r.dest_loss_pct);
      const xx = L + (i / rs.length) * (W - L - R);
      const h = (Math.min(v, 100) / 100) * (H - T - B);
      return `<rect x="${xx.toFixed(1)}" y="${(H - B - Math.max(h, 3)).toFixed(1)}" width="${bw}" height="${Math.max(h, 3).toFixed(1)}" rx="1" fill="${v >= 20 ? 'var(--bad)' : v > 0 ? 'var(--warn)' : 'var(--ok)'}" opacity="${v > 0 ? 1 : 0.45}"><title>${v.toFixed(0)}% loss at ${new Date(r.ts).toISOString().slice(0, 19).replace('T', ' ')} UTC</title></rect>`;
    })
    .join('');
  return raw(
    `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Destination packet loss over time"><line class="grid" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/><text x="${L - 8}" y="${T + 8}" text-anchor="end">100%</text><text x="${L - 8}" y="${H - B}" text-anchor="end">0%</text>${bars}</svg>`,
  );
}

export function latencyChartStatic(runs: ChartRun[]): Raw {
  const rs = [...runs].reverse().filter((r) => r.ts);
  const ok = rs.filter((r) => r.status === 'passed' && r.duration_ms !== null);
  if (rs.length < 2)
    return html`<div class="empty"><b>Not enough data yet</b>The chart appears after two runs.</div>`;
  const W = 960,
    H = 210,
    L = 52,
    R = 10,
    T = 10,
    B = 20;
  const t0 = new Date(rs[0].ts).getTime(),
    t1 = new Date(rs[rs.length - 1].ts).getTime() || t0 + 1;
  const { top, ticks } = niceScale(Math.max(...ok.map((r) => Number(r.duration_ms))));
  const x = (t: number) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const agents = [...new Set(rs.map((r) => r.agent_id))].slice(0, 6);
  const grid = ticks
    .map(
      (v) =>
        `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(fmtMs(v))}</text>`,
    )
    .join('');
  const lines = agents
    .map((a, i) => {
      const pts = ok
        .filter((r) => r.agent_id === a)
        .map(
          (r) => `${x(new Date(r.ts).getTime()).toFixed(1)},${y(Number(r.duration_ms)).toFixed(1)}`,
        );
      return pts.length
        ? `<polyline points="${pts.join(' ')}" fill="none" stroke="var(--s${i + 1})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
        : '';
    })
    .join('');
  const fails = rs
    .filter((r) => r.status === 'failed')
    .map(
      (r) =>
        `<line x1="${x(new Date(r.ts).getTime()).toFixed(1)}" x2="${x(new Date(r.ts).getTime()).toFixed(1)}" y1="${T}" y2="${H - B}" stroke="var(--bad)" stroke-opacity=".35" stroke-width="3"/>`,
    )
    .join('');
  return raw(`<div class="legend">${agents.map((a, i) => `<span><i style="background:var(--s${i + 1})"></i>${esc(a)}</span>`).join('')}<span><i style="background:var(--bad);opacity:.5"></i>failed run</span></div>
    <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Response time of recent runs">${grid}${fails}${lines}</svg>
    <div class="sp mut" style="justify-content:space-between;margin-left:${L}px"><span>${when(rs[0].ts).s}</span><span>${when(rs[rs.length - 1].ts).s}</span></div>`);
}

// ---- interactive versions (public/chart.js); the static charts above are what shows without
// scripts ----
export const COLORS = [
  'var(--s1)',
  'var(--s2)',
  'var(--s3)',
  'var(--s4)',
  'var(--s5)',
  'var(--s6)',
];

export const failMarks = (runs: ChartRun[]) =>
  runs
    .filter((r) => r.status === 'failed')
    .map((r) => ({
      t: new Date(r.ts).getTime(),
      w: 0,
      n: 1,
      uid: String(r.uid),
      ...(r.duration_ms !== null && r.duration_ms !== undefined
        ? { v: Number(r.duration_ms) }
        : {}),
    }));

export function latencyChart(
  runs: ChartRun[],
  bands: Band[],
  check: string,
  events: ChartEvent[] = [],
): Raw {
  const fallback = latencyChartStatic(runs);
  const rs = [...runs].reverse().filter((r) => r.ts);
  if (rs.length < 2) return fallback;
  const agents = [...new Set(rs.map((r) => r.agent_id))].slice(0, 6);
  return ichart(
    {
      unit: 'ms',
      label: 'Response time of recent runs',
      check,
      series: agents.map((a, i) => ({
        id: String(a),
        label: String(a),
        color: COLORS[i],
        width: 2,
        points: rs
          .filter((r) => r.agent_id === a && r.status === 'passed' && r.duration_ms !== null)
          .map(
            (r) =>
              [new Date(r.ts).getTime(), Number(r.duration_ms), { uid: String(r.uid) }] as [
                number,
                number,
                Record<string, unknown>,
              ],
          ),
      })),
      marks: failMarks(rs),
      bands,
      events,
    },
    fallback,
  );
}

/** Response time with a range selector: quick ranges and an overview strip of the history; the chart shows the chosen window. */
export function rangedLatency(
  check: string,
  overview: Overview,
  part: SeriesPart,
  bands: Band[],
  events: ChartEvent[],
  opt: {
    id?: string;
    select?: boolean;
    metric?: string;
    limits?: ChartLimit[];
    /** The agent a chart of several measures is drawn for (the one picked under Measured from). */
    agent?: string;
  } = {},
): Raw {
  const id = opt.id ?? 'rangedchart';
  const fallback = html`<div class="empty"><b>No data in this window</b>Pick another range.</div>`;
  const chart = ichart(
    {
      unit: part.unit,
      label: part.label,
      check,
      bin: part.bin,
      exact: part.exact,
      series: part.series,
      marks: part.marks,
      ...(part.usual ? { usual: part.usual } : {}),
      bands,
      events,
      ...(opt.select ? { select: true } : {}),
      // only where the scale is time: the rule is about how long a run took
      ...(opt.limits?.length && part.unit === 'ms' ? { limits: opt.limits } : {}),
    },
    fallback,
  );
  // Several measures are drawn for one place (the same phase from every place would be lines of one colour that cannot be told apart);
  // one measure is drawn for every place, to compare them. The line under the strip says which, and follows the choice of measures.
  const scope = (a: string | undefined) =>
    a ? `Every measure from ${a}. Choose one measure to compare places.` : '';
  return html`<div class="card"><div class="rangenav" data-check="${check}" data-chart="${id}" ${opt.metric ? raw(`data-metric="${opt.metric}"`) : ''} ${opt.agent ? raw(`data-agent="${esc(opt.agent)}"`) : ''} data-overview="${JSON.stringify(overview)}"></div>
    <p class="mut chartscope" data-scope-for="${id}" ${part.agent ? '' : raw('hidden')}>${scope(part.agent)}</p>
    <div id="${id}">${chart}</div></div>`;
}

export function lossBars(
  runs: ChartRun[],
  bands: Band[],
  check: string,
  events: ChartEvent[] = [],
): Raw {
  const fallback = lossBarsStatic(runs);
  const rs = [...runs]
    .reverse()
    .filter((r) => r.dest_loss_pct !== null && r.dest_loss_pct !== undefined);
  if (rs.length < 2) return fallback;
  return ichart(
    {
      unit: 'pct',
      label: 'Destination packet loss over time',
      check,
      height: 180,
      series: [
        {
          id: 'loss',
          label: 'Packet loss',
          color: 'var(--warn)',
          width: 2,
          area: true,
          points: rs.map(
            (r) =>
              [new Date(r.ts).getTime(), Number(r.dest_loss_pct), { uid: String(r.uid) }] as [
                number,
                number,
                Record<string, unknown>,
              ],
          ),
        },
      ],
      marks: failMarks(rs),
      bands,
      events,
    },
    fallback,
  );
}

export function stepsChart(
  rows: StepPoint[],
  bands: Band[],
  check: string,
  events: ChartEvent[] = [],
): Raw {
  const fallback = stepsChartStatic(rows);
  const runs = new Map<
    string,
    { t: number; failed: boolean; dur: number | null; v: Map<string, number> }
  >();
  for (const r of rows) {
    const x = runs.get(r.uid) ?? {
      t: new Date(r.ts).getTime(),
      failed: r.status === 'failed',
      dur: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
      v: new Map<string, number>(),
    };
    x.v.set(r.step, Number(r.ms));
    runs.set(r.uid, x);
  }
  const list = [...runs.entries()].map(([uid, x]) => ({ uid, ...x })).sort((a, b) => a.t - b.t);
  if (list.length < 2) return fallback;
  const names = [...new Set(rows.map((r) => r.step))].filter((n) => n !== 'TOTAL').sort();
  // The run's own time. Steps are parts of it and are not added together: some overlap, some stand for the whole.
  const totalOf = (r: { dur: number | null; v: Map<string, number> }) =>
    r.dur ?? r.v.get('TOTAL') ?? undefined;
  const marks = list.filter((r) => r.failed).map((r) => ({ t: r.t, w: 0, n: 1, uid: r.uid }));
  const pt = (
    r: { t: number; uid: string },
    m: number | undefined,
  ): [number, number | null, Record<string, unknown>] => [r.t, m ?? null, { uid: r.uid }];
  return html`<div class="mut" style="margin-bottom:4px"><b style="color:var(--ink)">Overall</b> transaction time</div>
    ${ichart({ unit: 'ms', label: 'Overall transaction time over time', check, height: 180, series: [{ id: 'total', label: 'Overall', color: 'var(--ink)', width: 2.4, points: list.map((r) => pt(r, totalOf(r))) }], marks, bands, events }, fallback)}
    <div class="mut" style="margin:14px 0 6px"><b style="color:var(--ink)">Each step</b> on one scale. Click a name to hide it, hover for every step at that time.</div>
    ${ichart({ unit: 'ms', label: 'Each step over time', check, height: 280, series: names.map((n, i) => ({ id: 's' + i, label: n, color: PHASE_COLOR[n] ?? COLORS[i % 6], width: 1.8, points: list.map((r) => pt(r, r.v.get(n))) })), marks, bands, events }, '')}`;
}

/** Everything that has changed about a check, newest first, with what changed and a way back. */
export function historyPanel(
  u: User,
  check: CheckRow,
  versions: VersionRow[],
  current: Snapshot | null,
): Raw {
  if (!versions.length)
    return html`<div class="empty"><b>No history yet</b>Changes to this check will be listed here.</div>`;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const rows = (chs: { field: string; from: string; to: string }[]) =>
    html`<table class="diff"><tbody>${chs.map((c) => html`<tr><th scope="row">${cap(c.field)}</th><td class="from">${c.from}</td><td class="to">${c.to}</td></tr>`)}</tbody></table>`;
  return html`<p class="mut" style="margin:0 0 14px">Every change to this check's settings is kept. Restoring saves the current settings as a new version first, so nothing is lost. Changes also appear as dashed lines on the charts.</p>
    <ol class="vlist">${versions.map((v, i) => {
      const drift = current && i > 0 ? diffSnapshots(v.snapshot, current) : [];
      return html`<li class="${i === 0 ? 'cur' : ''}"><div class="vhead"><span class="vn">v${v.version}</span><div class="vmeta"><b>${cap(v.cause)}</b> <span class="mut">by ${v.created_by} · ${when(v.created_at)}</span>${i === 0 ? html` <span class="chip">current</span>` : ''}</div>
        <span class="vsum mut">${
          v.changes.length
            ? `${v.changes.length} change${v.changes.length === 1 ? '' : 's'}: ${v.changes
                .slice(0, 3)
                .map((c) => c.field.toLowerCase())
                .join(', ')}${v.changes.length > 3 ? '…' : ''}`
            : v.cause === 'baseline'
              ? 'starting point'
              : ''
        }</span></div>
        ${v.changes.length ? html`<details><summary>What changed in v${v.version}</summary>${rows(v.changes)}</details>` : ''}
        ${i > 0 ? html`<details><summary>Compare with the current settings${drift.length ? ` (${drift.length} difference${drift.length === 1 ? '' : 's'})` : ''}</summary>${drift.length ? html`<p class="mut" style="margin:6px 0 2px">Left: v${v.version}. Right: now.</p>${rows(drift)}` : html`<p class="mut">Identical to the current settings.</p>`}</details>` : ''}
        ${
          can(u, 'checks.edit') && i > 0
            ? html`<div class="vacts"><form method="post" action="/checks/${check.id}/versions/${v.version}/restore" data-confirm-title="Restore version ${v.version}?" data-confirm="The current settings are saved as a new version first." data-confirm-ok="Restore" data-confirm-tone="plain"><button class="sm">Restore v${v.version}</button></form>
          <form method="post" action="/checks/${check.id}/versions/${v.version}/clone"><button class="sm" title="Creates a paused copy as a new check">Clone as new check</button></form></div>`
            : ''
        }</li>`;
    })}</ol>`;
}
