import { html, type Raw } from './views';
import { effectiveSettings, type BrowserSettings } from './browsersettings';

/**
 * Which timeout and which screenshot setting wins for a browser check. Several places say something about it (the check, the test's own
 * file, the repository's Playwright configuration, the agent), and until now the only way to learn the order was to run into it. This
 * reads the test and the configuration and says, in one place, what applies and where each value comes from.
 */

export interface Setting {
  /** Milliseconds, or null when nothing limits it. */
  ms: number | null;
  from: string;
}
export interface SpecSettings {
  found: boolean;
  configFound: boolean;
  test: Setting & { slow: boolean };
  action: Setting;
  navigation: Setting;
  expect: Setting;
  usesShot: boolean;
  screenshotOption: string | null;
}

const num = (s: string) => Number(s.replace(/_/g, ''));
const first = (text: string, re: RegExp): number | null => {
  const m = re.exec(text);
  return m ? num(m[1]) : null;
};

// What Playwright does when nothing says otherwise.
const DEFAULT_TEST_MS = 30_000;
const DEFAULT_EXPECT_MS = 5_000;

/** Reads the test file and the configuration (either may be missing). */
export function parseSettings(spec: string | null, config: string | null): SpecSettings {
  const s = spec ?? '';
  const c = config ?? '';
  // in the test file: test.setTimeout(), test.describe.configure({ timeout }), test.use({ actionTimeout, navigationTimeout })
  const specTest =
    first(s, /test\.setTimeout\(\s*([\d_]+)\s*\)/) ??
    first(s, /test\.describe\.configure\(\s*\{[^}]*?\btimeout:\s*([\d_]+)/);
  const cfgTest = first(c, /^\s*timeout:\s*([\d_]+)/m);
  const slow = /test\.slow\(/.test(s);
  const pick = (specV: number | null, cfgV: number | null, dflt: number | null): Setting =>
    specV !== null
      ? { ms: specV, from: 'the test file' }
      : cfgV !== null
        ? { ms: cfgV, from: 'playwright.config.ts' }
        : { ms: dflt, from: dflt === null ? 'nothing sets it' : "Playwright's default" };
  const test = pick(specTest, cfgTest, DEFAULT_TEST_MS);
  const expectCfg = first(c, /expect:\s*\{[^}]*?\btimeout:\s*([\d_]+)/);
  const shot = /screenshot:\s*['"]([a-z-]+)['"]/.exec(c);
  return {
    found: spec !== null,
    configFound: config !== null,
    test: { ...test, slow },
    action: pick(
      first(s, /test\.use\(\s*\{[^}]*?\bactionTimeout:\s*([\d_]+)/),
      first(c, /\bactionTimeout:\s*([\d_]+)/),
      null,
    ),
    navigation: pick(
      first(s, /test\.use\(\s*\{[^}]*?\bnavigationTimeout:\s*([\d_]+)/),
      first(c, /\bnavigationTimeout:\s*([\d_]+)/),
      null,
    ),
    expect: pick(null, expectCfg, DEFAULT_EXPECT_MS),
    usesShot: /\bshot\(|"shot":\s*true|"action":\s*"screenshot"/.test(s),
    screenshotOption: shot ? shot[1] : null,
  };
}

/**
 * Lays the choices (the check's own, then the team's) over what the test and the repository's configuration say. A limit the test file sets itself
 * (test.setTimeout, test.use) still beats a choice, since it is more specific; a choice beats the repository's configuration.
 */
export function applyChoices(
  st: SpecSettings,
  config: Record<string, unknown> | null | undefined,
  team: BrowserSettings | null | undefined,
): SpecSettings {
  const eff = effectiveSettings(config, team);
  const take = (key: string, now: Setting): Setting => {
    const e = eff[key];
    if (e.source === 'built-in' || now.from === 'the test file') return now;
    return {
      ms: Number(e.value) * 1000,
      from: e.source === 'check' ? 'this check’s browser settings' : 'the team’s browser defaults',
    };
  };
  const out = {
    ...st,
    test: { ...st.test, ...take('pw_timeout_test', st.test) },
    action: take('pw_timeout_action', st.action),
    navigation: take('pw_timeout_navigation', st.navigation),
    expect: take('pw_timeout_expect', st.expect),
  };
  return out;
}

export function screenshotChoice(
  config: Record<string, unknown> | null | undefined,
  team: BrowserSettings | null | undefined,
): 'all' | 'failure' | null {
  const e = effectiveSettings(config, team).pw_screenshots;
  return e.source === 'built-in' ? null : (e.value as 'all' | 'failure');
}

export interface CheckSide {
  timeout_seconds: number;
  /** Which screenshots the test takes are kept, when the check or the team chose; null leaves it to the agent. */
  screenshots?: 'all' | 'failure' | null;
  /** "Compare screenshots with a baseline": every screenshot the test takes is kept. */
  visual: boolean;
  /** When a picture of the page is kept after every step (the browser setting Filmstrip). */
  filmstrip?: 'off' | 'manual' | 'always';
}

export interface Explained {
  rows: { topic: string; value: string; source: string; note?: string }[];
  /** The one sentence about which ends the run. */
  verdict: string;
  warnings: string[];
  /** The team secrets the test names, and whether each exists in the Library. Filled in by the route that knows both. */
  secrets?: { name: string; defined: boolean }[];
}

const sec = (ms: number) => (ms % 1000 === 0 ? `${ms / 1000} s` : `${(ms / 1000).toFixed(1)} s`);
const lim = (x: Setting) => (x.ms === null ? 'no limit' : sec(x.ms));

/** What applies, in the order it matters, and what is worth a warning. */
export function explain(st: SpecSettings, check: CheckSide, specName: string): Explained {
  const checkMs = check.timeout_seconds * 1000;
  const testMs = st.test.ms === null ? null : st.test.ms * (st.test.slow ? 3 : 1);
  const warnings: string[] = [];
  const rows: Explained['rows'] = [
    {
      topic: 'This check’s time limit',
      value: sec(checkMs),
      source: 'the Timeout above',
      note: 'The whole run. When it is reached the agent stops the browser: nothing from that run is kept, no step times and no screenshots.',
    },
    {
      topic: 'The test’s time limit',
      value: testMs === null ? 'no limit' : sec(testMs),
      source: `${st.test.from}${st.test.slow ? ', times three because the test is marked slow' : ''}`,
      note: 'Playwright’s own limit on the whole test. When it is reached the test fails cleanly and keeps its step times, screenshots and a trace.',
    },
    {
      topic: 'One action (a click, a fill)',
      value: lim(st.action),
      source: st.action.from,
      note: 'A call can set its own with { timeout } in the test, which beats this.',
    },
    {
      topic: 'One page load',
      value: lim(st.navigation),
      source: st.navigation.from,
      note: 'Applies to goto, reload and waiting for a navigation.',
    },
    {
      topic: 'One check of a result (expect)',
      value: lim(st.expect),
      source: st.expect.from,
    },
    {
      topic: 'Screenshots the test takes',
      value: check.visual
        ? 'kept as the test asks, and compared with a baseline'
        : check.screenshots === 'failure'
          ? 'only when the run fails'
          : 'kept as the test asks',
      source: check.visual
        ? 'Compare screenshots is on for this check'
        : check.screenshots
          ? 'the browser settings (this check’s, or the team’s)'
          : 'the agent’s own setting (as the test says, unless the agent was told otherwise)',
      note: 'The screenshot of a failure is always kept. The others are the ones the test takes on purpose (a step’s “Screenshot after this step”, a Screenshot step, shot() in code). “Only when a run fails”, in the browser settings of the check or the team, drops them to save space.',
    },
    {
      topic: 'Filmstrip (a small picture after every step)',
      value:
        check.filmstrip === 'always'
          ? 'on every run'
          : check.filmstrip === 'manual'
            ? 'on runs started with Run now'
            : 'off',
      source:
        'the browser setting Filmstrip (this check’s, or the team’s); separate from the screenshots above',
    },
  ];
  if (st.screenshotOption)
    rows.push({
      topic: 'Playwright’s own screenshot option',
      value: st.screenshotOption,
      source: 'playwright.config.ts',
      note: 'Separate from the above: VantageProbe takes its own screenshots through the fixture.',
    });

  let verdict: string;
  if (testMs === null) verdict = `A run is stopped after ${sec(checkMs)}.`;
  else if (checkMs <= testMs) {
    verdict = `A run is stopped after ${sec(checkMs)}, by the check, before the test’s own limit of ${sec(testMs)}.`;
    warnings.push(
      `The check’s limit (${sec(checkMs)}) is not above the test’s (${sec(testMs)}), so a slow run is stopped from outside and keeps nothing: no step times, no screenshots. Raise the check’s Timeout above ${sec(testMs)}, or lower the test’s.`,
    );
  } else
    verdict = `A slow run is ended after ${sec(testMs)} by the test itself, well inside the check’s ${sec(checkMs)}, so it keeps its step times and screenshots.`;
  if (!st.found)
    warnings.unshift(
      `${specName ? `“${specName}”` : 'That file'} is not in the tests repository, so only the configuration could be read.`,
    );
  if (st.usesShot && !check.visual && check.screenshots === 'failure')
    warnings.push(
      'This test takes screenshots on purpose, but the browser settings keep screenshots only when a run fails, so they are dropped. Choose “As the test says” in the check’s (or the team’s) browser settings to keep them.',
    );
  if (!st.configFound)
    warnings.push(
      'The repository has no playwright.config.ts, so Playwright’s defaults apply (30 s for a test, 5 s for an expect).',
    );
  return { rows, verdict, warnings };
}

/** The panel that shows it: the figures that matter side by side, one plain sentence about what ends a run, and only then the detail. */
export function settingsPanel(e: Explained): Raw {
  const cell = (r: Explained['rows'][number]) =>
    html`<div class="lim" ${r.note ? html`title="${r.note}"` : ''}><span class="lim-k">${r.topic}</span><b class="lim-v">${r.value}</b><span class="lim-s">${r.source}</span></div>`;
  const [check, test, ...rest] = e.rows;
  return html`<div class="limits">
    <div class="lim-head">${cell(check)}${cell(test)}</div>
    <p class="lim-verdict">${e.verdict}</p>
    ${e.warnings.map((w) => html`<p class="note-warn">${w}</p>`)}
    <div class="lim-rest">${rest.map(cell)}</div>
    ${
      e.secrets?.length
        ? html`<div class="lim-secrets"><span class="lim-k">Secrets this test uses</span> ${e.secrets.map(
            (x) =>
              x.defined
                ? html`<span class="chip ok" title="Defined in the Library. The test gets its value on every run; nothing to list on the check.">${x.name}</span>`
                : html`<a class="chip warn" href="/secrets" title="The test names ${x.name}, but the Library has no secret of that name yet.">${x.name} · not defined yet</a>`,
          )}</div>`
        : ''
    }
    <details class="adv lim-how"><summary>How these limits combine</summary>
      <p class="mut">The run ends at the shorter of the check’s limit and the test’s limit. The check’s limit stops the browser from outside, so nothing from that run is kept. The test’s limit is Playwright’s own: the test fails cleanly and keeps its step times and screenshots.</p>
      <p class="mut">A single action can set its own <span class="mono">{ timeout }</span> in the test. After that comes <span class="mono">test.use</span> in the test file, then <span class="mono">playwright.config.ts</span>, then Playwright’s default.</p>
    </details></div>`;
}
