import type { FailureStory } from './explain';
import { failureCard } from './explaincard';
import { overBudgetNote, qualityBody, qualityOf, type Quality } from './qualityview';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { runError } from './failurereason';
import type { User } from './auth';
import { networkCards, whyNoPath } from './pages.network';
import { detailsCard } from './pages.checkdetail';
import { resultData } from './pages.resultdata';
import { badge, fmtMs, html, layout, p95Of, raw, traceLink, when } from './views';
import type {
  AgentRow,
  CheckRow,
  HopRow,
  PagePerfRow,
  RunRequestRow,
  RunRow,
  VisualResultRow,
} from './dbtypes';
import { head } from './pages.kit';
import type { Score } from './experience';
import {
  errorsCard,
  evidenceCard,
  pathTime,
  perfCard,
  runsTable,
  type RoutesSeen,
  type RunListRow,
  type StepRow,
  scoreBlock,
  stepsCard,
  visualCard,
  waterfallCard,
} from './pages.runblocks';
import { can } from './permissions';

/** A step that a browser run passed through a fallback locator: the one that no longer matched, and the one that was used instead. */
interface LocatorFallback {
  step: string;
  primary: string;
  used: string;
}

/** The totals above the run list: how many runs match, how many passed or were flaky, and the median and 95th percentile of their duration. */
export interface RunsSummary {
  n: number;
  passed: number;
  flaky: number;
  p50: number | null;
  p95: number | null;
}

export function runsPage(
  u: User,
  d: {
    rows: RunListRow[];
    more: boolean;
    offset: number;
    size: number;
    qs: string;
    summary: RunsSummary;
    range: string;
    checks: Pick<CheckRow, 'slug' | 'name'>[];
    agents: Pick<AgentRow, 'name'>[];
    tags: string[];
    sites: string[];
    f: Record<string, string>;
  },
) {
  const sel = (
    name: string,
    opts: string[],
    cur: string,
    label: string,
  ) => html`<select name="${name}" aria-label="${label}"><option value="">${label}</option>
    ${opts.map((o) => html`<option value="${o}" ${o === cur ? raw('selected') : ''}>${o === 'passed' || o === 'failed' ? o.charAt(0).toUpperCase() + o.slice(1) : o}</option>`)}</select>`;
  const s = d.summary;
  const link = (off: number) => `/runs?${d.qs}${d.qs ? '&' : ''}offset=${off}`;
  return layout(
    'Runs',
    u,
    '/runs',
    html`
    ${head('Runs', 'Every result reported by every agent. Filter, page through, export.', html`<a class="btn" href="/runs.csv${d.qs ? `?${d.qs}` : ''}">Export CSV</a>`)}
    <form method="get" class="toolbar" style="flex-wrap:wrap">
      <select name="range" aria-label="Time range">${['1h', '6h', '24h', '7d', '30d', '90d'].map((r) => html`<option value="${r}" ${r === d.range ? raw('selected') : ''}>Last ${r}</option>`)}</select>
      <select name="check" aria-label="All checks"><option value="">All checks</option>
        ${d.checks.map((c) => html`<option value="${c.slug}" ${c.slug === (d.f.check ?? '') ? raw('selected') : ''}>${c.name}</option>`)}</select>
      ${d.tags.length ? sel('tag', d.tags, d.f.tag ?? '', 'Any tag') : ''}
      ${sel(
        'agent',
        d.agents.map((a) => a.name),
        d.f.agent ?? '',
        'All agents',
      )}
      ${d.sites.length ? sel('site', d.sites, d.f.site ?? '', 'All sites') : ''}
      ${sel('status', ['passed', 'failed'], d.f.status ?? '', 'Any status')}
      <input type="text" name="q" value="${d.f.q ?? ''}" placeholder="Error contains" aria-label="Error contains" style="width:170px">
      <input type="number" name="min_ms" value="${d.f.min_ms ?? ''}" placeholder="Slower than (ms)" aria-label="Slower than, milliseconds" min="0" style="width:150px">
      <label style="display:flex;gap:6px;align-items:center;margin:0;font-weight:400"><input type="checkbox" name="flaky" ${d.f.flaky === 'on' ? raw('checked') : ''}> Flaky only</label>
      <button class="pri">Apply</button>${d.qs.replace(/range=[^&]*&?/, '') ? html`<a class="btn" href="/runs">Clear</a>` : ''}</form>
    <div class="kpis" style="display:flex;gap:28px;flex-wrap:wrap;margin:6px 0 14px">
      <div><b class="mono">${Number(s.n).toLocaleString('en-US')}</b><div class="mut">runs</div></div>
      <div><b class="mono">${s.n ? `${((100 * s.passed) / s.n).toFixed(1)}%` : '–'}</b><div class="mut">passed</div></div>
      <div><b class="mono">${s.n ? fmtMs(Number(s.p50)) : '–'}</b><div class="mut">median</div></div>
      <div><b class="mono">${s.n ? p95Of(Number(s.p95), s.n) : '–'}</b><div class="mut">95th percentile</div></div>
      <div><b class="mono">${s.flaky}</b><div class="mut">passed after a retry</div></div></div>
    ${runsTable(d.rows)}
    ${d.offset > 0 || d.more ? html`<div class="toolbar" style="justify-content:center">${d.offset > 0 ? html`<a class="btn" href="${link(Math.max(0, d.offset - d.size))}">← Newer</a>` : ''}<span class="mut">${d.offset + 1}–${d.offset + d.rows.length}</span>${d.more ? html`<a class="btn" href="${link(d.offset + d.size)}">Older →</a>` : ''}</div>` : ''}`,
  );
}

