import { phaseMeaning, statusMeaning } from './statusmeaning';
import { html, fmtLatency, fmtLoss, type Json, type Raw } from './views';

/**
 * An API check's steps: request, response, assertion results and phase timings, under the completion and transaction time a flow is judged by.
 * The run page and the check page share this function. Credentials are removed upstream (agent and control plane).
 */
export const API_DOCS =
  'https://github.com/VantageProbe/vantageprobe/blob/main/docs/checks.md#api-checks';

export interface ApiHeadline {
  total: number;
  passed: number;
  completion: number | null;
  transactionMs: number | null;
}

/** The two numbers of a run of an API check, read from what the agent reported (a run from before they existed is worked out from its steps). */
export function apiHeadline(data: Json | null | undefined): ApiHeadline | null {
  const steps = Array.isArray(data?.api_steps) ? (data!.api_steps as Json[]) : null;
  if (!steps) return null;
  const total = Number(data!.steps_total ?? steps.length);
  const passed = Number(data!.steps_passed ?? steps.filter((s) => s.ok).length);
  const completion =
    data!.completion_pct !== undefined
      ? Number(data!.completion_pct)
      : total
        ? (100 * passed) / total
        : null;
  const tx =
    data!.transaction_ms !== undefined
      ? Number(data!.transaction_ms)
      : steps.reduce((n, s) => n + (Number(s.ms) || 0), 0);
  return { total, passed, completion, transactionMs: Number.isFinite(tx) ? tx : null };
}

/** The colour of an HTTP status: 2xx green, 3xx neutral, 4xx amber, 5xx red. */
export const statusTone = (c: number) =>
  c >= 500 ? 'bad' : c >= 400 ? 'warn' : c >= 300 ? '' : 'ok';

export const headerTable = (h: Record<string, string> | undefined) =>
  h && Object.keys(h).length
    ? html`<table class="apihdr"><tbody>${Object.entries(h).map(([k, v]) => html`<tr><th scope="row">${k}</th><td class="mono ${v === '[redacted]' ? 'mut' : ''}">${v === '[redacted]' ? html`<i>hidden: it carries a credential</i>` : v}</td></tr>`)}</tbody></table>`
    : html`<p class="mut apinone">No headers.</p>`;

/** A body for the page: JSON laid out when it is JSON and was kept whole, otherwise as it was. */
export const bodyBlock = (m: Json | undefined) => {
  if (!m) return '';
  if (m.note && !m.body) return html`<p class="mut apinone">${m.note}</p>`;
  if (!m.body) return html`<p class="mut apinone">No body.</p>`;
  let text = String(m.body);
  if (!m.truncated && /json/i.test(String(m.content_type ?? ''))) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      /* not JSON after all: shown as sent */
    }
  }
  const lines = text.split('\n').length;
  // a long body is folded: its size and first line say what it is, and a click opens all of it
  const pre = html`<pre class="apibody">${text}</pre>`;
  const shown =
    text.length > 1200 || lines > 20
      ? html`<details class="bodyfold"><summary>Body <span class="mut">${lines.toLocaleString('en-US')} lines · ${text.length.toLocaleString('en-US')} characters. Click to open</span></summary>${pre}</details>`
      : pre;
  return html`${shown}${m.truncated ? html`<p class="mut apinone">Cut after ${String(m.body).length.toLocaleString('en-US')} of ${Number(m.body_bytes).toLocaleString('en-US')} characters.</p>` : ''}`;
};

const PHASES: [string, string, string][] = [
  ['dns', 'DNS', 'dns_ms'],
  ['connect', 'Connect', 'connect_ms'],
  ['proxy', 'Proxy tunnel', 'proxy_ms'],
  ['tls', 'TLS', 'tls_ms'],
  ['wait', 'Wait', 'wait_ms'],
  ['download', 'Download', 'download_ms'],
];

/** The phases a step measured, in the order they happen. */
const phaseParts = (p: Json | undefined) =>
  p
    ? PHASES.map(([key, label, field]) => ({ key, label, ms: Number(p[field]) })).filter(
        (x) => Number.isFinite(x.ms) && x.ms > 0,
      )
    : [];

/** Where a step's time went as a thin bar, in the colours of the phases of an HTTP request, for the title row of its card. */
const phaseBar = (p: Json | undefined) => {
  const parts = phaseParts(p);
  const total = parts.reduce((n, x) => n + x.ms, 0);
  return parts.length
    ? html`<span class="phasebar mini" role="img" aria-label="Where the time of this step went">${parts.map((x) => html`<i class="ph ph-${x.key}" style="flex:${Math.max(x.ms, total * 0.02)} 1 0" title="${x.label}: ${fmtLatency(x.ms)}"></i>`)}</span>`
    : '';
};

const phaseChips = (p: Json | undefined) => {
  const parts = phaseParts(p);
  return parts.length
    ? html`<div class="apiphases">${parts.map(
        (x) =>
          html`<span class="chip"><i class="ph ph-${x.key}"></i><span class="mut">${x.label}</span> ${fmtLatency(x.ms)}</span>`,
      )}</div>`
    : '';
};

/** Each step has one colour, used on its card edge and its timeline stretch. Green and red mean passed and failed, so they are skipped; a failed step is always red. */
const PALETTE = ['--s1', '--s6', '--s4', '--s5', '--s2'];
const stepColor = (i: number, ok = true) =>
  ok ? `var(${PALETTE[i % PALETTE.length]})` : 'var(--bad)';

