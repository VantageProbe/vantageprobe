// Quality of a page a browser test visited: accessibility problems, a performance score and page weight, checked against the
// check's budgets. Everything here is in-house (no third-party audit library) and runs on the agent with the test.
//
// - auditPage runs inside the page (page.evaluate): it must not use anything outside its own body.
// - perfScore follows Lighthouse's published scoring (log-normal curves through a "good" and a "median" control point, weighted)
//   without Speed Index, which needs a video of the load; its weight is shared out over the other measures.
// - The weight comes from the requests the browser finished: bytes on the wire (body as sent plus headers).

export type Impact = 'critical' | 'serious' | 'moderate' | 'minor';
export type A11yIssue = { rule: string; impact: Impact; help: string; count: number; samples: string[] };
export type PageAudit = { url: string; title: string; issues: A11yIssue[]; checked: number; truncated: boolean };

/** Runs in the page. Returns the accessibility problems it finds on the current document (not inside frames or shadow roots). */
export function auditPage(): PageAudit {
  const MAX_SAMPLES = 3;
  const MAX_TEXT_NODES = 2000;
  const found = new Map<string, { impact: Impact; help: string; count: number; samples: string[] }>();
  const describe = (el: Element) => {
    // What the element is, without any value it holds (a typed password must never leave the page).
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id.slice(0, 40)}` : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.').slice(0, 40)}` : '';
    const attrs = ['name', 'type', 'role', 'href', 'src']
      .map((a) => {
        const v = el.getAttribute(a);
        if (!v) return '';
        return ` ${a}="${v.startsWith('data:') ? 'data:…' : v.split('?')[0].slice(0, 60)}"`;
      })
      .join('');
    const text = tag === 'html' || tag === 'body' ? '' : (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
    return `<${tag}${id}${cls}${attrs}>${text ? ` ${text}` : ''}`;
  };
  const add = (rule: string, impact: Impact, help: string, el?: Element) => {
    const f = found.get(rule) ?? { impact, help, count: 0, samples: [] };
    f.count++;
    if (el && f.samples.length < MAX_SAMPLES) f.samples.push(describe(el));
    found.set(rule, f);
  };
  const visible = (el: Element) => {
    if (!(el instanceof HTMLElement) && !(el instanceof SVGElement)) return false;
    if (el.closest('[hidden],[aria-hidden="true"]')) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  };
  const byIdText = (ids: string) =>
    ids
      .split(/\s+/)
      .map((i) => (i ? document.getElementById(i)?.textContent ?? '' : ''))
      .join(' ')
      .trim();
  const nameOf = (el: Element): string => {
    const aria = el.getAttribute('aria-label')?.trim();
    if (aria) return aria;
    const lb = el.getAttribute('aria-labelledby');
    if (lb && byIdText(lb)) return byIdText(lb);
    if (el instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(el.type)) return el.value || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : '');
    if (el instanceof HTMLInputElement && el.type === 'image') return el.alt ?? '';
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) {
      const t = [...labels].map((l) => l.textContent ?? '').join(' ').trim();
      if (t) return t;
    }
    const text = [...el.childNodes]
      .map((n) => {
        if (n.nodeType === 3) return n.textContent ?? '';
        if (!(n instanceof Element) || n.getAttribute('aria-hidden') === 'true') return '';
        if (n instanceof HTMLImageElement) return n.alt ?? '';
        if (n instanceof SVGElement) return n.getAttribute('aria-label') ?? n.querySelector('title')?.textContent ?? '';
        return nameOf(n);
      })
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) return text;
    return el.getAttribute('title')?.trim() || (el as HTMLInputElement).placeholder?.trim() || '';
  };

  // The document: a language for screen readers and a title for tabs and history.
  if (!document.documentElement.getAttribute('lang')?.trim()) add('html-has-lang', 'serious', 'The page does not say which language it is in (lang on <html>).', document.documentElement);
  if (!document.title.trim()) add('document-title', 'serious', 'The page has no title.');
  const vp = document.querySelector('meta[name="viewport"]')?.getAttribute('content') ?? '';
  const max = /maximum-scale\s*=\s*([\d.]+)/i.exec(vp);
  if (/user-scalable\s*=\s*(no|0)\b/i.test(vp) || (max && Number(max[1]) < 2)) add('meta-viewport', 'serious', 'The page stops people from zooming in.', document.querySelector('meta[name="viewport"]') ?? undefined);

  for (const img of document.querySelectorAll('img')) {
    if (!visible(img) || ['presentation', 'none'].includes(img.getAttribute('role') ?? '')) continue;
    if (!img.hasAttribute('alt') && !img.getAttribute('aria-label') && !img.getAttribute('aria-labelledby') && !img.title) add('image-alt', 'critical', 'An image has no text alternative (alt).', img);
  }
  for (const el of document.querySelectorAll('[role="img"], input[type="image"]')) {
    if (visible(el) && !nameOf(el)) add('image-alt', 'critical', 'An image has no text alternative (alt).', el);
  }
  for (const el of document.querySelectorAll('input, select, textarea')) {
    const t = (el as HTMLInputElement).type;
    if (el instanceof HTMLInputElement && ['hidden', 'submit', 'button', 'reset', 'image'].includes(t)) continue;
    if (visible(el) && !nameOf(el)) add('label', 'critical', 'A form field has no label.', el);
  }
  for (const el of document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"], input[type="reset"]')) {
    if (visible(el) && !nameOf(el)) add('button-name', 'critical', 'A button has no name a screen reader can say.', el);
  }
  for (const el of document.querySelectorAll('a[href], [role="link"]')) {
    if (visible(el) && !nameOf(el)) add('link-name', 'serious', 'A link has no name a screen reader can say.', el);
  }
  for (const el of document.querySelectorAll('iframe, frame')) {
    if (visible(el) && !el.getAttribute('title')?.trim() && !el.getAttribute('aria-label')?.trim()) add('frame-title', 'serious', 'A frame has no title.', el);
  }
  for (const el of document.querySelectorAll('[tabindex]')) {
    if (Number(el.getAttribute('tabindex')) > 0) add('tabindex', 'serious', 'An element jumps the keyboard order (tabindex above 0).', el);
  }
  const focusable = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';
  for (const el of document.querySelectorAll('[aria-hidden="true"]')) {
    const inside = [el, ...el.querySelectorAll(focusable)].find((x) => x.matches(focusable) && x.getAttribute('tabindex') !== '-1');
    if (inside) add('aria-hidden-focus', 'serious', 'A hidden element can still be reached with the keyboard.', inside);
  }
  // Ids that labels and ARIA point at must be unique, or the wrong element is named.
  const referenced = new Set<string>();
  for (const el of document.querySelectorAll('label[for], [aria-labelledby], [aria-describedby], [aria-controls]')) {
    for (const a of ['for', 'aria-labelledby', 'aria-describedby', 'aria-controls']) for (const id of (el.getAttribute(a) ?? '').split(/\s+/)) if (id) referenced.add(id);
  }
  for (const id of referenced) {
    const all = document.querySelectorAll(`[id="${CSS.escape(id)}"]`);
    if (all.length > 1) add('duplicate-id-aria', 'serious', 'Two elements share an id that a label or ARIA attribute points at.', all[1]);
  }
  let last = 0;
  for (const h of document.querySelectorAll('h1, h2, h3, h4, h5, h6, [role="heading"]')) {
    if (!visible(h)) continue;
    const level = h.getAttribute('role') === 'heading' ? Number(h.getAttribute('aria-level') ?? 2) : Number(h.tagName[1]);
    if (last && level > last + 1) add('heading-order', 'moderate', 'A heading level is skipped (for example h2 straight to h4).', h);
    last = level;
  }

  // Text contrast (WCAG 2 AA): 4.5:1, or 3:1 for large text. The background is found by walking up to the first solid colour; text over
  // a picture or gradient is skipped because its background cannot be known from styles.
  type RGBA = [number, number, number, number];
  const parse = (c: string): RGBA | undefined => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return undefined;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3] + under[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map((i) => (top[i] * top[3] + under[i] * under[3] * (1 - top[3])) / a).concat(a) as RGBA;
  };
  const lum = (c: RGBA) => {
    const ch = [c[0], c[1], c[2]].map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const background = (el: Element): RGBA | undefined => {
    const layers: RGBA[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.backgroundImage && s.backgroundImage !== 'none') return undefined;
      const c = parse(s.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 1) break;
      }
    }
    let bg: RGBA = [255, 255, 255, 1]; // the canvas behind everything
    for (let i = layers.length - 1; i >= 0; i--) bg = over(layers[i], bg);
    return bg;
  };
  let checked = 0;
  let truncated = false;
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
  const seen = new Set<Element>();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n.parentElement;
    if (!el || seen.has(el) || !(n.textContent ?? '').trim()) continue;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'OPTION'].includes(el.tagName)) continue;
    seen.add(el);
    if (checked >= MAX_TEXT_NODES) {
      truncated = true;
      break;
    }
    if (!visible(el)) continue;
    if ((el as HTMLElement).closest('button:disabled, input:disabled, select:disabled, textarea:disabled, [aria-disabled="true"]')) continue;
    checked++;
    const s = getComputedStyle(el);
    if (Number(s.opacity) === 0) continue;
    const fg = parse(s.color);
    const bg = background(el);
    if (!fg || !bg) continue;
    const text = over(fg, bg);
    const [a, b] = [lum(text), lum(bg)].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    const px = Number.parseFloat(s.fontSize);
    const large = px >= 24 || (px >= 18.66 && Number(s.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) add('color-contrast', 'serious', `Text is hard to read against its background (below ${large ? '3' : '4.5'}:1).`, el);
  }

  const order: Impact[] = ['critical', 'serious', 'moderate', 'minor'];
  const issues = [...found.entries()]
    .map(([rule, f]) => ({ rule, ...f }))
    .sort((x, y) => order.indexOf(x.impact) - order.indexOf(y.impact) || y.count - x.count);
  return { url: location.origin + location.pathname, title: document.title.slice(0, 120), issues, checked, truncated };
}

