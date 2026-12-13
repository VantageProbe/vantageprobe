import type { FailureStory } from './explain';
import { failureCard } from './explaincard';
import { runError } from './failurereason';
import type { PagePerfRow, RunRow, VisualResultRow } from './dbtypes';
import { fmtMs, html, type Raw } from './views';
import { perfBody, visualCard } from './pages.runblocks';
import { overBudgetNote, qualityBody, qualityOf } from './qualityview';

/** What a browser run keeps besides its timings, in the place the run is looked at: the transaction view of the check. */
export interface RunDetailsData {
  run: RunRow;
  files: { shots: string[]; videos: string[]; traces: string[] };
  perf?: PagePerfRow[];
  visual?: VisualResultRow[];
  why?: string;
  changes?: string;
  story?: FailureStory | null;
  /** The network of this run on a line (see networkStrip). */
  net?: Raw | '';
  /** A browser check that measures page quality (not turned off): a run without it says why. */
  expectQuality?: boolean;
}

interface LocatorFallback {
  step: string;
  primary: string;
  used: string;
}

/** A section of the run that opens and closes; the open ones are remembered (public/txview.js). */
const fold = (id: string, title: string, count: number | null, body: Raw | string, open = true) =>
  html`<details class="txsec" data-sec="${id}" ${open ? 'open' : ''}><summary><span class="txsec-title">${title}</span>${count === null ? '' : html`<span class="txsec-n">${count}</span>`}</summary>${body}</details>`;

/** Steps that were timed together: a journey read in its own words (Log in, Checkout) and not step by step. */
function groupsCard(groups: { group: string; steps: number; ms: number }[]): Raw {
  return html`<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Group</th><th class="n">Steps</th><th class="n">Time</th></tr></thead><tbody>
    ${groups.map((g) => html`<tr><td style="padding-left:18px"><b>${g.group}</b></td><td class="n">${g.steps}</td><td class="n">${fmtMs(g.ms)}</td></tr>`)}</tbody></table></div>`;
}

/** The target each step actually used: the first way of finding it is the one to keep working, so a later one in use is the thing to look at. */
function selectorsCard(
  rows: { step: string; used: string; index: number; matches: number }[],
): Raw {
  return html`<div class="card flush"><table class="tbl"><thead><tr><th style="padding-left:18px">Step</th><th>Target that found it</th><th></th></tr></thead><tbody>
    ${rows.map((x) => html`<tr><td style="padding-left:18px" class="mono">${x.step}</td><td class="mono">${x.used}</td><td>${x.index > 0 ? html`<span class="badge warn">Fallback ${x.index + 1}</span>` : html`<span class="mut">First choice</span>`}</td></tr>`)}</tbody></table></div>`;
}

