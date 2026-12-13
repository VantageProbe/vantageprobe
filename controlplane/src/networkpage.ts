import type { User } from './auth';
import { ichart, type ChartSpec } from './charts';
import { head, sectionTabs } from './pages.kit';
import type { UiKit } from './uikit';
import { fmtMs, html, layout } from './views';
import { param } from './input';
import { can } from './permissions';

/**
 * The networks (autonomous systems) the team's checks pass through: which checks cross each one, from which agents, how much loss
 * shows at its routers, and how often a path's loss starts there. One network's page joins the checks, the agents and the employee
 * devices whose internet provider it is.
 */
export const NET_RANGES: Record<string, { label: string; hours: number }> = {
  '1h': { label: '1 hour', hours: 1 },
  '24h': { label: '24 hours', hours: 24 },
  '7d': { label: '7 days', hours: 168 },
};

export interface NetworkRow {
  asn: number;
  org: string | null;
  checks: number;
  agents: number;
  runs: number;
  loss: number | null;
  ms: number | null;
  starts: number;
}
export interface CrossingRow {
  id: string;
  name: string;
  runs: number;
  failed: number;
  starts: number;
  loss: number | null;
  ms: number | null;
  agents: string | null;
}

const pct = (v: number | null) => (v === null ? '–' : `${v < 10 ? v.toFixed(1) : Math.round(v)}%`);
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

// runs of the period that took a path, with the routers on it
const FROM = 'runs r JOIN hops h ON h.run_uid = r.uid';
const PERIOD = `r.org_id = $1 AND r.ts > now() - make_interval(hours => $2) AND NOT COALESCE(r.manual, false) AND NOT COALESCE(r.maintenance, false)`;
const CROSS = `${FROM} WHERE ${PERIOD}`;

export async function listNetworks(
  kit: Pick<UiKit, 'db'>,
  orgId: string,
  hours: number,
): Promise<NetworkRow[]> {
  const rows = (
    await kit.db.query(
      `SELECT h.asn, max(h.org) AS org, count(DISTINCT r.check_id)::int AS checks, count(DISTINCT r.agent_uuid)::int AS agents,
              count(DISTINCT r.uid)::int AS runs, avg(h.loss_pct)::float8 AS loss, avg(h.avg_ms)::float8 AS ms,
              count(DISTINCT r.uid) FILTER (WHERE r.problem_hop = h.hop)::int AS starts
         FROM ${CROSS} AND h.asn IS NOT NULL
        GROUP BY 1 ORDER BY starts DESC, loss DESC NULLS LAST, checks DESC LIMIT 300`,
      [orgId, hours],
    )
  ).rows;
  return rows.map((r) => ({ ...r, asn: Number(r.asn), loss: num(r.loss), ms: num(r.ms) }));
}

export async function networkDetail(
  kit: Pick<UiKit, 'db'>,
  orgId: string,
  asn: number,
  hours: number,
) {
  const step = hours <= 1 ? 300 : hours <= 24 ? 1800 : 3 * 3600;
  const [checks, series, owner, devices] = await Promise.all([
    kit.db.query(
      `SELECT c.id, max(c.name) AS name, count(DISTINCT r.uid)::int AS runs,
              count(DISTINCT r.uid) FILTER (WHERE r.status = 'failed')::int AS failed,
              count(DISTINCT r.uid) FILTER (WHERE r.problem_hop = h.hop)::int AS starts,
              avg(h.loss_pct)::float8 AS loss, avg(h.avg_ms)::float8 AS ms,
              string_agg(DISTINCT a.name, ', ') AS agents
         FROM ${FROM} JOIN checks c ON c.id = r.check_id LEFT JOIN agents a ON a.id = r.agent_uuid
        WHERE ${PERIOD} AND h.asn = $3
        GROUP BY c.id ORDER BY starts DESC, failed DESC, loss DESC NULLS LAST, name`,
      [orgId, hours, asn],
    ),
    kit.db.query(
      `SELECT to_timestamp(floor(extract(epoch FROM r.ts) / ${step}) * ${step}) AS t, avg(h.loss_pct)::float8 AS loss,
              count(DISTINCT r.uid) FILTER (WHERE r.problem_hop = h.hop)::int AS starts
         FROM ${CROSS} AND h.asn = $3 GROUP BY 1 ORDER BY 1`,
      [orgId, hours, asn],
    ),
    kit.db.query(
      `SELECT h.org FROM hops h JOIN runs r ON r.uid = h.run_uid
        WHERE r.org_id = $1 AND h.asn = $2 AND h.org IS NOT NULL ORDER BY r.ts DESC LIMIT 1`,
      [orgId, asn],
    ),
    kit.db.query(
      `SELECT count(*)::int AS n, max(isp) AS isp FROM endpoints WHERE org_id = $1 AND asn = $2`,
      [orgId, asn],
    ),
  ]);
  return {
    asn,
    org:
      (owner.rows[0]?.org as string | undefined) ??
      (devices.rows[0]?.isp as string | undefined) ??
      null,
    step,
    checks: checks.rows.map((r) => ({ ...r, loss: num(r.loss), ms: num(r.ms) })) as CrossingRow[],
    series: series.rows.map((r) => ({
      t: new Date(r.t).getTime(),
      loss: num(r.loss),
      starts: Number(r.starts),
    })),
    devices: Number(devices.rows[0]?.n ?? 0),
  };
}

const rangeSeg = (base: string, range: string) =>
  html`<div class="seg" aria-label="Time range">${Object.entries(NET_RANGES).map(([k, r]) => html`<a href="${base}?range=${k}" class="${k === range ? 'on' : ''}">${r.label}</a>`)}</div>`;

