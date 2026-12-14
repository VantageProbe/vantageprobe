import { BROWSER_SETTINGS, effectiveSettings, type BrowserSettings } from './browsersettings';
import { html, type Raw } from './views';

/** Settings whose value is a credential or a list of them: said to be set, never shown. */
const HIDDEN = /auth|credentials|headers|cert|passphrase|pfx/i;

/** A value as it is shown: a password inside an address is hidden, a credential setting only says it is set. */
export function shownValue(key: string, value: string | number): string {
  const s = String(value);
  if (HIDDEN.test(key)) return 'set';
  return s
    .replace(/:[^:@/\s]*@/, ':•••@')
    .split('\n')
    .join(', ');
}

/**
 * Every browser setting that is not just the built-in value, and where it comes from: this check, or the team's defaults.
 * An older proxy saved under Connection counts as the check's own proxy setting. The built-in ones are left out: they are what the page already says.
 */
export function settingsOrigin(
  config: Record<string, unknown> | null | undefined,
  team: BrowserSettings | null | undefined,
): Raw | '' {
  const c = { ...(config ?? {}) };
  if (!c.pw_proxy && !c.pw_proxy_pac && typeof c.proxy === 'string' && c.proxy)
    c.pw_proxy = c.proxy;
  const eff = effectiveSettings(c, team);
  const rows = BROWSER_SETTINGS.filter((s) => eff[s.key]?.source !== 'built-in').map((s) => ({
    label: s.label,
    value: shownValue(s.key, eff[s.key].value),
    source: eff[s.key].source,
    overrides: eff[s.key].source === 'check' && team?.[s.key] !== undefined,
  }));
  if (!rows.length) return '';
  return html`<details class="adv" id="settingsorigin"><summary><b>Browser settings in effect</b> <span class="mut">${rows.filter((r) => r.source === 'check').length} set on this check, ${rows.filter((r) => r.source === 'team').length} from the team's defaults</span></summary>
    <table class="origin"><thead><tr><th>Setting</th><th>Value</th><th>Comes from</th></tr></thead><tbody>${rows.map(
      (r) =>
        html`<tr><td>${r.label}</td><td class="mono">${r.value}</td><td>${r.source === 'check' ? html`<span class="chip ok">this check</span>${r.overrides ? html` <span class="mut">overrides the team's</span>` : ''}` : html`<a class="chip" href="/tests/defaults" title="Change it for every browser test">team defaults</a>`}</td></tr>`,
    )}</tbody></table>
    <p class="hint">Anything not listed uses the built-in value. A secret named in the test or in a setting is shown with where it was named, above.</p></details>`;
}
