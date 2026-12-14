import { html, raw, type Raw } from './views';

/** An agent the person can pick for a Run now: any enabled agent of the team. */
export interface RunChoice {
  id: string;
  name: string;
  site: string | null;
  browser: boolean;
  online: boolean;
  /** The check runs here on its schedule. */
  assigned: boolean;
}

const secs = (s: number) =>
  s < 120 ? `${s} s` : s % 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s / 60} min`;

/**
 * "Run with options" beside Run now: pick the agents (any of the team's, not only the ones the check runs on, to try it from somewhere new
 * before assigning it there) and a time limit for this run only (a slow first try, a flow that needs longer than the check's limit).
 */
export function runOptionsPanel(
  c: { id: string; type: string; timeout_seconds: number },
  agents: RunChoice[],
): Raw | '' {
  if (!agents.length) return '';
  const browser = c.type === 'browser';
  const row = (a: RunChoice) => {
    const off = browser && !a.browser;
    const notes = [
      a.assigned ? '' : 'not assigned to this check',
      a.online ? '' : 'offline: starts when it reconnects',
      off ? 'cannot run browser tests' : '',
    ].filter(Boolean);
    return html`<label class="ro-agent${off ? ' off' : ''}"><input type="checkbox" name="agents" value="${a.id}"${a.assigned && !off ? raw(' checked') : ''}${off ? raw(' disabled') : ''}><span class="dot ${a.online ? 'ok' : 'off'}"></span><b>${a.name}</b>${a.site ? html`<small class="mut">${a.site}</small>` : ''}${notes.length ? html`<small class="ro-note">${notes.join(' · ')}</small>` : ''}</label>`;
  };
  const assigned = agents.filter((a) => a.assigned);
  const others = agents.filter((a) => !a.assigned);
  return html`<details class="runopts"><summary class="btn" title="Choose the agents and the time limit for this test">Options</summary>
    <form class="runopts-panel card" method="post" action="/checks/${c.id}/run-now">
      <input type="hidden" name="choose" value="1">
      <div class="ro-head"><b>Run a test now</b><span class="mut">It is a test: it does not count toward alerts or availability.</span></div>
      <fieldset><legend>Agents</legend>
        ${assigned.length ? html`<div class="ro-group"><small class="mut">Runs this check</small>${assigned.map(row)}</div>` : ''}
        ${others.length ? html`<div class="ro-group"><small class="mut">Other agents: try the check from there before assigning it</small>${others.map(row)}</div>` : ''}
      </fieldset>
      <label class="ro-limit">Time limit for this run <input type="number" name="timeout_seconds" min="1" max="1800" value="${c.timeout_seconds}" inputmode="numeric"> seconds
        <small class="mut">The check keeps its own ${secs(c.timeout_seconds)}. A browser test is stopped cleanly at the limit and keeps its steps and screenshots.</small></label>
      <div class="ro-foot"><button class="pri" type="submit">Run now</button></div>
    </form></details>`;
}
