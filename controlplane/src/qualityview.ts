// The quality of the pages a browser run reached (tests/quality.ts measures it on the agent): a performance score, accessibility
// problems, page weight and the check's budgets, as one section of the run.
import { fmtBytes, fmtMs, html, type Raw } from './views';

type Impact = 'critical' | 'serious' | 'moderate' | 'minor';
interface Issue {
  rule: string;
  impact: Impact;
  help: string;
  count: number;
  samples?: string[];
  pages?: number;
}
interface Part {
  measure: 'fcpMs' | 'lcpMs' | 'tbtMs' | 'cls';
  value: number;
  score: number;
  weight: number;
}
interface QPage {
  url: string;
  title?: string;
  score?: number;
  parts?: Part[];
  issues?: Issue[];
  truncated?: boolean;
}
interface Budget {
  budget: string;
  what: string;
  value: number;
  limit: number;
  over: boolean;
  text: string;
}
export interface Quality {
  form?: 'mobile' | 'desktop';
  score?: number;
  a11y?: { issues?: Issue[]; total?: number; serious?: number };
  weight?: {
    bytes: number;
    requests: number;
    byType?: Record<string, { bytes: number; requests: number }>;
    thirdParty?: { bytes: number; requests: number; hosts: number };
  };
  budgets?: Budget[];
  over?: string[];
  pages?: QPage[];
}

/** The quality a run recorded, or null for runs without it (older fixtures, quality turned off, other check types). */
export function qualityOf(data: unknown): Quality | null {
  const q = (data as { quality?: unknown } | null)?.quality;
  if (!q || typeof q !== 'object' || Array.isArray(q)) return null;
  return q as Quality;
}

/** Lighthouse's bands: 90 and over is good, 50 to 89 needs work, under 50 is poor. */
export const scoreBand = (s: number) =>
  s >= 90
    ? { cls: 'ok', word: 'Good' }
    : s >= 50
      ? { cls: 'warn', word: 'Needs work' }
      : { cls: 'bad', word: 'Poor' };

const MEASURES: Record<
  Part['measure'],
  { short: string; name: string; fmt: (v: number) => string }
> = {
  fcpMs: { short: 'FCP', name: 'First contentful paint', fmt: (v) => fmtMs(v) },
  lcpMs: { short: 'LCP', name: 'Largest contentful paint', fmt: (v) => fmtMs(v) },
  tbtMs: { short: 'TBT', name: 'Total blocking time', fmt: (v) => fmtMs(v) },
  cls: { short: 'CLS', name: 'Cumulative layout shift', fmt: (v) => v.toFixed(3) },
};
const KINDS: Record<string, string> = {
  html: 'HTML',
  js: 'JavaScript',
  css: 'CSS',
  image: 'Images',
  font: 'Fonts',
  media: 'Video and audio',
  data: 'Data (fetch, XHR)',
  other: 'Other',
};
const IMPACT: Record<Impact, string> = {
  critical: 'bad',
  serious: 'bad',
  moderate: 'warn',
  minor: 'muted',
};

/** A ring that fills to the score; the number and the band's word say it too, so the colour is never the only sign. */
function ring(score: number): Raw {
  const b = scoreBand(score);
  const c = 2 * Math.PI * 22;
  return html`<svg class="qring ${b.cls}" viewBox="0 0 52 52" width="52" height="52" aria-hidden="true"><circle cx="26" cy="26" r="22" class="qr-bg"/><circle cx="26" cy="26" r="22" class="qr-fg" stroke-dasharray="${((score / 100) * c).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 26 26)"/><text x="26" y="31" text-anchor="middle">${score}</text></svg>`;
}

const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return x.pathname || '/';
  } catch {
    return u;
  }
};

