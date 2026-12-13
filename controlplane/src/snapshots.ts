import { createHash, randomBytes } from 'node:crypto';
import { sectionTabs } from './pages.kit';
import { baseUrlFor } from './config';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import { can } from './permissions';
import type { Config } from './config';
import type { Db } from './db';
import { ichart } from './charts';
import {
  fmtMs,
  headCommon,
  html,
  layout,
  logoMark,
  raw,
  THEME_SCRIPT,
  when,
  esc,
  type Input,
  p95Of,
} from './views';
import { sha256 } from './auth';
import type { CheckRow } from './dbtypes';
import { param } from './input';

/**
 * A snapshot is a frozen, read-only view of one check over a period, behind an unguessable link
 * that needs no sign-in: for sending to an
 * ISP, a vendor or a colleague. What was shared is captured when the link is made, so later edits,
 * deletes or new runs do not change it,
 * and it can expire or be revoked. The target address and error text are only included if you
 * choose to.
 */
export const HOURS = [1, 6, 24, 72, 168, 720];
export interface SnapshotPayload {
  title: string;
  check: { name: string; type: string; target?: string };
  range: { from: string; to: string; hours: number };
  stats: {
    runs: number;
    passed: number;
    availability: number | null;
    p50: number | null;
    p95: number | null;
    flaky: number;
  };
  series: { agent: string; points: [number, number][] }[];
  failures: { ts: string; agent: string; error?: string }[];
  includeErrors: boolean;
}

const MAX_POINTS = 800;
const downsample = (pts: [number, number][]): [number, number][] => {
  if (pts.length <= MAX_POINTS) return pts;
  const size = Math.ceil(pts.length / MAX_POINTS);
  const out: [number, number][] = [];
  for (let i = 0; i < pts.length; i += size) {
    const s = pts.slice(i, i + size);
    out.push([
      s[Math.floor(s.length / 2)][0],
      Math.round(s.reduce((a, p) => a + p[1], 0) / s.length),
    ]);
  }
  return out;
};

export async function buildPayload(
  db: Db,
  orgId: string,
  checkId: string,
  o: { title?: string; hours: number; includeTarget: boolean; includeErrors: boolean },
): Promise<SnapshotPayload | null> {
  const c = (
    await db.query('SELECT name, type, target FROM checks WHERE id = $1 AND org_id = $2', [
      checkId,
      orgId,
    ])
  ).rows[0];
  if (!c) return null;
  const to = new Date(),
    from = new Date(to.getTime() - o.hours * 3600_000);
  const runs = (
    await db.query(
      `SELECT ts, status, duration_ms, agent_id, error, retry FROM runs WHERE check_id = $1 AND ts >= $2 AND ts <= $3 AND NOT maintenance ORDER BY ts LIMIT 50000`,
      [checkId, from, to],
    )
  ).rows;
  const passed = runs.filter((r) => r.status === 'passed');
  const ds = passed
    .map((r) => Number(r.duration_ms))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  const q = (p: number) =>
    ds.length ? ds[Math.min(ds.length - 1, Math.floor(p * ds.length))] : null;
  const agents = [...new Set(runs.map((r) => String(r.agent_id)))].slice(0, 6);
  return {
    title: (o.title ?? '').trim().slice(0, 120) || c.name,
    check: { name: c.name, type: c.type, ...(o.includeTarget ? { target: c.target } : {}) },
    range: { from: from.toISOString(), to: to.toISOString(), hours: o.hours },
    stats: {
      runs: runs.length,
      passed: passed.length,
      availability: runs.length ? Math.round((100000 * passed.length) / runs.length) / 1000 : null,
      p50: q(0.5),
      p95: q(0.95),
      flaky: passed.filter((r) => r.retry > 0).length,
    },
    series: agents.map((a) => ({
      agent: a,
      points: downsample(
        passed
          .filter((r) => r.agent_id === a && r.duration_ms !== null)
          .map((r) => [new Date(r.ts).getTime(), Number(r.duration_ms)] as [number, number]),
      ),
    })),
    failures: runs
      .filter((r) => r.status === 'failed')
      .slice(-60)
      .map((r) => ({
        ts: new Date(r.ts).toISOString(),
        agent: String(r.agent_id),
        ...(o.includeErrors && r.error ? { error: String(r.error).slice(0, 300) } : {}),
      })),
    includeErrors: o.includeErrors,
  };
}

