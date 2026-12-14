import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db';
import {
  type Gate,
  type GateCheck,
  type GateStatus,
  fmtP,
  gateOptions,
  releaseGate,
} from './releasegate';
import { dot, html, layout, raw, when, type Input } from './views';

/**
 * The release gate of one change, as a page: the verdict, the two windows it compared and, per check, the
 * numbers before and after with the test behind each verdict.
 */

export const GATE_BADGE: Record<GateStatus, [string, string]> = {
  pass: ['ok', 'Passed'],
  fail: ['bad', 'Got worse'],
  pending: ['warn', 'Watching'],
  inconclusive: ['muted', 'Too few runs'],
};

export const gateBadge = (s: GateStatus) =>
  raw(`<span class="badge ${GATE_BADGE[s][0]}">${GATE_BADGE[s][1]}</span>`);

const VERDICT: Record<GateCheck['verdict'], [Parameters<typeof dot>[0], string]> = {
  regressed: ['bad', 'Got worse'],
  improved: ['ok', 'Better'],
  unchanged: ['ok', 'No change'],
  waiting: ['warn', 'Watching'],
  too_few_runs: ['off', 'Too few runs'],
};

const ms = (n: number | null) =>
  n === null ? '–' : n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
const rate = (failed: number, runs: number) =>
  runs ? `${((100 * failed) / runs).toFixed(1)}%` : '–';
const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);

export function gateBody(g: Gate): ReturnType<typeof html> {
  const o = g.window.options;
  return html`
    <div class="card gate-head">
      <p class="gate-verdict">${gateBadge(g.status)} <b>${g.summary}</b></p>
      <p class="mut">Compared ${o.beforeMin} min before the change (from ${hhmm(g.window.from)} UTC) with ${o.afterMin} min after it
      (until ${hhmm(g.window.until)} UTC${g.window.complete ? '' : ', so far'}), on the agents that ran on both sides. Maintenance windows and manual runs are left out.</p>
      <form method="get" class="gate-opts">
        <label>Before <input type="number" name="before" min="10" max="1440" value="${o.beforeMin}"> min</label>
        <label>After <input type="number" name="after" min="5" max="1440" value="${o.afterMin}"> min</label>
        <label>Runs needed <input type="number" name="min_runs" min="3" max="500" value="${o.minRuns}"></label>
        <button>Compare again</button>
      </form>
    </div>
    <div class="card flush">${
      g.checks.length
        ? html`<div class="gate-scroll"><table class="tbl gate-tbl"><thead><tr><th style="padding-left:18px">Check</th><th>Verdict</th><th class="n">Failed</th><th class="n">Median</th><th class="n gx">p95</th><th class="n gx">Chance it is noise</th></tr></thead><tbody>
      ${g.checks.map((c) => {
        const [d, label] = VERDICT[c.verdict];
        return html`<tr>
          <td style="padding-left:18px"><a href="/checks/${c.id}">${c.name}</a> <span class="mut">${c.agents} agent${c.agents === 1 ? '' : 's'}</span></td>
          <td>${dot(d)} ${label}</td>
          <td class="n">${rate(c.before.failed, c.before.runs)} → ${rate(c.after.failed, c.after.runs)}<div class="mut">${c.before.runs} → ${c.after.runs} runs</div></td>
          <td class="n">${ms(c.before.medianMs)} → ${ms(c.after.medianMs)}</td>
          <td class="n gx">${ms(c.before.p95Ms)} → ${ms(c.after.p95Ms)}</td>
          <td class="n gx"><div>failures ${fmtP(c.failureP)}</div><div>time ${fmtP(c.timeP)}</div></td>
        </tr><tr class="gate-why"><td colspan="6" style="padding-left:18px">${c.reasons.map((r) => html`<div>${r}</div>`)}</td></tr>`;
      })}</tbody></table></div>`
        : html`<div class="empty"><b>Nothing to compare</b>No check this change affects ran in the windows around it.</div>`
    }</div>
    <details class="card"><summary>How the gate decides</summary>
      <p>For each check, failures before and after are compared with Fisher's exact test, and run time with a Mann–Whitney test on each run's time divided by its agent's median before the change, so a slow location does not count as a slow release. The p-values are corrected for the number of checks (Holm), so watching many checks does not raise false alarms.</p>
      <p>A check counts as worse only when the difference is both unlikely to be chance (corrected p below ${o.alpha}) and large enough to matter: at least 2 points more failures, or runs at least 20% and 50 ms slower. The gate fails as soon as a check gets worse, and otherwise passes once the full ${o.afterMin} min after the change have been seen.</p>
      <p class="mut">From CI: <span class="mono">vantageprobe gate ${g.change.id}</span> waits for the verdict and exits 0 when it passes, 1 when a check got worse.</p>
    </details>`;
}

export function registerGatePage(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  ui.get('/changes/:id', async (req: FastifyRequest, reply) => {
    const u = req.user!;
    const { id } = req.params as { id: string };
    const g = /^[0-9a-f-]{36}$/i.test(id)
      ? await releaseGate(db, u.orgId, id, gateOptions(req.query as Input))
      : null;
    if (!g) return reply.code(404).send('No such change.');
    return page(
      reply,
      layout(
        g.change.title,
        u,
        '/changes',
        html`<div class="head"><div><h1>${g.change.title}</h1>
        <div class="sub"><span class="chip">${g.change.kind}</span> ${when(g.change.ts)}</div></div></div>
        ${g.status === 'pending' ? raw('<meta http-equiv="refresh" content="60">') : ''}
        ${gateBody(g)}`,
      ).toString(),
    );
  });
}
