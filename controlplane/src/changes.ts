import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import { can } from './permissions';
import type { Db } from './db';
import { html, layout, when } from './views';
import type { ChangeEventRow } from './dbtypes';
import { releaseGate } from './releasegate';
import { gateBadge } from './pages.gate';

/**
 * Change tracking. A deploy, a config change or an incident is recorded once (from CI with the API
 * or CLI, or by hand) and then:
 * drawn on the charts of every check it touches, mentioned in alerts that fire soon after it, and
 * measured: runs before against
 * runs after, per check, so "did the deploy make things worse?" has an answer instead of an
 * argument.
 */
export const KINDS = ['deploy', 'config', 'incident', 'other'] as const;
export type Kind = (typeof KINDS)[number];
export class ChangeError extends Error {}

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export interface ChangeIn {
  title?: unknown;
  kind?: unknown;
  detail?: unknown;
  url?: unknown;
  tag?: unknown;
  group?: unknown;
  check?: unknown;
  ts?: unknown;
}

export async function recordChange(
  db: Db,
  orgId: string,
  b: ChangeIn,
  actor: string,
  source: string,
): Promise<string> {
  const title = String(b.title ?? '')
    .trim()
    .slice(0, 160);
  if (!title) throw new ChangeError('A change needs a title, for example "deploy v1.4.2".');
  const kind = String(b.kind ?? 'deploy') as Kind;
  if (!KINDS.includes(kind)) throw new ChangeError(`kind must be one of ${KINDS.join(', ')}.`);
  const url = String(b.url ?? '').trim();
  if (url) {
    try {
      if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error();
    } catch {
      throw new ChangeError('url must be a full http(s) address.');
    }
  }
  const scopes = [b.tag, b.group, b.check].filter(
    (x) => x !== undefined && x !== null && String(x).trim() !== '',
  );
  if (scopes.length > 1)
    throw new ChangeError(
      'Scope a change to one thing: a tag, a group or a check (or leave all three out for everything).',
    );
  let checkId: string | null = null;
  if (b.check !== undefined && b.check !== null && String(b.check).trim()) {
    const c = (
      await db.query('SELECT id FROM checks WHERE org_id = $1 AND (slug = $2 OR id::text = $2)', [
        orgId,
        String(b.check).trim(),
      ])
    ).rows[0];
    if (!c) throw new ChangeError(`Unknown check "${String(b.check)}".`);
    checkId = c.id;
  }
  let ts: Date | null = null;
  if (b.ts !== undefined && b.ts !== null && String(b.ts) !== '') {
    ts = new Date(String(b.ts));
    if (Number.isNaN(ts.getTime()))
      throw new ChangeError('ts must be a date and time, for example 2026-11-25T14:03:00Z.');
    if (ts.getTime() > Date.now() + 5 * 60_000)
      throw new ChangeError('ts cannot be in the future.');
    if (ts.getTime() < Date.now() - 90 * 86400_000)
      throw new ChangeError('ts is more than 90 days ago.');
  }
  const r = await db.query(
    `INSERT INTO change_events (org_id, ts, kind, title, detail, url, check_id, group_name, tag, created_by, source) VALUES ($1, COALESCE($2, now()), $3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [
      orgId,
      ts,
      kind,
      title,
      String(b.detail ?? '')
        .trim()
        .slice(0, 2000) || null,
      url || null,
      checkId,
      String(b.group ?? '').trim() || null,
      String(b.tag ?? '')
        .trim()
        .toLowerCase() || null,
      actor.slice(0, 80),
      source,
    ],
  );
  return r.rows[0].id;
}

/** A change applies to a check when it is unscoped or scoped to this check, its group or one of its tags. */
export const SCOPE = `(e.check_id IS NULL AND e.group_name IS NULL AND e.tag IS NULL OR e.check_id = c.id OR e.group_name = c.group_name OR e.tag = ANY(c.tags))`;

export async function changesForCheck(
  db: Db,
  orgId: string,
  checkId: string,
  from: Date,
  to: Date,
): Promise<{ t: number; label: string }[]> {
  const rows = (
    await db.query(
      `SELECT e.ts, e.kind, e.title FROM change_events e JOIN checks c ON c.id = $2 WHERE e.org_id = $1 AND e.ts >= $3 AND e.ts <= $4 AND ${SCOPE} ORDER BY e.ts`,
      [orgId, checkId, from, to],
    )
  ).rows;
  return rows.map((r) => ({ t: new Date(r.ts).getTime(), label: `${r.kind}: ${r.title}` }));
}

/** One line for an alert: what changed shortly before it fired. Empty when nothing did. */
export async function recentChangesText(
  db: Db,
  orgId: string,
  checkId: string,
  minutes = 60,
): Promise<string> {
  const rows = (
    await db.query(
      `SELECT e.ts, e.kind, e.title FROM change_events e JOIN checks c ON c.id = $2 WHERE e.org_id = $1 AND e.ts > now() - make_interval(mins => $3) AND ${SCOPE} ORDER BY e.ts DESC LIMIT 3`,
      [orgId, checkId, minutes],
    )
  ).rows;
  if (!rows.length) return '';
  return (
    'Recent changes: ' +
    rows
      .map(
        (r) =>
          `${r.kind} "${r.title}" (${Math.max(1, Math.round((Date.now() - new Date(r.ts).getTime()) / 60000))} min ago)`,
      )
      .join(', ')
  );
}

export interface ImpactRow {
  check: string;
  slug: string;
  runsBefore: number;
  runsAfter: number;
  availBefore: number | null;
  availAfter: number | null;
  p95Before: number | null;
  p95After: number | null;
  verdict: 'worse' | 'better' | 'same' | 'unknown';
}

/** Runs before the change against runs after it, over a window of up to an hour each side (shorter if the change is recent). */
export async function impactOf(
  db: Db,
  orgId: string,
  change: { id: string; ts: Date | string },
): Promise<{ windowMin: number; rows: ImpactRow[] } | null> {
  const ts = new Date(change.ts);
  const minutes = Math.min(60, Math.floor((Date.now() - ts.getTime()) / 60000));
  if (minutes < 10) return null;
  const rows = (
    await db.query(
      `SELECT c.id, c.name, c.slug,
        count(*) FILTER (WHERE r.ts < $3::timestamptz)::int AS nb, count(*) FILTER (WHERE r.ts < $3::timestamptz AND r.status = 'passed')::int AS pb,
        count(*) FILTER (WHERE r.ts >= $3::timestamptz)::int AS na, count(*) FILTER (WHERE r.ts >= $3::timestamptz AND r.status = 'passed')::int AS pa,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.ts < $3::timestamptz AND r.status = 'passed') AS p95b,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY r.duration_ms) FILTER (WHERE r.ts >= $3::timestamptz AND r.status = 'passed') AS p95a
     FROM change_events e JOIN checks c ON c.org_id = e.org_id AND ${SCOPE}
     JOIN runs r ON r.check_id = c.id AND NOT COALESCE(r.maintenance, false) AND NOT COALESCE(r.manual, false) AND r.ts >= $3::timestamptz - make_interval(mins => $4::int) AND r.ts < $3::timestamptz::timestamptz + make_interval(mins => $4::int)
     WHERE e.id = $1 AND e.org_id = $2 GROUP BY c.id, c.name, c.slug ORDER BY c.name LIMIT 40`,
      [change.id, orgId, ts, minutes],
    )
  ).rows;
  const out: ImpactRow[] = rows.map((r) => {
    const enough = r.nb >= 5 && r.na >= 5;
    const ab = r.nb ? (100 * r.pb) / r.nb : null,
      aa = r.na ? (100 * r.pa) / r.na : null;
    const pb = r.p95b === null ? null : Number(r.p95b),
      pa = r.p95a === null ? null : Number(r.p95a);
    let verdict: ImpactRow['verdict'] = 'unknown';
    if (enough && ab !== null && aa !== null) {
      const slower = pb !== null && pa !== null && pa - pb >= 50 && pa >= pb * 1.25,
        faster = pb !== null && pa !== null && pb - pa >= 50 && pb >= pa * 1.25;
      verdict = aa <= ab - 2 || slower ? 'worse' : aa >= ab + 2 || faster ? 'better' : 'same';
    }
    return {
      check: r.name,
      slug: r.slug,
      runsBefore: r.nb,
      runsAfter: r.na,
      availBefore: ab,
      availAfter: aa,
      p95Before: pb,
      p95After: pa,
      verdict,
    };
  });
  return { windowMin: minutes, rows: out };
}

export function registerChanges(
  ui: FastifyInstance,
  db: Db,
  page: (reply: FastifyReply, body: string) => FastifyReply,
): void {
  const U = (req: FastifyRequest): User => req.user!;
  const admin = (u: User) => can(u, 'changes.edit') && !u.groups;
  const render = async (req: FastifyRequest, reply: FastifyReply, flash = '', code = 200) => {
    const u = U(req);
    const list = (
      await db.query(
        `SELECT e.id, e.ts, e.kind, e.title, e.detail, e.url, e.group_name, e.tag, e.created_by, e.source, c.name AS check_name FROM change_events e LEFT JOIN checks c ON c.id = e.check_id WHERE e.org_id = $1 ORDER BY e.ts DESC LIMIT 40`,
        [u.orgId],
      )
    ).rows;
    const gates = new Map<string, Awaited<ReturnType<typeof releaseGate>>>();
    for (const e of list.slice(0, 15)) gates.set(e.id, await releaseGate(db, u.orgId, e.id));
    const scope = (e: ChangeEventRow & { check_name?: string | null }) =>
      e.check_name
        ? `check ${e.check_name}`
        : e.tag
          ? `tag ${e.tag}`
          : e.group_name
            ? `group ${e.group_name}`
            : 'everything';
    return page(
      reply.code(code),
      layout(
        'Changes',
        u,
        '/changes',
        html`
      <div class="head"><div><h1>Changes</h1><div class="sub">Deploys, configuration changes and incidents, each with a release gate: did any check get worse after it? Record them from CI so every chart and alert knows.</div></div></div>
      ${flash ? html`<div class="err" role="alert">${flash}</div>` : ''}
      ${
        admin(u)
          ? html`<form method="post" action="/changes" class="card"><div class="row"><div><label for="ct">What changed</label><input id="ct" type="text" name="title" required maxlength="160" placeholder="deploy checkout v1.4.2"></div>
        <div><label for="ck">Kind</label><select id="ck" name="kind">${KINDS.map((k) => html`<option value="${k}">${k.charAt(0).toUpperCase() + k.slice(1)}</option>`)}</select></div></div>
        <div class="row"><div><label for="cs">Affects <small>(a tag, or leave blank for everything)</small></label><input id="cs" type="text" name="tag" placeholder="checkout"></div>
        <div><label for="cu">Link <small>(optional)</small></label><input id="cu" type="text" name="url" placeholder="https://github.com/acme/shop/releases/tag/v1.4.2"></div></div>
        <p><button class="pri">Record change</button> <span class="mut">From CI: <span class="mono">vantageprobe change --title "deploy v1.4.2" --tag checkout</span></span></p></form>`
          : ''
      }
      <div class="card flush">${
        list.length
          ? html`<table class="tbl"><thead><tr><th style="padding-left:18px">When</th><th>Change</th><th>Affects</th><th>Release gate</th></tr></thead><tbody>
        ${list.map((e) => {
          const g = gates.get(e.id);
          const worse = g?.checks.filter((c) => c.verdict === 'regressed').length ?? 0;
          const better = g?.checks.filter((c) => c.verdict === 'improved').length ?? 0;
          return html`<tr><td style="padding-left:18px;white-space:nowrap">${when(e.ts)}</td><td><span class="chip" title="${e.kind}">${e.kind.charAt(0).toUpperCase() + e.kind.slice(1)}</span> <a href="/changes/${e.id}">${e.title}</a>${e.url ? html` <a href="${e.url}" target="_blank" rel="noopener noreferrer" class="mut" aria-label="Link for ${e.title}">↗</a>` : ''} <span class="mut">by ${e.created_by}</span></td><td>${scope(e)}</td>
          <td>${
            !g
              ? html`<a href="/changes/${e.id}" class="mut">Compare runs</a>`
              : html`<a href="/changes/${e.id}" class="gate-cell">${gateBadge(g.status)}${worse ? html` <span class="mut">${worse} worse</span>` : ''}${better ? html` <span class="mut">${better} better</span>` : ''}${!worse && !better && g.checks.length ? html` <span class="mut">${g.checks.length} check${g.checks.length === 1 ? '' : 's'}</span>` : ''}</a>`
          }</td></tr>`;
        })}</tbody></table>`
          : html`<div class="empty"><b>No changes recorded</b>Record a deploy from CI and it shows up on every affected chart.</div>`
      }</div>`,
      ).toString(),
    );
  };
  ui.get('/changes', (req, reply) => render(req, reply));
  ui.post('/changes', async (req, reply) => {
    if (!admin(U(req))) return reply.code(403).send('Only team admins record changes.');
    try {
      await recordChange(db, U(req).orgId, req.body as ChangeIn, U(req).name, 'ui');
    } catch (e) {
      if (e instanceof ChangeError) return render(req, reply, e.message, 400);
      throw e;
    }
    return reply.redirect('/changes');
  });
}
void isUuid;