// ---- performance score ----

export type FormFactor = 'mobile' | 'desktop';
export type Vitals = { fcpMs?: number; lcpMs?: number; tbtMs?: number; cls?: number };
type Curve = { p10: number; median: number; weight: number };
// Lighthouse 10 to 12 control points and weights (Speed Index left out: its 10 is shared over the rest).
export const CURVES: Record<FormFactor, Record<keyof Vitals, Curve>> = {
  mobile: { fcpMs: { p10: 1800, median: 3000, weight: 10 }, lcpMs: { p10: 2500, median: 4000, weight: 25 }, tbtMs: { p10: 200, median: 600, weight: 30 }, cls: { p10: 0.1, median: 0.25, weight: 25 } },
  desktop: { fcpMs: { p10: 934, median: 1600, weight: 10 }, lcpMs: { p10: 1200, median: 2400, weight: 25 }, tbtMs: { p10: 150, median: 350, weight: 30 }, cls: { p10: 0.1, median: 0.25, weight: 25 } },
};

// Abramowitz and Stegun 7.1.26, as Lighthouse uses (error below 1.5e-7).
const erf = (x: number) => {
  const sign = Math.sign(x);
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return sign * (1 - y * Math.exp(-ax * ax));
};

/** The 0 to 1 score of one measure: 0.9 at the "good" point, 0.5 at the median, on a log-normal curve. */
export function logNormalScore(c: { p10: number; median: number }, value: number): number {
  if (value <= 0) return 1;
  const INVERSE_ERFC_ONE_FIFTH = 0.9061938024368232;
  const xLogRatio = Math.log(Math.max(Number.MIN_VALUE, value / c.median));
  const p10LogRatio = -Math.log(Math.max(Number.MIN_VALUE, c.p10 / c.median));
  const standardized = (xLogRatio * INVERSE_ERFC_ONE_FIFTH) / p10LogRatio;
  const pct = (1 - erf(standardized)) / 2;
  if (value <= c.p10) return Math.max(0.9, Math.min(1, pct));
  if (value <= c.median) return Math.max(0.5, Math.min(0.89999999999999, pct));
  return Math.max(0, Math.min(0.49999999999999, pct));
}