export function runDetailPage(
  u: User,
  d: {
    score?: Score | null;
    routes?: RoutesSeen;
    run: RunRow;
    steps: StepRow[];
    perf: PagePerfRow[];
    hops: HopRow[];
    requests: RunRequestRow[];
    visual?: VisualResultRow[];
    files: { shots: string[]; videos: string[]; traces: string[] };
    check?: CheckRow;
    why?: string;
    changes?: string;
    story?: FailureStory | null;
    usual?: Record<string, number>;
  },
) {
  const r = d.run;
  const extra = r.extra ?? {};
  return layout(
    `Run ${r.uid}`,
    u,
    '/runs',
    html`
    <div class="sp"><h1>${d.check?.name ?? r.test_name ?? r.test_id}</h1>${badge(r.status)}${r.status === 'failed' ? html`<button type="button" class="btn sm ask" data-ask="Explain why this run failed, and whether it looks like a one-off.">Explain with Argus</button>` : ''}${r.check_version && r.check_id ? html`<a class="chip" href="/checks/${r.check_id}#history" title="The version of the check's settings that produced this run">check v${r.check_version}</a>` : ''}${Number(r.retry) > 0 ? html`<span class="chip warn" title="The first ${r.retry} attempt${r.retry === 1 ? '' : 's'} failed">${r.status === 'passed' ? 'passed on' : 'failed after'} retry ${r.retry}</span>` : ''}<span class="mut">${r.raw_status && r.raw_status !== r.status ? r.raw_status : ''}</span>
      ${r.check_id ? html`<a class="btn right" href="/runs/${r.uid}/compare">${r.status === 'passed' ? 'Compare with another run' : 'Compare with last good run'}</a>` : ''}<a class="btn ${r.check_id ? '' : 'right'}" href="/runs/${r.uid}/evidence.md">Download evidence (.md)</a></div>
    ${d.story ? '' : runError(r.error, r.extra?.data?.failed_phase)}
    ${d.story ? failureCard(d.story, { error: r.error }) : html`${d.why ? html`<div class="note" role="status"><b>What this points at.</b> ${d.why}</div>` : ''}${d.changes ? html`<div class="note" role="status">${d.changes}. <a href="/changes">See changes</a></div>` : ''}`}
    ${
      ((extra.data?.locator_fallbacks ?? []) as LocatorFallback[]).length
        ? html`<div class="note" role="status"><b>This run passed some steps through a fallback locator.</b> The first way of finding the target no longer matched, so the next one was used. Update the primary target in the no-code editor (or the spec) before the fallback goes too.
      <ul style="margin:6px 0 0">${(extra.data.locator_fallbacks as LocatorFallback[]).map((f) => html`<li><span class="mono">${f.step}</span>: <span class="mono">${f.primary}</span> → <span class="mono">${f.used}</span></li>`)}</ul></div>`
        : ''
    }
    ${scoreBlock(d.score)}
    <div class="card"><div class="row">
      <div><span class="mut">When</span><br>${when(r.ts)}</div><div><span class="mut">Agent</span><br>${r.agent_id} <span class="mut">${r.agent_site}</span></div>
      <div><span class="mut">Type</span><br>${r.suite}</div><div><span class="mut">Target</span><br><code>${r.target}</code></div>
      <div><span class="mut">Duration</span><br>${fmtMs(r.duration_ms)}</div>${Number(extra.queued_ms) > 0 ? html`<div title="This agent runs one browser test at a time. The run was due, and waited for the one before it; that wait is not part of the duration."><span class="mut">Waited for the agent</span><br>${fmtMs(Number(extra.queued_ms))}</div>` : ''}</div></div>
    ${extra.data?.trace_id ? html`<p class="mut">Trace <span class="mono" data-copy-inline="the trace id" style="user-select:all">${extra.data.trace_id}</span>${traceLink(String(extra.data.trace_id)) ? html` · <a href="${traceLink(String(extra.data.trace_id))}" target="_blank" rel="noopener">open in your tracing tool</a>` : ''}</p>` : ''}

    ${networkCards(d, r, true)}

    ${r.suite === 'api' ? '' : stepsCard(d, r)}

    ${overBudgetNote(qualityOf(extra.data), r.status)}
    ${qualityOf(extra.data) ? html`<h2>Page quality</h2><div class="card">${qualityBody(qualityOf(extra.data) as Quality)}</div>` : ''}

    ${perfCard(d, r)}

    ${d.visual?.length ? html`<h2>Visual comparison</h2>${visualCard(d.visual, r, can(u, 'checks.edit'))}` : ''}

    ${waterfallCard(d, r)}

    ${evidenceCard(d, r)}

    ${errorsCard(d, r)}

    ${(() => {
      const specific = d.check ? detailsCard(d.check, r) : '';
      return html`${specific}${resultData(extra.data, !!String(specific))}`;
    })()}`,
  );
}

