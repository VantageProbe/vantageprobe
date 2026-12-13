import type { User } from './auth';
import { sectionTabs, typeLabel } from './pages.kit';
import { slowerThanUsual } from './why';
import { stepLabel } from './stepphases';
import { html, layout, esc, fmtMs, p95Of, raw, spark, utcShort, type Num, type Raw } from './views';
import { ichart, niceScale, type Band } from './charts';

export const RANGES: Record<string, { label: string; hours: number }> = {
  '24h': { label: '24 hours', hours: 24 },
  '7d': { label: '7 days', hours: 168 },
  '30d': { label: '30 days', hours: 720 },
};

/** A check in the picker above the latency chart. */
export interface DashCheck {
  id: string;
  name: string;
  type: string;
}

/** The headline numbers for the range, and the availability and 95th percentile of the range before it. */
export interface DashKpi {
  runs: number;
  failed: number;
  avail: Num;
  p95: Num;
  prev_avail: Num;
  prev_p95: Num;
}

/** One check over the range: how it did, and a sparkline of its response time. */
export interface DashCheckRow extends DashCheck {
  runs: Num;
  failed: Num;
  avail: Num;
  p50: Num;
  p95: Num;
  flaky?: Num;
  degraded?: Num;
  spark: number[];
}

/** One datapoint of a chart: when it starts, and what happened in it. */
export interface DashBucket {
  t: Date | string | number;
  runs: Num;
  failed: Num;
  p50?: Num;
  p95?: Num;
}

/** How one check did from one site, for the heat grid. */
export interface DashHeat {
  check_id: string;
  name: string;
  site: string;
  runs: Num;
  avail: Num;
}

/** A step's time now and in the range before, for the steps that slowed down. */
export interface DashStep {
  check_id: string;
  check: string;
  suite: string;
  step: string;
  now_ms: Num;
  prev_ms: Num;
  now_n: number;
  prev_n: number;
}

/** A network that traffic to the checks' targets came through, for the origins table. */
export interface DashOrigin {
  asn: Num;
  org: string | null;
  runs: Num;
  avg_loss: Num;
  sites: Num;
}

/** An error text, how often it was seen and across how many checks. */
export interface DashError {
  error: string;
  n: Num;
  total?: Num;
  checks: Num;
}

export interface DashView {
  range: string;
  check: string; // selected check id for the latency chart, '' = all
  checks: DashCheck[];
  kpi: DashKpi;
  perCheck: DashCheckRow[];
  buckets: DashBucket[]; // availability buckets
  trendBuckets: DashBucket[]; // response time buckets of the selected check
  heat: DashHeat[];
  steps: DashStep[];
  origins: DashOrigin[];
  errors: DashError[];
  maintExcluded: number;
  binSecs: number; // width of one datapoint on the response-time chart
  availBinSecs: number;
  bands: Band[]; // alert and maintenance periods drawn behind the response time chart
}

export const binLabel = (secs: number) =>
  secs < 3600
    ? `${Math.round(secs / 60)} min`
    : secs < 86400
      ? `${+(secs / 3600).toFixed(1)} h`
      : `${+(secs / 86400).toFixed(1)} d`;
const winHref = (t: unknown, binSecs: number, check: string) => {
  const a = new Date(String(t)).getTime();
  return `/window?from=${encodeURIComponent(new Date(a).toISOString())}&to=${encodeURIComponent(new Date(a + binSecs * 1000).toISOString())}${check ? `&check=${check}` : ''}`;
};