export type ScorePart = { measure: keyof Vitals; value: number; score: number; weight: number };
/** A 0 to 100 score from the measures the browser gave; undefined without first paint (Firefox and WebKit lack some measures: the weights are shared over the ones present). */
export function perfScore(v: Vitals, form: FormFactor): { score: number; parts: ScorePart[] } | undefined {
  if (v.fcpMs === undefined) return undefined;
  const parts: ScorePart[] = [];
  for (const [k, c] of Object.entries(CURVES[form]) as Array<[keyof Vitals, Curve]>) {
    const value = v[k];
    if (value === undefined || !Number.isFinite(value)) continue;
    parts.push({ measure: k, value, score: Math.round(logNormalScore(c, value) * 100) / 100, weight: c.weight });
  }
  const total = parts.reduce((s, p) => s + p.weight, 0);
  const score = parts.reduce((s, p) => s + logNormalScore(CURVES[form][p.measure], p.value) * p.weight, 0) / total;
  return { score: Math.round(score * 100), parts };
}

/** Total blocking time: the part of every long task over 50 ms, counted from first paint (Lighthouse stops at "interactive"; here it is the end of the step). */
export function blockingTime(tasks: Array<{ start: number; ms: number }>, fcpMs: number | undefined): number {
  // As Lighthouse's calculateSumOfBlockingTime: a task is clipped to the window, then whatever of it is over 50 ms counts.
  let tbt = 0;
  const from = fcpMs ?? 0;
  for (const t of tasks) {
    const clipped = t.start + t.ms - Math.max(t.start, from);
    if (clipped > 50) tbt += clipped - 50;
  }
  return Math.round(tbt);
}

// ---- weight ----