export function networksPage(u: User, rows: NetworkRow[], range: string): string {
  return layout(
    'Networks',
    u,
    '/networks',
    html`${head('Networks', 'Every network your checks pass through, and where loss starts on the way.', rangeSeg('/networks', range))}
    ${sectionTabs(u, '/networks')}
    ${
      rows.length
        ? html`<div class="card flush"><table><thead><tr><th style="padding-left:18px">Network</th><th class="n">Checks through it</th><th class="n">From agents</th><th class="n">Loss at its routers</th><th class="n">Latency at its routers</th><th class="n">Runs whose loss starts here</th></tr></thead><tbody>${rows.map(
            (r) =>
              html`<tr><td style="padding-left:18px"><a href="/networks/${r.asn}?range=${range}"><b>${r.org ?? `AS${r.asn}`}</b></a> <span class="mut">AS${r.asn}</span></td><td class="n">${r.checks}</td><td class="n">${r.agents}</td><td class="n">${pct(r.loss)}</td><td class="n">${r.ms === null ? '–' : fmtMs(r.ms)}</td><td class="n">${r.starts ? html`<span class="worse">${r.starts.toLocaleString('en-US')} of ${r.runs.toLocaleString('en-US')}</span>` : html`<span class="mut">none</span>`}</td></tr>`,
          )}</tbody></table></div>
      <p class="mut">Loss at a network's routers often means only that they answer probes slowly; it matters when it carries on to the destination. The last column counts runs where it did, and this network was where it started.</p>`
        : html`<div class="card empty"><b>No paths in this period</b>Checks record the routers on their way when they trace the path (every check does by default). Networks appear here once a run has one.</div>`
    }`,
  );
}

export function networkPage(
  u: User,
  d: Awaited<ReturnType<typeof networkDetail>>,
  range: string,
): string {
  const name = d.org ?? `AS${d.asn}`;
  const starts = d.checks.reduce((s, c) => s + c.starts, 0);
  const runs = d.checks.reduce((s, c) => s + c.runs, 0);
  const spec: ChartSpec = {
    unit: 'pct',
    label: `Loss at ${name}'s routers`,
    bin: d.step,
    noLink: true,
    height: 200,
    series: [
      {
        id: 'loss',
        label: 'Loss at its routers',
        color: 'var(--s1)',
        width: 2,
        points: d.series.map((p) => [p.t, p.loss]),
      },
    ],
  };
  return layout(
    name,
    u,
    '/networks',
    html`${head(
      name,
      html`AS${d.asn} · <a href="/networks?range=${range}">All networks</a>`,
      html`${can(u, 'alerts.edit') ? html`<a class="btn sm" href="/alerts/measures/new?kind=network&amp;asn=${d.asn}">Alert when loss starts here</a> ` : ''}${rangeSeg(`/networks/${d.asn}`, range)}`,
    )}
    <div class="card"><div class="facts">
      <div><span>Checks through it</span>${d.checks.length}</div>
      <div><span>Runs through it</span>${runs.toLocaleString('en-US')}</div>
      <div><span>Runs whose loss starts here</span>${starts ? html`<span class="worse">${starts.toLocaleString('en-US')}</span>` : 'none'}</div>
      <div><span>Employee devices on it</span>${d.devices ? html`<a href="/explore?measure=device:gateway&by=device&isp=${encodeURIComponent(d.org ?? '')}">${d.devices}</a>` : 'none'}</div>
    </div></div>
    ${d.series.length ? html`<div class="card"><h2 style="margin-top:0">Loss at its routers</h2>${ichart(spec, html`<p class="mut">Loss over time.</p>`)}</div>` : ''}
    ${
      d.checks.length
        ? html`<div class="card flush"><table><thead><tr><th style="padding-left:18px">Check</th><th>From</th><th class="n">Runs</th><th class="n">Failed</th><th class="n">Loss starts here</th><th class="n">Loss at its routers</th><th class="n">Latency there</th></tr></thead><tbody>${d.checks.map(
            (c) =>
              html`<tr><td style="padding-left:18px"><a href="/checks/${c.id}#network"><b>${c.name}</b></a></td><td class="mut">${c.agents ?? ''}</td><td class="n">${c.runs.toLocaleString('en-US')}</td><td class="n">${c.failed ? html`<span class="worse">${c.failed}</span>` : '0'}</td><td class="n">${c.starts ? html`<span class="worse">${c.starts}</span>` : '0'}</td><td class="n">${pct(c.loss)}</td><td class="n">${c.ms === null ? '–' : fmtMs(c.ms)}</td></tr>`,
          )}</tbody></table></div>`
        : html`<div class="card empty"><b>No check passed through it in this period</b>Try a longer range.</div>`
    }`,
  );
}

export function registerNetworks(k: UiKit): void {
  const { ui, page, U } = k;
  const rangeOf = (q: unknown) => {
    const r = String((q as Record<string, unknown>).range ?? '');
    return NET_RANGES[r] ? r : '24h';
  };
  ui.get('/networks', async (req, reply) => {
    const range = rangeOf(req.query);
    return page(
      reply,
      networksPage(U(req), await listNetworks(k, U(req).orgId, NET_RANGES[range].hours), range),
    );
  });
  ui.get('/networks/:asn', async (req, reply) => {
    const asn = Number(param(req, 'asn').replace(/^AS/i, ''));
    if (!Number.isInteger(asn) || asn <= 0 || asn > 4294967295)
      return reply.code(404).send('Not a network number');
    const range = rangeOf(req.query);
    return page(
      reply,
      networkPage(
        U(req),
        await networkDetail(k, U(req).orgId, asn, NET_RANGES[range].hours),
        range,
      ),
    );
  });
}
