import { html, type Raw } from './views';
import type { CheckUses } from './checkuses';

const VIA: Record<string, string> = {
  test: 'the test',
  check: 'this check',
  team: 'the team’s browser defaults',
};
const viaWords = (via: string[]) => via.map((v) => VIA[v] ?? v).join(' and ');
const viaText = (via?: string[]) => (via?.length ? `. Named in ${viaWords(via)}.` : '');

/** The check's building blocks as one row of chips, each leading to where it is kept; a missing one says so. */
export function usesRow(u: CheckUses) {
  const chip = (
    x: { name: string; defined: boolean; external?: boolean; via?: string[] },
    href: string,
    tip: string,
  ) =>
    x.defined
      ? html`<a class="chip ok" href="${href}" title="${tip}${viaText(x.via)}">${x.name}${x.via?.length && !x.via.includes('check') ? html` <span class="mut">· from ${viaWords(x.via)}</span>` : ''}${x.external ? html` <span class="mut">· fetched by the agent</span>` : ''}</a>`
      : html`<a class="chip warn" href="${href}" title="Not defined yet: runs that need it will fail until it is added.">${x.name} · not defined yet${x.via?.length ? html` <span class="mut">· ${viaWords(x.via)}</span>` : ''}</a>`;
  const group = (label: string, items: Raw | Raw[] | string) =>
    items ? html`<span class="lim-k">${label}</span> ${items}` : '';
  return html`<div class="uses lim-secrets" data-uses>
    ${u.test ? group('Test', chip(u.test, `/tests?file=${encodeURIComponent(u.test.name)}`, 'Open the test')) : ''}
    ${
      u.vars.length
        ? group(
            'Variables',
            u.vars.map((x) => chip(x, '/variables', 'Value in the Library')),
          )
        : ''
    }
    ${
      u.secrets.length
        ? group(
            'Secrets',
            u.secrets.map((x) =>
              chip(x, '/secrets', 'Kept in the Library; the value is never shown'),
            ),
          )
        : ''
    }
    ${u.proxy ? group('Proxy', chip(u.proxy, '/variables/connections#proxies', 'Saved proxy in Library › Connections')) : ''}</div>`;
}
