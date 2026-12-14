import type { FailureStory } from './explain';
import { html, raw, type Raw } from './views';

/**
 * A failed run, explained in one card: what went wrong, what it points at, where it stopped, how far it reaches and since when, what is
 * different from the last good run, and the evidence. It takes the place of the error line and the separate notes, so a failure is read
 * in one place, the same way for every kind of check.
 */
export function failureCard(
  s: FailureStory,
  extra?: { diagnosis?: string; error?: string | null },
): Raw {
  const rows: [string, Raw | string][] = [];
  if (s.step) rows.push(['Stopped in', html`<span class="fstep">${s.step}</span>`]);
  if (s.url) rows.push(['On the page', html`<span class="mono">${s.url}</span>`]);
  if (s.scope) rows.push(['How far', s.scope]);
  if (s.streak) rows.push(['Since', s.streak]);
  if (s.changed.length)
    rows.push([
      s.lastGood ? 'Since the last good run' : 'Changed in the hour before',
      html`<ul>${s.changed.map((c) => html`<li>${c[0].toUpperCase()}${c.slice(1)}</li>`)}</ul>`,
    ]);
  else if (s.lastGood)
    rows.push([
      'Since the last good run',
      'Nothing in what the run recorded is clearly different.',
    ]);
  const bare = (t: string) => t.trim().replace(/\.$/, '');
  const exact =
    s.detail ?? (extra?.error && bare(extra.error) !== bare(s.headline) ? extra.error : '');
  return html`<section class="fcard" data-failure role="status" aria-label="Why this run failed">
    <div class="fc-head">${raw('<span class="fc-mark" aria-hidden="true">!</span>')}<div>
      <p class="fc-what">${s.headline}</p>
      ${s.meaning.map((m) => html`<p class="fc-means">${m}</p>`)}
      ${extra?.diagnosis ? html`<p class="fc-means" data-diagnosis><b>From the connection:</b> ${extra.diagnosis}</p>` : ''}
    </div></div>
    ${rows.length ? html`<dl class="fc-facts">${rows.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>` : ''}
    ${
      s.evidence.length || exact
        ? html`<div class="fc-ev">${s.evidence.map((e) => html`<a class="btn sm" href="${e.href}"${e.href.startsWith('/artifacts/') ? raw(' target="_blank" rel="noopener"') : ''}>${e.label}</a>`)}
      ${exact ? html`<details class="fc-raw"><summary>The message as the ${s.detail ? 'test' : 'check'} wrote it</summary><pre>${exact}</pre></details>` : ''}</div>`
        : ''
    }
  </section>`;
}
