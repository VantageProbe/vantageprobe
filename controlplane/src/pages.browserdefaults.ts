import type { User } from './auth';
import { BROWSER_SETTINGS, type BrowserSettings } from './browsersettings';
import { browserSettingsFields } from './pages.browsersettings';
import { can } from './permissions';
import { html, layout } from './views';
import { formFoot, libraryHead, proxyChoices } from './pages.kit';

/** The team's defaults for how browser tests run, as choices (they used to be lines in playwright.config.ts). */
export function browserDefaultsPage(
  u: User,
  d: {
    settings: BrowserSettings;
    checks: number;
    proxyNames?: string[];
    ok?: string;
    err?: string;
  },
) {
  const canEdit = can(u, 'tests.edit');
  return layout(
    'Browser defaults',
    u,
    '/tests/defaults',
    html`
    ${libraryHead(u, '/tests/defaults')}
    <p class="mut libintro">How every browser test runs unless a check says otherwise: what is kept, how long things may take, the network and the browser’s language. The agent applies these when it runs a test; nothing to edit in a file. A password or key here comes from <a href="/secrets">Secrets</a> as <span class="mono">{{secret.NAME}}</span>.</p>
    ${d.err ? html`<div class="err" role="alert">${d.err}</div>` : ''}${d.ok ? html`<div class="banner ok" role="status"><b>${d.ok}</b></div>` : ''}
    <form class="card" method="post" action="/tests/defaults">
      ${browserSettingsFields(d.settings, { prefix: '', scope: 'team' })}${proxyChoices(d.proxyNames)}
      ${
        canEdit
          ? formFoot({
              note: `Used by ${d.checks} browser check${d.checks === 1 ? '' : 's'}; a check that sets its own keeps it. ${Object.keys(d.settings).length ? `${Object.keys(d.settings).length} of ${BROWSER_SETTINGS.length} set.` : 'None set: the built-in values apply.'}`,
              save: 'Save defaults',
            })
          : html`<p class="mut" style="margin-top:16px">Only team admins can change these. Used by ${d.checks} browser check${d.checks === 1 ? '' : 's'}.</p>`
      }
    </form>
    <p class="mut" style="margin-top:12px;font-size:12.5px">A test can still set its own limits in its code (<span class="mono">test.setTimeout</span> and so on); those beat these, for that test. A <span class="mono">playwright.config.ts</span> in your tests repository keeps working: these are laid over it.</p>`,
  );
}