/** The steps of a run end to end on one line, each as wide as its time: where the flow spent it, and which card to open for a stretch. */
function timeline(steps: Json[]): Raw | '' {
  const ran = steps.map((s, i) => ({ s, i })).filter(({ s }) => !s.skipped && Number(s.ms) >= 0);
  const total = ran.reduce((n, { s }) => n + (Number(s.ms) || 0), 0);
  if (!ran.length || total <= 0) return '';
  return html`<div class="apitl" role="img" aria-label="How long each step took, side by side">${ran.map(
    ({ s, i }) =>
      html`<a class="apiseg ${s.ok ? '' : 'bad'}" role="button" tabindex="0" data-apigo="${i + 1}" style="--c:${stepColor(i, !!s.ok)};flex-grow:${Math.max(Number(s.ms) || 0, total * 0.02)}" title="${i + 1}. ${s.name}: ${fmtLatency(s.ms)}${s.ok ? '' : ' (failed)'}"><span class="apisegn">${i + 1}</span><span class="apisegl">${s.name}</span><span class="apisegms">${fmtLatency(s.ms)}</span></a>`,
  )}</div>`;
}

function stepCard(s: Json, i: number): Raw {
  if (s.skipped)
    return html`<div class="apistep skipped" id="apistep-${i + 1}" style="--c:${stepColor(i)}"><div class="apisum"><span class="dot"></span><span class="apinum">${i + 1}</span><b>${s.name}</b><span class="mono mut">${s.method} ${s.url}</span><span class="right mut">not run: an earlier step failed</span></div></div>`;
  const checks = Array.isArray(s.assertions) ? (s.assertions as Json[]) : [];
  const passedChecks = checks.filter((a) => a.ok).length;
  return html`<details class="apistep ${s.ok ? 'ok' : 'bad'}" id="apistep-${i + 1}" style="--c:${stepColor(i, !!s.ok)}" ${s.ok ? '' : html`open`}>
    <summary class="apisum"><span class="dot ${s.ok ? 'ok' : 'bad'}"></span><span class="apinum">${i + 1}</span><b>${s.name}</b>
      <span class="mono apiurl">${s.method ?? 'GET'} ${s.url ?? ''}</span>
      <span class="right">${s.status_code ? html`<span class="chip ${statusTone(Number(s.status_code))}">${s.status_code}</span>` : ''}${checks.length ? html` <span class="mut">${passedChecks}/${checks.length} checks</span>` : ''} <b>${fmtLatency(s.ms)}</b></span>${phaseBar(s.phases)}</summary>
    <div class="apibodybox">
      ${s.error ? html`<p class="apierr">${s.error}</p>` : ''}
      ${statusMeaning(s) ? html`<p class="meaning">${statusMeaning(s)}</p>` : ''}
      ${typeof s.failed_phase === 'string' && phaseMeaning(s.failed_phase, !!s.proxy_addr) ? html`<p class="meaning">${phaseMeaning(s.failed_phase, !!s.proxy_addr)}</p>` : ''}
      ${checks.length ? html`<ul class="apichecks">${checks.map((a) => html`<li class="${a.ok ? 'ok' : 'bad'}">${a.ok ? '✓' : '✗'} <span class="mono">${a.text}</span>${a.ok ? '' : html` <span class="mut">(got ${a.got})</span>`}</li>`)}</ul>` : ''}
      ${phaseChips(s.phases)}
      ${Array.isArray(s.captured) && s.captured.length ? html`<p class="mut apinone">Kept for later steps: ${(s.captured as string[]).map((n) => html`<span class="mono">{{${n}}}</span> `)}</p>` : ''}
      ${
        s.request || s.response
          ? html`<div class="apimsgs">
        <div><h4>Request</h4>${headerTable(s.request?.headers)}${bodyBlock(s.request)}</div>
        <div><h4>Response ${s.response?.body_bytes !== undefined ? html`<span class="mut">${Number(s.response.body_bytes).toLocaleString('en-US')} bytes</span>` : ''}</h4>${headerTable(s.response?.headers)}${bodyBlock(s.response)}</div></div>`
          : html`<p class="mut apinone">The request and response were not kept for this run.</p>`
      }
    </div></details>`;
}

/** The steps of one run, with its completion and transaction time on top. */
export function apiSteps(data: Json | null | undefined): Raw | string {
  const steps = Array.isArray(data?.api_steps) ? (data!.api_steps as Json[]) : null;
  const h = apiHeadline(data);
  if (!steps || !h) return '';
  const tone =
    h.completion === null ? '' : h.completion >= 100 ? 'ok' : h.completion >= 50 ? 'warn' : 'bad';
  return html`<h2>API steps</h2>
    <div class="apihead">
      <span class="chip ${tone}" title="How much of the flow worked: the steps that passed, of all the steps in the check. Steps after a failure are not tried."><b>${h.completion === null ? '–' : fmtLoss(h.completion)}</b> completed <span class="mut">${h.passed} of ${h.total} steps</span></span>
      <span class="chip" title="The time of all the requests together."><b>${fmtLatency(h.transactionMs)}</b> <span class="mut">transaction time</span></span>
      <a class="apidocs" href="${API_DOCS}" target="_blank" rel="noopener">How API checks work</a></div>
    ${timeline(steps)}
    <div class="apisteps">${steps.map(stepCard)}</div>`;
}
