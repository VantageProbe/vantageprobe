/**
 * Every location at once: one row per agent, one column per stretch of the period shown, each cell coloured by how that agent's runs went
 * then. A problem at one place reads as a red row, one at the service as a red column; the columns where several places failed together are
 * marked above the grid. A cell opens the run it stands for (the failed one, when there was one) in place.
 */
import type { Db } from './db';
import { fmtMs, html, type Raw } from './views';

export interface GridCell {
  slot: number;
  runs: number;
  failed: number;
  /** the median time of the runs that passed */
  p50: number | null;
  /** the run the cell opens: the latest failed one, else the latest */
  uid: string;
}
export interface GridRow {
  agent: string;
  runs: number;
  failed: number;
  p50: number | null;
  cells: GridCell[];
}
export interface LocationGrid {
  from: number;
  to: number;
  slots: number;
  /** milliseconds per column */
  step: number;
  rows: GridRow[];
  /** columns where two places or more failed, and at least half of the places that ran then */
  together: number[];
}

/** How many columns: one per stretch of a sensible length, at most 60 (a phone still shows them all). */
export const GRID_SLOTS = 48;

export async function locationGrid(
  db: Db,
  orgId: string,
  checkId: string,
  from: Date,
  to: Date,
  slots = GRID_SLOTS,
): Promise<LocationGrid> {
  const span = Math.max(60_000, to.getTime() - from.getTime());
  const step = span / slots;
  const { rows } = await db.query<{
    agent_id: string;
    slot: number;
    n: number;
    f: number;
    p50: number | null;
    uid: string;
  }>(
    `SELECT agent_id,
            LEAST($5::int - 1, floor(extract(epoch FROM ts - $3::timestamptz) * 1000 / $6::float8))::int AS slot,
            count(*)::int AS n,
            count(*) FILTER (WHERE status <> 'passed')::int AS f,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p50,
            (array_agg(uid ORDER BY (status = 'passed'), ts DESC))[1] AS uid
       FROM runs
      WHERE check_id = $1 AND org_id = $2 AND ts >= $3 AND ts < $4 AND agent_id IS NOT NULL
        AND NOT COALESCE(manual, false) AND NOT COALESCE(maintenance, false)
      GROUP BY 1, 2`,
    [checkId, orgId, from, to, slots, step],
  );
  const by = new Map<string, GridCell[]>();
  for (const r of rows) {
    const list = by.get(r.agent_id) ?? [];
    list.push({
      slot: r.slot,
      runs: r.n,
      failed: r.f,
      p50: r.p50 === null ? null : Math.round(Number(r.p50)),
      uid: r.uid,
    });
    by.set(r.agent_id, list);
  }
  // each place's own median over the whole period, from the same runs
  const med = await db.query<{ agent_id: string; p50: number | null }>(
    `SELECT agent_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status = 'passed') AS p50
       FROM runs WHERE check_id = $1 AND org_id = $2 AND ts >= $3 AND ts < $4 AND agent_id IS NOT NULL
        AND NOT COALESCE(manual, false) AND NOT COALESCE(maintenance, false)
      GROUP BY 1`,
    [checkId, orgId, from, to],
  );
  const p50 = new Map(
    med.rows.map((r) => [r.agent_id, r.p50 === null ? null : Math.round(Number(r.p50))]),
  );
  const out: GridRow[] = [...by.entries()]
    .map(([agent, cells]) => ({
      agent,
      cells: cells.sort((a, b) => a.slot - b.slot),
      runs: cells.reduce((s, c) => s + c.runs, 0),
      failed: cells.reduce((s, c) => s + c.failed, 0),
      p50: p50.get(agent) ?? null,
    }))
    // the places in most trouble first, then by name
    .sort((a, b) => b.failed / b.runs - a.failed / a.runs || a.agent.localeCompare(b.agent));
  const together: number[] = [];
  for (let s = 0; s < slots; s++) {
    const here = out
      .map((r) => r.cells.find((c) => c.slot === s))
      .filter((c): c is GridCell => !!c);
    const bad = here.filter((c) => c.failed > 0).length;
    if (bad >= 2 && bad * 2 >= here.length) together.push(s);
  }
  return { from: from.getTime(), to: to.getTime(), slots, step, rows: out, together };
}