export type Weight = { bytes: number; requests: number; byType: Record<string, { bytes: number; requests: number }>; thirdParty: { bytes: number; requests: number; hosts: number } };
export const kindOf = (resourceType: string) =>
  ({ script: 'js', stylesheet: 'css', image: 'image', font: 'font', document: 'html', media: 'media', fetch: 'data', xhr: 'data' })[resourceType] ?? 'other';
/** The site a host belongs to (the last two labels, three under a two-letter country code with a common second level such as co.uk). */
export function siteOf(host: string): string {
  if (/^[\d.]+$|:/.test(host)) return host;
  const p = host.toLowerCase().split('.');
  const n = p.length >= 3 && p[p.length - 1].length === 2 && /^(co|com|net|org|gov|ac|edu|ne|or|go)$/.test(p[p.length - 2]) ? 3 : 2;
  return p.slice(-n).join('.');
}
export function newWeight(): Weight {
  return { bytes: 0, requests: 0, byType: {}, thirdParty: { bytes: 0, requests: 0, hosts: 0 } };
}
export function addRequest(w: Weight, r: { resourceType: string; bytes: number; host: string }, firstParty: string | undefined, hosts: Set<string>) {
  w.bytes += r.bytes;
  w.requests++;
  const k = kindOf(r.resourceType);
  const t = (w.byType[k] ??= { bytes: 0, requests: 0 });
  t.bytes += r.bytes;
  t.requests++;
  if (firstParty && siteOf(r.host) !== firstParty) {
    w.thirdParty.bytes += r.bytes;
    w.thirdParty.requests++;
    hosts.add(r.host);
    w.thirdParty.hosts = hosts.size;
  }
}

// ---- budgets ----

export type Budgets = Partial<Record<'page_kb' | 'js_kb' | 'css_kb' | 'image_kb' | 'font_kb' | 'third_party_kb' | 'requests' | 'perf_score' | 'a11y_issues', number>>;
export type BudgetResult = { budget: keyof Budgets; what: string; value: number; limit: number; over: boolean; text: string };
const kb = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
const kbLimit = (k: number) => (k >= 1024 ? `${(k / 1024).toFixed(k % 1024 ? 1 : 0)} MB` : `${k} KB`);

/** Each budget the check set, with the run's value and whether it went over. */
export function checkBudgets(b: Budgets, w: Weight, score: number | undefined, a11ySerious: number | undefined): BudgetResult[] {
  const out: BudgetResult[] = [];
  const size = (budget: keyof Budgets, what: string, bytes: number | undefined) => {
    const limit = b[budget];
    if (limit === undefined || !(limit > 0) || bytes === undefined) return;
    const over = bytes > limit * 1024;
    out.push({ budget, what, value: Math.round(bytes / 1024), limit, over, text: `${what} ${kb(bytes)} (budget ${kbLimit(limit)})` });
  };
  size('page_kb', 'page weight', w.bytes);
  size('js_kb', 'JavaScript', w.byType.js?.bytes ?? 0);
  size('css_kb', 'CSS', w.byType.css?.bytes ?? 0);
  size('image_kb', 'images', w.byType.image?.bytes ?? 0);
  size('font_kb', 'fonts', w.byType.font?.bytes ?? 0);
  size('third_party_kb', 'third-party', w.thirdParty.bytes);
  if (b.requests && b.requests > 0) out.push({ budget: 'requests', what: 'requests', value: w.requests, limit: b.requests, over: w.requests > b.requests, text: `${w.requests} requests (budget ${b.requests})` });
  if (b.perf_score !== undefined && b.perf_score > 0 && score !== undefined)
    out.push({ budget: 'perf_score', what: 'performance score', value: score, limit: b.perf_score, over: score < b.perf_score, text: `performance score ${score} (budget at least ${b.perf_score})` });
  if (b.a11y_issues !== undefined && b.a11y_issues >= 0 && a11ySerious !== undefined)
    out.push({ budget: 'a11y_issues', what: 'accessibility problems', value: a11ySerious, limit: b.a11y_issues, over: a11ySerious > b.a11y_issues, text: `${a11ySerious} serious accessibility problems (budget ${b.a11y_issues})` });
  return out;
}

/** Reads MONITOR_BUDGETS: a JSON object of budget name to number. Anything else is ignored. */
export function parseBudgets(raw: string | undefined): Budgets {
  const out: Budgets = {};
  if (!raw) return out;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    for (const k of ['page_kb', 'js_kb', 'css_kb', 'image_kb', 'font_kb', 'third_party_kb', 'requests', 'perf_score', 'a11y_issues'] as const) {
      const n = Number(o[k]);
      if (o[k] !== undefined && o[k] !== '' && o[k] !== null && Number.isFinite(n) && n >= 0) out[k] = n;
    }
  } catch {
    /* a broken setting means no budgets, never a broken run */
  }
  return out;
}