const pct = (v: unknown, d = 2) => {
  const n = Number(v);
  if (v === null || v === undefined || !Number.isFinite(n)) return '–';
  const f = n >= 99 && n < 100 ? Math.floor(n * 10 ** d) / 10 ** d : n;
  return `${Number(f.toFixed(d))}%`.replace(/(\.\d*?)0+%$/, '$1%').replace(/\.%$/, '%');
};
const tone = (a: unknown) => {
  const n = Number(a);
  return !Number.isFinite(n) ? 'none' : n >= 99.5 ? 'ok' : n >= 95 ? 'warn' : 'bad';
};
const delta = (now: unknown, prev: unknown, invert = false) => {
  const a = Number(now),
    b = Number(prev);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return '';
  const d = ((a - b) / b) * 100;
  if (Math.abs(d) < 3) return html`<span class="muted">steady</span>`;
  const worse = invert ? d < 0 : d > 0;
  return html`<span style="color:var(${worse ? '--bad' : '--ok'})">${d > 0 ? '+' : ''}${d.toFixed(0)}%</span>`;
};

function trendStatic(b: DashBucket[], binSecs: number, check: string): Raw {
  if (b.length < 2)
    return html`<div class="empty"><b>Not enough data yet</b>Charts appear after a few runs.</div>`;
  const W = 960,
    H = 220,
    L = 52,
    R = 10,
    T = 12,
    B = 22;
  const { top, ticks } = niceScale(Math.max(...b.map((r) => Number(r.p95 ?? 0))));
  const n = b.length;
  const x = (i: number) => L + (i / (n - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - v / top) * (H - T - B);
  const line = (k: 'p50' | 'p95', color: string, w: number) => {
    const pts = b
      .map((r, i) =>
        r[k] === null || r[k] === undefined
          ? null
          : `${x(i).toFixed(1)},${y(Number(r[k])).toFixed(1)}`,
      )
      .filter(Boolean);
    return pts.length > 1
      ? `<polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round"/>`
      : '';
  };
  const bw = Math.max(2, (W - L - R) / n - 1);
  const fails = b
    .map((r, i) =>
      Number(r.failed) > 0
        ? `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${T}" width="${bw.toFixed(1)}" height="${H - T - B}" fill="var(--bad)" opacity="${Math.min(0.5, 0.15 + Number(r.failed) / Math.max(1, Number(r.runs)))}"><title>${r.failed} of ${r.runs} runs failed</title></rect>`
        : '',
    )
    .join('');
  const grid = ticks
    .map(
      (v) =>
        `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text x="${L - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="tick">${esc(fmtMs(v))}</text>`,
    )
    .join('');
  const t = (r: DashBucket) => utcShort(r.t);
  const hits = b
    .map(
      (r, i) =>
        `<a href="${esc(winHref(r.t, binSecs, check))}" class="hit"><rect x="${(x(i) - (W - L - R) / n / 2).toFixed(1)}" y="${T}" width="${((W - L - R) / n).toFixed(1)}" height="${H - T - B}" fill="transparent"><title>${esc(t(r))} · ${r.runs} runs${Number(r.failed) ? `, ${r.failed} failed` : ''}${r.p95 != null ? ` · p50 ${fmtMs(r.p50)} · p95 ${fmtMs(r.p95)}` : ''}. Click to see everything in this ${binLabel(binSecs)}.</title></rect></a>`,
    )
    .join('');
  return raw(`<div class="legend"><span><i style="background:var(--s1)"></i>p50</span><span><i style="background:var(--s4)"></i>p95</span><span><i style="background:var(--bad);opacity:.4"></i>failures in interval</span></div>
    <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Response time percentiles">${grid}${fails}${line('p95', 'var(--s4)', 2)}${line('p50', 'var(--s1)', 2.2)}${hits}</svg>
    <div class="sp mut" style="justify-content:space-between;margin-left:${L}px"><time datetime="${esc(new Date(b[0].t).toISOString())}">${esc(new Date(b[0].t).toISOString().slice(0, 16).replace('T', ' '))} UTC</time><time datetime="${esc(new Date(b[n - 1].t).toISOString())}">${esc(new Date(b[n - 1].t).toISOString().slice(0, 16).replace('T', ' '))} UTC</time></div>`);
}

function trend(b: DashBucket[], binSecs: number, check: string, bands: Band[]): Raw {
  const fallback = trendStatic(b, binSecs, check);
  if (b.length < 2) return fallback;
  const ms = (r: DashBucket) => new Date(r.t).getTime();
  const pts = (k: 'p50' | 'p95'): [number, number | null, Record<string, unknown>][] =>
    b.map((r) => [
      ms(r),
      r[k] === null || r[k] === undefined ? null : Number(r[k]),
      { runs: Number(r.runs), failed: Number(r.failed) },
    ]);
  return ichart(
    {
      unit: 'ms',
      label: 'Response time percentiles',
      bin: binSecs,
      check: check || undefined,
      series: [
        { id: 'p50', label: 'p50', color: 'var(--s1)', width: 2.2, points: pts('p50') },
        { id: 'p95', label: 'p95', color: 'var(--s4)', width: 2, points: pts('p95') },
      ],
      marks: b
        .filter((r) => Number(r.failed) > 0)
        .map((r) => ({ t: ms(r), w: binSecs * 1000, n: Number(r.failed), of: Number(r.runs) })),
      bands,
    },
    fallback,
  );
}

function availBars(b: DashBucket[], binSecs: number): Raw {
  if (!b.length) return raw('');
  return raw(
    `<div class="abar" role="group" aria-label="Availability over the period, one bar per interval">${b
      .map((r) => {
        const a = Number(r.runs) ? 100 * (1 - Number(r.failed) / Number(r.runs)) : null;
        const c = a === null ? 'n' : a >= 99.5 ? 'o' : a >= 90 ? 'w' : 'b';
        return `<a href="${esc(winHref(r.t, binSecs, ''))}" class="${c}" title="${esc(utcShort(r.t))}: ${a === null ? 'no runs' : `${a.toFixed(1)}% of ${r.runs} runs passed`}. Click for details."></a>`;
      })
      .join('')}</div>`,
  );
}

export function dashboardsPage(u: User, d: DashView) {
  const R = RANGES[d.range];
  // A grid of every check by every site is unreadable past a screenful, so it shows the sites and
  // checks with the least availability, and
  // says how many are left out. Smaller fleets see all of it.
  const MAX_SITES = 14;
  const MAX_CHECKS = 30;
  const worst = <K>(key: (h: DashHeat) => K, limit: number) => {
    const sum = new Map<K, { total: number; n: number }>();
    for (const h of d.heat) {
      const e = sum.get(key(h)) ?? { total: 0, n: 0 };
      e.total += Number(h.avail ?? 100);
      e.n += 1;
      sum.set(key(h), e);
    }
    return [...sum.entries()]
      .sort((a, b) => a[1].total / a[1].n - b[1].total / b[1].n)
      .slice(0, limit)
      .map(([k]) => k);
  };
  const allSites = new Set(d.heat.map((h) => h.site));
  const allChecks = new Map(d.heat.map((h) => [h.check_id, h.name]));
  const keepSites = new Set(allSites.size > MAX_SITES ? worst((h) => h.site, MAX_SITES) : allSites);
  const keepChecks = new Set(
    allChecks.size > MAX_CHECKS ? worst((h) => h.check_id, MAX_CHECKS) : allChecks.keys(),
  );
  const sites = [...keepSites].sort();
  const hcks = [...allChecks.entries()]
    .filter(([id]) => keepChecks.has(id))
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  const hidden =
    allSites.size > keepSites.size || allChecks.size > keepChecks.size
      ? `Showing the ${hcks.length} of ${allChecks.size} checks and ${sites.length} of ${allSites.size} sites with the lowest availability.`
      : '';
  const cell = new Map(d.heat.map((h) => [`${h.check_id}|${h.site}`, h]));
  const k = d.kpi;
  // only steps that really got slower (the rule a run's "slower than usual" uses), the most time added first
  const regress = d.steps
    .map((s) => ({ ...s, now: Number(s.now_ms), prev: Number(s.prev_ms) }))
    .filter((s) => s.prev > 0 && slowerThanUsual(s.now, s.prev))
    .map((s) => ({ ...s, added: s.now - s.prev }))
    .sort((a, b) => b.added - a.added);
  const mostAdded = Math.max(1, ...regress.map((s) => s.added));
  return layout(
    'Fleet dashboard',
    u,
    '/dashboards',
    html`
    <div class="head"><div><h1>Fleet dashboard</h1><div class="sub">Availability, speed and network health across every check and site. Compared with the previous ${R.label}.</div></div>
      <div class="seg" aria-label="Time range">${Object.entries(RANGES).map(([key, r]) => html`<a href="/dashboards?range=${key}${d.check ? `&check=${d.check}` : ''}" class="${key === d.range ? 'on' : ''}">${r.label}</a>`)}</div></div>
    ${sectionTabs(u, '/dashboards')}
    <div class="grid dk">
      <div class="kpi ${tone(k.avail) === 'ok' ? 'ok' : tone(k.avail) === 'bad' ? 'bad' : ''}"><span class="v">${pct(k.avail)}</span><span class="l">Availability ${delta(k.avail, k.prev_avail, true)}</span></div>
      <div class="kpi"><span class="v">${p95Of(k.p95, Number(k.runs) - Number(k.failed))}</span><span class="l">P95 response time ${delta(k.p95, k.prev_p95)}</span></div>
      <div class="kpi ${Number(k.failed) ? 'bad' : ''}"><span class="v">${Number(k.failed).toLocaleString()}</span><span class="l">Failed runs of ${Number(k.runs).toLocaleString()}</span></div>
      <div class="kpi"><span class="v">${d.perCheck.filter((c) => Number(c.avail) < 99.5).length}</span><span class="l">Checks under 99.5%</span></div>
    </div>
    ${d.maintExcluded ? html`<p class="muted" style="margin:6px 0 0">${d.maintExcluded.toLocaleString()} runs taken during maintenance windows are left out of availability.</p>` : ''}
    <h2>Availability over time <span class="muted" style="font-weight:400">each bar = ${binLabel(d.availBinSecs)} · click one for the details</span></h2>
    <div class="card pad">${availBars(d.buckets, d.availBinSecs)}</div>
    <div class="sp" style="margin-top:18px"><h2 style="margin:0">Response time <span class="muted" style="font-weight:400">one point = ${binLabel(d.binSecs)}</span></h2><span class="grow"></span>
      <form method="get" action="/dashboards" class="inline"><input type="hidden" name="range" value="${d.range}">
        <select name="check" aria-label="Check shown in the chart" onchange="this.form.submit()">${d.checks.filter((c) => c.type !== 'traceroute').map((c) => html`<option value="${c.id}" ${c.id === d.check ? 'selected' : ''}>${c.name}</option>`)}</select></form></div>
    <div class="card pad">${trend(d.trendBuckets, d.binSecs, d.check, d.bands)}</div>
    <h2>Checks</h2>
    <div class="card"><table class="tbl"><thead><tr><th>Check</th><th class="n">Availability</th><th class="n">Runs</th><th class="n">Failed</th><th class="n" title="Runs that passed only after a retry">Flaky</th><th class="n">Slow</th><th class="n">p50</th><th class="n">p95</th><th>Trend (p95)</th></tr></thead><tbody>
      ${d.perCheck.map(
        (
          c,
        ) => html`<tr><td><a href="/checks/${c.id}?range=${d.range}"><b>${c.name}</b></a> <span class="badge">${typeLabel(c.type)}</span></td>
        <td class="n"><span class="chip ${tone(c.avail) === 'ok' ? '' : tone(c.avail)}">${pct(c.avail)}</span></td><td class="n">${Number(c.runs).toLocaleString()}</td><td class="n">${Number(c.failed).toLocaleString()}</td><td class="n" title="Passed only after a retry">${Number(c.flaky) ? html`<span class="chip warn">${Number(c.flaky).toLocaleString()}</span>` : '–'}</td><td class="n" title="Passed, but slower than the check's degraded threshold">${Number(c.degraded) ? Number(c.degraded).toLocaleString() : '–'}</td>
        <td class="n">${fmtMs(c.p50)}</td><td class="n">${p95Of(c.p95, Number(c.runs) - Number(c.failed))}</td><td style="color:var(--acc)">${spark((c.spark ?? []).map(Number), 110, 26)}</td></tr>`,
      )}
      </tbody></table></div>
    <div class="two"><div>
      <h2>Availability by site</h2>
      ${hidden ? html`<p class="mut" style="margin:0 0 8px">${hidden}</p>` : ''}
      <div class="card pad" style="overflow:auto">${
        hcks.length
          ? html`<table class="matrix"><thead><tr><th><span class="sr">Check</span></th>${sites.map((s) => html`<th style="padding:6px 8px;font-weight:600;font-size:12.5px">${s}</th>`)}</tr></thead><tbody>
        ${hcks.map(
          ([id, name]) =>
            html`<tr><td style="padding:6px 12px 6px 0;font-size:13px">${name}</td>${sites.map(
              (s) => {
                const h = cell.get(`${id}|${s}`);
                return html`<td style="padding:4px"><span class="cell ${h ? tone(h.avail) : 'none'}" title="${h ? `${h.runs} runs` : 'not run here'}">${h ? pct(h.avail, 1) : '–'}</span></td>`;
              },
            )}</tr>`,
        )}
      </tbody></table>`
          : html`<div class="empty"><b>No runs in this period</b></div>`
      }</div>
      <h2>Step regressions</h2>
      <div class="card">${
        regress.length
          ? html`${regress
              .slice(0, 8)
              .map(
                (s) =>
                  html`<a class="rule regress" href="/checks/${s.check_id}?range=${d.range}"><div class="grow"><b>${stepLabel(s.step, s.suite)}</b><div class="cond">${s.check} · median of ${s.now_n.toLocaleString()} runs, against ${s.prev_n.toLocaleString()} before</div><div class="addbar" aria-hidden="true"><i style="width:${Math.max(2, (s.added / mostAdded) * 100).toFixed(1)}%"></i></div></div><span class="mono">${fmtMs(s.prev)} → ${fmtMs(s.now)}</span><b class="added">+${fmtMs(s.added)}</b></a>`,
              )}${regress.length > 8 ? html`<p class="mut" style="margin:8px 0 0">${regress.length - 8} more steps got slower.</p>` : ''}`
          : d.steps.length
            ? html`<div class="empty"><b>No step got slower</b>Every timed step is within 50 ms or 30% of its median in the previous ${R.label}.</div>`
            : html`<div class="empty"><b>No step data</b>Checks with timed steps or phases appear here once they have 10 passed runs in this period and the one before.</div>`
      }</div>
    </div><div>
      <h2>Where packet loss starts</h2>
      <div class="card">${
        d.origins.length
          ? d.origins.map(
              (o) =>
                html`<div class="rule"><div class="grow"><b>${o.asn ? html`<a href="/networks/${o.asn}">AS${o.asn} ${o.org ?? ''}</a>` : (o.org ?? 'Unknown owner')}</b><div class="cond">${o.runs} runs · seen from ${o.sites}</div></div><span class="chip bad">${Number(o.avg_loss).toFixed(0)}% avg loss</span></div>`,
            )
          : html`<div class="empty"><b>No persistent loss</b>When loss continues to the destination, the first hop's owner is listed here with the evidence.</div>`
      }</div>
      <h2>Top errors</h2>
      <div class="card">${
        d.errors.length
          ? d.errors.map(
              (e) =>
                html`<div class="rule"><div class="grow"><span class="mono" style="font-size:12px">${String(e.error).slice(0, 140)}</span><div class="cond">${e.checks}</div></div><span class="chip">${e.n}×</span></div>`,
            )
          : html`<div class="empty"><b>No errors</b>Nothing failed in this period.</div>`
      }</div>
    </div></div>
`,
  );
}