const pct = (n: number) => (n >= 99.95 ? '100' : n.toFixed(n >= 99 ? 2 : 1));
const stamp = (t: number) => new Date(t).toISOString().replace('T', ' ').slice(0, 16);

/** A cell's state: all passed, some failed, all failed, or no run then. */
const tone = (c: GridCell | undefined) =>
  !c ? 'none' : c.failed === 0 ? 'ok' : c.failed === c.runs ? 'bad' : 'part';

/** The grid as HTML. Empty (nothing at all) when fewer than two places ran in the period: one place is the chart's job. */
export function locationGridHtml(checkId: string, g: LocationGrid): Raw | '' {
  if (g.rows.length < 2) return '';
  const together = new Set(g.together);
  const label = (s: number) =>
    `${stamp(g.from + s * g.step)} – ${stamp(Math.min(g.to, g.from + (s + 1) * g.step))} UTC`;
  const ticks = [0, Math.round(g.slots / 2), g.slots];
  return html`<div class="lgrid" style="--slots:${g.slots}" data-from="${g.from}" data-to="${g.to}">
    <div class="lg-row lg-top" aria-hidden="true"><span class="lg-name"></span><span class="lg-cells">${Array.from(
      { length: g.slots },
      (_, s) =>
        together.has(s)
          ? html`<i class="lg-mark" title="Several places failed together: ${label(s)}"></i>`
          : html`<i></i>`,
    )}</span><span class="lg-sum"></span></div>
    ${g.rows.map((r) => {
      const at = new Map(r.cells.map((c) => [c.slot, c]));
      const avail = r.runs ? (100 * (r.runs - r.failed)) / r.runs : 100;
      return html`<div class="lg-row">
        <a class="lg-name" data-keephash href="/checks/${checkId}?agent=${encodeURIComponent(r.agent)}" title="Look at the runs from ${r.agent}">${r.agent}</a>
        <span class="lg-cells">${Array.from({ length: g.slots }, (_, s) => {
          const c = at.get(s);
          const t = tone(c);
          if (!c)
            return html`<span class="lg-c none ${together.has(s) ? 'tg' : ''}" title="${r.agent} · ${label(s)} · no run"></span>`;
          const share = c.failed / c.runs;
          return html`<a class="lg-c ${t} ${together.has(s) ? 'tg' : ''}" data-pick href="/checks/${checkId}?agent=${encodeURIComponent(r.agent)}&amp;run=${encodeURIComponent(c.uid)}#transaction"
            style="${t === 'part' ? `--share:${(0.5 + 0.5 * share).toFixed(2)}` : ''}"
            title="${r.agent} · ${label(s)} · ${c.runs} run${c.runs === 1 ? '' : 's'}${c.failed ? `, ${c.failed} failed` : ', all passed'}${c.p50 !== null ? ` · median ${fmtMs(c.p50)}` : ''}"
            aria-label="${r.agent}, ${label(s)}: ${c.failed ? `${c.failed} of ${c.runs} failed` : `${c.runs} passed`}"></a>`;
        })}</span>
        <span class="lg-sum"><b class="${avail < 99 ? 'bad' : avail < 100 ? 'warn' : ''}">${pct(avail)}%</b><span class="mut">${r.p50 !== null ? fmtMs(r.p50) : '–'}</span></span>
      </div>`;
    })}
    <div class="lg-row lg-axis" aria-hidden="true"><span class="lg-name"></span><span class="lg-cells">${ticks.map(
      (s) =>
        html`<time style="left:${((100 * s) / g.slots).toFixed(2)}%" datetime="${new Date(g.from + s * g.step).toISOString()}" data-local="short">${stamp(g.from + s * g.step).slice(5)}</time>`,
    )}</span><span class="lg-sum mut">passed · median</span></div>
    <div class="lg-key mut"><span><i class="lg-c ok"></i>all passed</span><span><i class="lg-c part" style="--share:.6"></i>some failed</span><span><i class="lg-c bad"></i>all failed</span><span><i class="lg-c none"></i>no run</span>${g.together.length ? html`<span><i class="lg-mark"></i>several places failed together</span>` : ''}</div>
  </div>`;
}