export function qualityBody(q: Quality): Raw {
  const pages = q.pages ?? [];
  const issues = q.a11y?.issues ?? [];
  const serious = q.a11y?.serious ?? 0;
  const total = q.a11y?.total ?? 0;
  const w = q.weight;
  const budgets = q.budgets ?? [];
  const scored = pages.filter((p) => p.score !== undefined);
  const types = Object.entries(w?.byType ?? {}).sort((a, b) => b[1].bytes - a[1].bytes);
  const form = q.form === 'mobile' ? 'phone' : 'desktop';
  return html`<div class="qual">
    <div class="qual-tiles">
      <div class="qtile">
        ${q.score !== undefined ? ring(q.score) : html`<span class="qring-none" aria-hidden="true">–</span>`}
        <div><div class="qt-l">Performance score</div>
        ${
          q.score !== undefined
            ? html`<div class="qt-v"><span class="badge ${scoreBand(q.score).cls}">${scoreBand(q.score).word}</span> <span class="sr">${q.score} out of 100</span></div>
        <div class="qt-s">${scored.length > 1 ? `Lowest of ${scored.length} pages, ` : ''}scored against ${form} thresholds</div>`
            : html`<div class="qt-s">This browser did not report first paint, so there is no score.</div>`
        }</div>
      </div>
      <div class="qtile">
        <span class="qbig ${serious ? 'bad' : 'ok'}">${serious}</span>
        <div><div class="qt-l">Accessibility problems</div>
        <div class="qt-s">${serious ? 'serious or critical' : 'nothing serious found'}${total > serious ? `, ${total - serious} minor or moderate` : ''}${pages.length > 1 ? ` on ${pages.length} pages` : ''}</div></div>
      </div>
      <div class="qtile">
        <span class="qbig">${w ? fmtBytes(w.bytes) : '–'}</span>
        <div><div class="qt-l">Page weight</div>
        <div class="qt-s">${w ? `${w.requests} request${w.requests === 1 ? '' : 's'}${w.byType?.js ? `, ${fmtBytes(w.byType.js.bytes)} of JavaScript` : ''}` : ''}</div></div>
      </div>
    </div>

    ${
      budgets.length
        ? html`<h3 class="qh">Budgets</h3><table class="tbl qtbl"><thead><tr><th>Budget</th><th class="n">This run</th><th class="n">Limit</th><th></th></tr></thead><tbody>
      ${budgets.map((b) => html`<tr><td>${b.what[0].toUpperCase() + b.what.slice(1)}</td><td class="n">${budgetValue(b)}</td><td class="n">${budgetLimit(b)}</td><td>${b.over ? html`<span class="badge bad">Over</span>` : html`<span class="badge ok">Within</span>`}</td></tr>`)}</tbody></table>`
        : ''
    }

    ${
      scored.length
        ? html`<h3 class="qh">What the score is made of</h3><div class="qscroll"><table class="tbl qtbl"><thead><tr><th>Page</th>${(['fcpMs', 'lcpMs', 'tbtMs', 'cls'] as const).map((m) => html`<th class="n" title="${MEASURES[m].name}">${MEASURES[m].short}</th>`)}<th class="n">Score</th></tr></thead><tbody>
      ${scored.map(
        (p) =>
          html`<tr><td class="qpage" title="${p.url}">${p.title || pathOf(p.url)}</td>${(
            ['fcpMs', 'lcpMs', 'tbtMs', 'cls'] as const
          ).map((m) => {
            const part = p.parts?.find((x) => x.measure === m);
            if (!part) return html`<td class="n mut" title="Not reported by this browser">–</td>`;
            const b = scoreBand(Math.round(part.score * 100));
            return html`<td class="n"><span class="qdot ${b.cls}" aria-hidden="true"></span>${MEASURES[m].fmt(part.value)}<span class="sr"> (${b.word})</span></td>`;
          })}<td class="n"><b>${p.score}</b></td></tr>`,
      )}</tbody></table></div>
      <p class="qnote">The score follows Lighthouse: each measure is placed on a curve from Google's field data (0.9 at the "good" point, 0.5 at the median) and weighted, first paint 10, largest paint 25, blocking time 30, layout shift 25. Speed Index, which needs a video of the load, is left out. Measures a browser does not report are left out and the rest are weighted up.</p>`
        : ''
    }

    ${
      types.length && w
        ? html`<h3 class="qh">Weight by type</h3><table class="tbl qtbl"><thead><tr><th>Type</th><th class="n">Requests</th><th class="n">Size</th><th class="qbarcol"><span class="sr">Share</span></th></tr></thead><tbody>
      ${types.map(([k, t]) => html`<tr><td>${KINDS[k] ?? k}</td><td class="n">${t.requests}</td><td class="n">${fmtBytes(t.bytes)}</td><td class="qbarcol"><span class="qbar" style="width:${w.bytes ? Math.max(1, Math.round((t.bytes / w.bytes) * 100)) : 0}%"></span></td></tr>`)}
      ${w.thirdParty?.requests ? html`<tr class="qthird"><td>From other sites</td><td class="n">${w.thirdParty.requests}</td><td class="n">${fmtBytes(w.thirdParty.bytes)}</td><td class="mut">${w.thirdParty.hosts} host${w.thirdParty.hosts === 1 ? '' : 's'}</td></tr>` : ''}</tbody></table>
      <p class="qnote">Bytes on the wire: each response as sent (compressed) with its headers.</p>`
        : ''
    }

    ${
      issues.length
        ? html`<h3 class="qh">Accessibility</h3><div class="qscroll"><table class="tbl qtbl"><thead><tr><th>Impact</th><th>Problem</th><th class="n">Found</th><th class="qex">For example</th></tr></thead><tbody>
      ${issues.map((i) => html`<tr><td><span class="badge ${IMPACT[i.impact] ?? 'muted'}">${i.impact}</span></td><td>${i.help}<div class="mut mono qrule">${i.rule}${i.pages && i.pages > 1 ? ` · on ${i.pages} pages` : ''}</div><div class="qsm">${(i.samples ?? []).map((s) => html`<div class="mono qsample">${s}</div>`)}</div></td><td class="n">${i.count}</td><td class="qex">${(i.samples ?? []).map((s) => html`<div class="mono qsample">${s}</div>`)}</td></tr>`)}</tbody></table></div>`
        : pages.length
          ? html`<h3 class="qh">Accessibility</h3><p class="qnote">No problems found by these rules.</p>`
          : ''
    }
    ${pages.length ? html`<p class="qnote">Accessibility is checked with VantageProbe's own rules for the common WCAG 2.1 AA failures (text alternatives, labels, names, language, title, zoom, contrast, keyboard order, hidden focus, ids that labels point at, heading order). It is a quick check after each page, not a full audit: frames, shadow DOM and what only a person can judge are not covered.${pages.some((p) => p.truncated) ? ' Contrast was checked on the first 2,000 text elements of a long page.' : ''}</p>` : ''}
  </div>`;
}

function budgetValue(b: Budget): string {
  if (b.budget.endsWith('_kb')) return fmtBytes(b.value * 1024);
  return String(b.value);
}
function budgetLimit(b: Budget): string {
  // the limit as it was set: 1000 KB stays 1000 KB, 2560 KB reads 2.5 MB
  if (b.budget.endsWith('_kb'))
    return b.limit >= 1024 ? `${Number((b.limit / 1024).toFixed(1))} MB` : `${b.limit} KB`;
  if (b.budget === 'perf_score') return `at least ${b.limit}`;
  return `at most ${b.limit}`;
}

/** A line for the run's header: what went over budget, when the run still passed (budgets warn unless they are a requirement). */
export function overBudgetNote(q: Quality | null, status: string): Raw | '' {
  if (!q?.over?.length || status !== 'passed') return '';
  return html`<div class="note qover" role="status"><b>Over budget.</b> ${q.over.join('; ')}. The run still passed: the check's budgets warn. Make them a requirement in the check's settings to fail runs that go over.</div>`;
}