export async function createSnapshot(
  db: Db,
  orgId: string,
  checkId: string,
  o: {
    title?: string;
    hours: number;
    expiresHours: number | null;
    includeTarget: boolean;
    includeErrors: boolean;
    actor: string;
  },
): Promise<string | null> {
  const payload = await buildPayload(db, orgId, checkId, o);
  if (!payload) return null;
  const token = 'snap_' + randomBytes(24).toString('base64url');
  await db.query(
    `INSERT INTO snapshots (org_id, token_hash, title, check_id, payload, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + make_interval(hours => $7) END)`,
    [
      orgId,
      sha256(token),
      payload.title,
      checkId,
      JSON.stringify(payload),
      o.actor,
      o.expiresHours,
    ],
  );
  return token;
}

export async function loadSnapshot(
  db: Db,
  token: string,
): Promise<{
  payload: SnapshotPayload;
  created_at: Date;
  expires_at: Date | null;
  created_by: string;
} | null> {
  if (!/^snap_[A-Za-z0-9_-]{20,}$/.test(token)) return null;
  const r = (
    await db.query(
      `UPDATE snapshots SET views = views + 1, last_viewed = now() WHERE token_hash = $1 AND NOT revoked AND (expires_at IS NULL OR expires_at > now()) RETURNING payload, created_at, expires_at, created_by`,
      [sha256(token)],
    )
  ).rows[0];
  return r ?? null;
}

const nonce = (s: string) => createHash('sha256').update(s).digest('base64');

export function renderSnapshot(
  p: SnapshotPayload,
  meta: { created_at: Date; expires_at: Date | null; created_by: string },
): string {
  const fmt = (iso: string | Date) => new Date(iso).toUTCString().replace(' GMT', ' UTC');
  const marks = p.failures.map((f) => ({ t: new Date(f.ts).getTime(), w: 0, n: 1 }));
  const hasSeries = p.series.some((s) => s.points.length >= 2);
  const chart = hasSeries
    ? ichart(
        {
          unit: 'ms',
          label: 'Response time',
          height: 200,
          series: p.series.map((s, i) => ({
            id: s.agent,
            label: s.agent,
            color: `var(--s${(i % 6) + 1})`,
            width: 2,
            points: s.points as [number, number | null][],
          })),
          marks,
        },
        html`<div class="empty"><b>Response time</b>Enable scripts to see the chart.</div>`,
      )
    : html`<div class="empty"><b>No response times in this period</b></div>`;
  const s = p.stats;
  return `<!doctype html><html lang="en"><head>${headCommon(`${p.title} snapshot`)}<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><style>
body{min-height:100vh}main.sn{max-width:900px;margin:0 auto;padding:40px 20px 72px}.sn h1{margin:6px 0 4px;font-size:22px;letter-spacing:-.02em}.sn .meta{color:var(--mut);margin:0 0 20px}
.sn .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 18px;margin:0 0 16px}.sn .kpis{display:flex;gap:30px;flex-wrap:wrap}.sn .kpis b{font-size:24px;font-weight:600}.sn table{width:100%;border-collapse:collapse}.sn td,.sn th{text-align:left;padding:8px 10px;border-top:1px solid var(--line)}.sn th{color:var(--mut);font-weight:500;border-top:0}
.sn .foot{color:var(--mut);font-size:12px;text-align:center;margin-top:30px}</style></head><body><main class="sn">
<span class="tile" style="display:inline-grid;width:28px;height:28px;border-radius:8px">${logoMark(15)}</span>
<h1>${esc(p.title)}</h1><p class="meta">${esc(p.check.name)} · ${esc(p.check.type)}${p.check.target ? ` · <span class="mono">${esc(p.check.target)}</span>` : ''}<br>${esc(fmt(p.range.from))} to ${esc(fmt(p.range.to))} (${p.range.hours >= 48 ? `${p.range.hours / 24} days` : `${p.range.hours} hour${p.range.hours === 1 ? '' : 's'}`}), shared ${esc(fmt(meta.created_at))}${meta.expires_at ? `, link valid until ${esc(fmt(meta.expires_at))}` : ''}</p>
<div class="card"><div class="kpis"><div><b>${s.availability === null ? '–' : `${s.availability}%`}</b><div class="mut">of ${s.runs.toLocaleString('en-US')} runs passed</div></div><div><b>${s.p50 === null ? '–' : fmtMs(s.p50)}</b><div class="mut">median response</div></div><div><b>${s.p95 === null ? '–' : p95Of(s.p95, s.passed)}</b><div class="mut">95th percentile</div></div><div><b>${s.runs - s.passed}</b><div class="mut">failed runs</div></div></div></div>
<div class="card">${chart.s}</div>
${
  p.failures.length
    ? `<div class="card"><b>Failures</b> <span class="mut">(latest ${p.failures.length})</span><table><thead><tr><th>When</th><th>From</th>${p.includeErrors ? '<th>What happened</th>' : ''}</tr></thead><tbody>${p.failures
        .slice()
        .reverse()
        .map(
          (f) =>
            `<tr><td>${esc(fmt(f.ts))}</td><td>${esc(f.agent)}</td>${p.includeErrors ? `<td>${esc(f.error ?? '')}</td>` : ''}</tr>`,
        )
        .join('')}</tbody></table></div>`
    : ''
}
<div class="foot">A frozen snapshot, shared by ${esc(meta.created_by)}. It does not update.</div></main><script src="/assets/chart.js" defer></script></body></html>`;
}