export function evidenceMarkdown(d: { run: RunRow; hops: HopRow[]; publicUrl: string }): string {
  const r = d.run;
  const lines = [
    `# Network evidence: ${r.test_name ?? r.test_id}`,
    '',
    `- Time (UTC): ${new Date(r.ts).toISOString()}`,
    `- Measured from: ${r.agent_id}${r.agent_site ? ` (${r.agent_site})` : ''}`,
    `- Target: ${r.target}`,
    `- Result: ${r.status}${r.error ? ` – ${r.error}` : ''}`,
    `- Run id: ${r.uid}`,
    ...(d.publicUrl ? [`- Details: ${d.publicUrl}/runs/${r.uid}`] : []),
    '',
  ];
  if (!d.hops.length && whyNoPath(r)) lines.push('## Traceroute', '', whyNoPath(r));
  if (d.hops.length) {
    const at = pathTime(r);
    lines.push(
      '## Traceroute',
      '',
      ...(at ? [`Measured (UTC): ${at.toISOString()}`, ''] : []),
      '| Hop | IP | Owner (ASN) | Reverse DNS | Loss | Avg ms | Best ms | Worst ms | Verdict |',
      '|---:|---|---|---|---:|---:|---:|---:|---|',
    );
    for (const h of d.hops) {
      const f = (v: unknown) => (v === null || v === undefined ? '' : Number(v).toFixed(1));
      lines.push(
        `| ${h.hop} | ${h.ip ?? 'no reply'} | ${h.asn ? `AS${h.asn} ` : ''}${h.org ?? ''} | ${h.rdns ?? ''} | ${h.loss_pct === null ? '' : Number(h.loss_pct).toFixed(0) + '%'} | ${f(h.avg_ms)} | ${f(h.best_ms)} | ${f(h.worst_ms)} | ${h.verdict === 'problem' ? 'PROBLEM' : h.verdict === 'ignored' ? 'rate-limited' : 'ok'} |`,
      );
    }
    lines.push(
      '',
      `Destination loss: ${r.dest_loss_pct === null ? 'n/a' : Number(r.dest_loss_pct).toFixed(0) + '%'}.`,
    );
    if (r.problem_hop) {
      const p = d.hops.find((h) => h.hop === r.problem_hop);
      const last = d.hops[d.hops.length - 1];
      if (p && last && p.hop === last.hop)
        lines.push(
          'The path is clean up to the destination, which itself drops the probes sent to it: the loss is at the destination, not on the way.',
        );
      else if (p)
        lines.push(
          `Loss starts at hop ${p.hop} (${p.ip}${p.asn ? `, AS${p.asn} ${p.org ?? ''}` : ''}) and continues to the destination.`,
        );
    }
    lines.push(
      '',
      '_Intermediate hops marked "rate-limited" show loss only on probes addressed to the router itself; later hops are unaffected, so traffic is not being dropped there._',
    );
  }
  return lines.join('\n') + '\n';
}
