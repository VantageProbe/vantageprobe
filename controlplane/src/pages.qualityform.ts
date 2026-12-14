// The browser check's page quality settings: measured unless turned off, with optional budgets that warn or fail the run.
import type { CheckRow } from './dbtypes';
import { html, raw, type Raw } from './views';

const FIELDS: { k: string; label: string; unit: string; placeholder: string }[] = [
  { k: 'page_kb', label: 'Page weight', unit: 'KB', placeholder: '2048' },
  { k: 'js_kb', label: 'JavaScript', unit: 'KB', placeholder: '500' },
  { k: 'css_kb', label: 'CSS', unit: 'KB', placeholder: '100' },
  { k: 'image_kb', label: 'Images', unit: 'KB', placeholder: '1000' },
  { k: 'font_kb', label: 'Fonts', unit: 'KB', placeholder: '200' },
  { k: 'third_party_kb', label: 'From other sites', unit: 'KB', placeholder: '300' },
  { k: 'requests', label: 'Requests', unit: 'at most', placeholder: '80' },
  { k: 'perf_score', label: 'Performance score', unit: 'at least, 0 to 100', placeholder: '90' },
  { k: 'a11y_issues', label: 'Serious accessibility problems', unit: 'at most', placeholder: '0' },
];

/** What the quality settings come to, in a few words, for a folded panel's summary. */
export function qualitySummary(c: CheckRow | null | undefined): string {
  const cfg = (c?.config ?? {}) as Record<string, unknown>;
  const budgets = (cfg.budgets && typeof cfg.budgets === 'object' ? cfg.budgets : {}) as Record<
    string,
    unknown
  >;
  const set = FIELDS.filter((f) => budgets[f.k] !== undefined).length;
  if (cfg.quality === false) return 'quality not measured';
  return set
    ? `${set} budget${set === 1 ? '' : 's'}, ${cfg.budget_enforce === 'fail' ? 'fail the run' : 'warn'}`
    : 'quality measured';
}

/** Whether the quality settings say anything beyond the default (so the panel opens). */
export function qualitySet(c: CheckRow | null | undefined): boolean {
  const cfg = (c?.config ?? {}) as Record<string, unknown>;
  return (
    cfg.quality === false ||
    !!(cfg.budgets && typeof cfg.budgets === 'object' && Object.keys(cfg.budgets).length)
  );
}

export function qualityFields(c: CheckRow | null | undefined): Raw {
  const cfg = (c?.config ?? {}) as Record<string, unknown>;
  const off = cfg.quality === false;
  const budgets = (cfg.budgets && typeof cfg.budgets === 'object' ? cfg.budgets : {}) as Record<
    string,
    unknown
  >;
  const set = FIELDS.filter((f) => budgets[f.k] !== undefined).length;
  const fail = cfg.budget_enforce === 'fail';
  const summary = off
    ? 'not measured'
    : set
      ? `${set} budget${set === 1 ? '' : 's'}, ${fail ? 'fail the run' : 'warn'}`
      : 'measured, no budgets';
  return html`<div class="subsec" id="quality" data-summary="${summary}"><h3>Page quality and budgets</h3>
    <div class="hint">Every page the test reaches gets an accessibility check, a performance score (Lighthouse's scoring) and its weight, shown on each run. The time this takes is left out of the run's timings. Budgets are limits on those numbers; leave one empty for no limit.</div>
    <label class="optrow"><input type="checkbox" name="cfg_quality_off" ${off ? raw('checked') : ''}> <span><b>Do not measure page quality</b><span class="hint">For a test whose pages you do not own, or to save a few hundred milliseconds of agent time per page.</span></span></label>
    <div class="qform">${FIELDS.map((f) => html`<div><label for="b_${f.k}">${f.label} <small>(${f.unit})</small></label><input type="number" id="b_${f.k}" name="cfg_budget_${f.k}" min="0" ${f.k === 'perf_score' ? raw('max="100"') : ''} step="any" placeholder="${f.placeholder}" value="${budgets[f.k] === undefined ? '' : String(budgets[f.k])}"></div>`)}</div>
    <div><label for="b_enforce">When a run goes over a budget</label><select id="b_enforce" name="cfg_budget_enforce"><option value="warn">Warn on the run (it still passes)</option><option value="fail" ${fail ? raw('selected') : ''}>Fail the run</option></select></div>
  </div>`;
}