export function registerPublicSnapshots(app: FastifyInstance, db: Db): void {
  app.get('/snapshot/:token', async (req, reply) => {
    const s = await loadSnapshot(db, String((req.params as { token: string }).token));
    if (!s)
      return reply
        .code(404)
        .type('text/plain')
        .send('This snapshot does not exist, has expired, or was revoked.');
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header(
        'content-security-policy',
        `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'self' 'sha256-${nonce(THEME_SCRIPT)}'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      )
      .send(renderSnapshot(s.payload, s));
  });
}

const admin = (u: User) => can(u, 'snapshots.edit') && !u.groups;
const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const EXPIRY: [string, number | null][] = [
  ['1 hour', 1],
  ['24 hours', 24],
  ['7 days', 168],
  ['30 days', 720],
  ['never', null],
];

export function registerSnapshots(
  ui: FastifyInstance,
  db: Db,
  cfg: Config,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const base = (req: FastifyRequest) => baseUrlFor(cfg, req);
  const list = async (org: string) =>
    (
      await db.query(
        `SELECT s.id, s.title, s.created_by, s.created_at, s.expires_at, s.revoked, s.views, s.last_viewed, c.name AS check_name FROM snapshots s LEFT JOIN checks c ON c.id = s.check_id WHERE s.org_id = $1 ORDER BY s.created_at DESC LIMIT 200`,
        [org],
      )
    ).rows;

  const sharePage = (u: User, c: CheckRow, o: { fresh?: string; flash?: string; base: string }) =>
    layout(
      'Share a snapshot',
      u,
      '/snapshots',
      html`
    <div class="head"><div><h1>Share ${c.name}</h1><div class="sub">A frozen, read-only view anyone with the link can open, no sign-in. For an ISP, a vendor or a colleague.</div></div><div class="right"><a class="btn" href="/checks/${c.id}">Back</a></div></div>
    ${o.flash ? html`<div class="err" role="alert">${o.flash}</div>` : ''}
    ${o.fresh ? html`<div class="card"><h2>Link</h2><p>Copy it now. It is shown once.</p><pre class="mono" data-copy="the link" style="user-select:all;white-space:pre-wrap;word-break:break-all">${o.base}/snapshot/${o.fresh}</pre><p class="mut">Manage or revoke it under <a href="/snapshots">Snapshots</a>.</p></div>` : ''}
    <form method="post" action="/checks/${c.id}/share" class="card"><div class="row"><div><label>Title</label><input type="text" name="title" value="${c.name}" maxlength="120"></div>
      <div><label>Period</label><select name="hours">${HOURS.map((h) => html`<option value="${h}" ${h === 24 ? raw('selected') : ''}>${h >= 48 ? `Last ${h / 24} days` : `Last ${h} hour${h === 1 ? '' : 's'}`}</option>`)}</select></div></div>
      <div class="row"><div><label>Link works for</label><select name="expires_hours">${EXPIRY.map(([l, h]) => html`<option value="${h ?? ''}" ${h === 168 ? raw('selected') : ''}>${l}</option>`)}</select></div><div></div></div>
      <label style="font-weight:400"><input type="checkbox" name="include_errors" checked> Include error messages <small>(what failed and from which agent)</small></label>
      <label style="font-weight:400"><input type="checkbox" name="include_target"> Include the target address <small>(${c.target})</small></label>
      <p><button class="pri">Create link</button></p></form>`,
    );

  ui.get('/checks/:id/share', async (req, reply) => {
    const id = param(req, 'id');
    const c = isUuid(id)
      ? (
          await db.query('SELECT id, name, target FROM checks WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    return c
      ? page(reply, sharePage(U(req), c, { base: base(req) }).toString())
      : reply.code(404).send('Check not found');
  });
  ui.post('/checks/:id/share', async (req, reply) => {
    const id = param(req, 'id');
    const b = req.body as Input;
    const c = isUuid(id)
      ? (
          await db.query('SELECT id, name, target FROM checks WHERE id = $1 AND org_id = $2', [
            id,
            U(req).orgId,
          ])
        ).rows[0]
      : undefined;
    if (!c) return reply.code(404).send('Check not found');
    const hours = Number(b.hours);
    const exp =
      b.expires_hours === '' || b.expires_hours === undefined ? null : Number(b.expires_hours);
    if (!HOURS.includes(hours) || (exp !== null && !EXPIRY.some(([, h]) => h === exp)))
      return page(
        reply.code(400),
        sharePage(U(req), c, {
          base: base(req),
          flash: 'Pick a period and an expiry from the lists.',
        }).toString(),
      );
    const token = await createSnapshot(db, U(req).orgId, id, {
      title: String(b.title ?? ''),
      hours,
      expiresHours: exp,
      includeTarget: b.include_target === 'on',
      includeErrors: b.include_errors === 'on',
      actor: U(req).name,
    });
    return page(
      reply,
      sharePage(U(req), c, { base: base(req), fresh: token ?? undefined }).toString(),
    );
  });
  ui.get('/snapshots', async (req, reply) => {
    const rows = await list(U(req).orgId);
    return page(
      reply,
      layout(
        'Snapshots',
        U(req),
        '/snapshots',
        html`
      <div class="head"><div><h1>Snapshots</h1><div class="sub">Frozen, read-only views of a check that you shared by link. Create one from a check's <b>Share</b> button.</div></div></div>
    ${sectionTabs(U(req), '/snapshots')}
      <div class="card flush">${
        rows.length
          ? html`<table class="tbl"><thead><tr><th style="padding-left:18px">Snapshot</th><th>Check</th><th>Shared</th><th>Valid until</th><th class="n">Views</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
        ${rows.map((r) => {
          const dead = r.revoked || (r.expires_at && new Date(r.expires_at) < new Date());
          return html`<tr><td style="padding-left:18px">${r.title}${r.revoked ? html` <span class="badge muted">Revoked</span>` : dead ? html` <span class="badge muted">Expired</span>` : ''}</td><td>${r.check_name ?? html`<span class="mut">deleted</span>`}</td>
          <td>${when(r.created_at)} <span class="mut">by ${r.created_by}</span></td><td>${r.expires_at ? when(r.expires_at) : html`<span class="mut">never</span>`}</td><td class="n">${r.views}</td>
          <td>${admin(U(req)) && !dead ? html`<form class="inline" method="post" action="/snapshots/${r.id}/revoke"><button class="sm dng">Revoke</button></form>` : ''}</td></tr>`;
        })}</tbody></table>`
          : html`<div class="empty"><b>No snapshots yet</b>Open a check and choose Share.</div>`
      }</div>`,
      ).toString(),
    );
  });
  ui.post('/snapshots/:id/revoke', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('UPDATE snapshots SET revoked = true WHERE id = $1 AND org_id = $2', [
        id,
        U(req).orgId,
      ]);
    return reply.redirect('/snapshots');
  });
}