export function runDetails(d: RunDetailsData, canEdit: boolean): Raw {
  const r = d.run;
  const extra = r.extra ?? {};
  const fallbacks = (extra.data?.locator_fallbacks ?? []) as LocatorFallback[];
  const groups = (Array.isArray(extra.data?.groups) ? extra.data.groups : []) as {
    group: string;
    steps: number;
    ms: number;
  }[];
  const selectors = (Array.isArray(extra.data?.selectors) ? extra.data.selectors : []) as {
    step: string;
    used: string;
    index: number;
    matches: number;
  }[];
  const hasEvidence = !!r.report_path || d.files.shots.length > 0 || d.files.videos.length > 0;
  const body = (r.extra?.data && typeof r.extra.data === 'object' ? r.extra.data : {}) as Record<
    string,
    unknown
  >;
  // what the test printed is its own section; the rest of what the check recorded is listed under it
  const log = typeof body.log === 'string' ? body.log : '';
  const rest = Object.fromEntries(
    Object.entries(body).filter(
      ([k, v]) =>
        k !== 'log' && k !== 'selectors' && k !== 'groups' && k !== 'quality' && v !== undefined,
    ),
  );
  const kept = Object.keys(rest);
  const quality = qualityOf(body);
  return html`
    ${d.net ?? ''}${
      d.story
        ? failureCard(d.story, { error: r.error })
        : html`${runError(r.error, r.extra?.data?.failed_phase)}
    ${d.why ? html`<div class="note" role="status"><b>What this points at.</b> ${d.why}</div>` : ''}${d.changes ? html`<div class="note" role="status">${d.changes}. <a href="/changes">See changes</a></div>` : ''}`
    }
    ${
      fallbacks.length
        ? html`<div class="note" role="status"><b>This run passed some steps through a fallback locator.</b> The first way of finding the target no longer matched, so the next one was used. Update the primary target in the no-code editor.
      <ul style="margin:6px 0 0">${fallbacks.map((f) => html`<li><span class="mono">${f.step}</span>: <span class="mono">${f.primary}</span> → <span class="mono">${f.used}</span></li>`)}</ul></div>`
        : ''
    }
    ${overBudgetNote(quality, r.status)}
    ${
      quality
        ? fold(
            'quality',
            'Page quality',
            null,
            html`<div class="card">${qualityBody(quality)}</div>`,
          )
        : d.expectQuality && r.status !== 'skipped'
          ? html`<div class="note" role="status"><b>No page quality for this run.</b> The fixture in the tests repository (monitor-fixture.ts) did not measure it, which happens when the repository was made before page quality was added, or the test stopped before reaching a page. VantageProbe brings the fixture up to date when it starts; runs after the agents pick it up show the score, accessibility and page weight. It can be turned off per check under Browser settings.</div>`
          : ''
    }
    ${d.perf?.length ? fold('perf', 'Web vitals and page timing', d.perf.length, perfBody(d.perf)) : ''}
    ${d.visual?.length ? fold('visual', 'Visual comparison', d.visual.length, visualCard(d.visual, r, canEdit)) : ''}
    ${groups.length ? fold('groups', 'Step groups', groups.length, groupsCard(groups), false) : ''}
    ${
      selectors.length
        ? fold(
            'selectors',
            'Which target found each step',
            selectors.length,
            selectorsCard(selectors),
            selectors.some((x) => x.index > 0 || x.matches > 1),
          )
        : ''
    }
    ${log ? fold('output', 'Test output', null, html`<div class="card"><pre class="testlog" tabindex="0" aria-label="What the test printed">${log}</pre></div>`, r.status === 'failed') : ''}
    ${kept.length ? fold('data', 'Everything the check recorded', null, html`<div class="card"><pre>${JSON.stringify(rest, null, 2)}</pre></div>`, false) : ''}

    ${
      hasEvidence
        ? fold(
            'evidence',
            'Evidence',
            d.files.videos.length + d.files.shots.length || null,
            html`<div class="card">
      ${
        r.report_path
          ? html`<p style="margin-top:0"><a class="btn pri" href="/artifacts/${r.report_path}" target="_blank">Open the Playwright report</a>
        ${d.files.traces.map((t) => html` <a class="btn" href="/artifacts/${r.uid}/${t}">Download the trace</a>`)}<span class="mut" style="margin-left:8px">the trace viewer shows every step, request and screenshot of this run</span></p>`
          : ''
      }
      ${d.files.videos.map((v) => html`<video controls preload="metadata" style="max-width:640px;width:100%;display:block;margin-bottom:12px" src="/artifacts/${r.uid}/${v}"></video>`)}
      <div class="shots">${d.files.shots.map((s) => html`<a href="/artifacts/${r.uid}/${s}" target="_blank"><img class="shot" loading="lazy" src="/artifacts/${r.uid}/${s}" alt="screenshot"></a>`)}</div></div>`,
          )
        : fold(
            'evidence',
            'Evidence',
            null,
            html`<p class="mut small emptyline">No screenshots, video or trace for this run. Failed runs keep their evidence; a passing run keeps the screenshots its test takes, and a picture after every step when the browser setting Filmstrip is on.</p>`,
          )
    }`;
}
