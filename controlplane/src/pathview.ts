import { html, type Raw } from './views';
import type { MultiPath, PathMtu } from './netpath';
import type { RouteSummary } from './routehistory';
import {
  hopSpec,
  pathFacts,
  redirectFacts,
  redirectSpec,
  type HopRow,
  type RedirectHop,
} from './pathspec';

// ---- path diagram: drawn in the browser by public/pathribbon.js from this spec; the table beside
// it carries the same facts ----
/** The facts, the sentence and the picture of one path (public/pathribbon.js draws it from the spec in data-spec); the table beside it carries the same figures. */
export function pathBlock(
  hops: HopRow[],
  agent: string,
  target: string,
  multipath?: MultiPath,
  mtu?: PathMtu,
  seen?: RouteSummary | null,
  passed?: boolean,
): Raw {
  const spec = hopSpec(hops, agent, target, multipath, mtu, seen, passed);
  const facts = pathFacts(hops, multipath, mtu, seen);
  return html`<div class="pr-sum">${facts.map((f) => html`<span class="${f.tone ?? ''}"><b>${f.value}</b> ${f.label}</span>`)}</div>
    <div class="pr" data-spec="${JSON.stringify(spec)}" aria-label="Network path, hop by hop"></div>`;
}

/** A run's network on one line: the figures worth a glance, one sentence about what they mean, and the way to the whole path. */
export function pathStrip(
  hops: HopRow[],
  agent: string,
  target: string,
  multipath?: MultiPath,
  mtu?: PathMtu,
  passed?: boolean,
): Raw {
  const facts = pathFacts(hops, multipath, mtu);
  const note = hopSpec(hops, agent, target, multipath, mtu, null, passed).note;
  return html`<div class="card tight netstrip"><b class="netstrip-h">Network</b>
    <div class="pr-sum">${facts.map((f) => html`<span class="${f.tone ?? ''}"><b>${f.value}</b> ${f.label}</span>`)}</div>
    ${note ? html`<span class="netstrip-note">${note}</span>` : ''}
    <a class="netstrip-go" href="#network">See the path</a></div>`;
}

/** The redirect chain of a web request, or nothing when there were none. */
export function redirectBlock(
  redirects: { hops?: RedirectHop[] } | undefined,
  finalUrl: string,
  status: number | null,
  finalVia = '',
): Raw | '' {
  const chain = Array.isArray(redirects?.hops)
    ? redirects!.hops!.filter((h) => h && typeof h.from === 'string' && typeof h.to === 'string')
    : [];
  if (!chain.length) return '';
  const spec = redirectSpec(chain, finalUrl, status, finalVia);
  return html`<h2>Redirects</h2><div class="card"><div class="pr-sum">${redirectFacts(chain).map((f) => html`<span class="${f.tone ?? ''}"><b>${f.value}</b> ${f.label}</span>`)}</div>
    <div class="pr" data-spec="${JSON.stringify(spec)}" aria-label="Redirects, one after another"></div></div>`;
}
