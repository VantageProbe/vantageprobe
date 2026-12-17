/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FastifyReply } from 'fastify';
import { baseUrlFor } from './config';
import { sha256, cookieHeader, COOKIE_ORG } from './auth';
import { html, layout, type Input } from './views';
import { slugifyOrg } from './users';
import { forgetRepo, getRepo, orgTestsDir } from './testrepo';
import fsp from 'node:fs/promises';

import { randomBytes } from 'node:crypto';
import { TOKEN_PREFIX } from './apicommon';
import { asSystem } from './db';
import { evidenceFor } from './evidence';
import { deleteSecret, putExternalSecret, putSecret, SecretError } from './secrets';
import type { AccountKit } from './accountkit';
import { isUuid } from './accountkit';
import { param } from './input';

export function registerAdministration(kit: AccountKit): void {
  const { ui, db, cfg, page, U, back, tokenRole, needSuper } = kit;
  const backTo = (reply: FastifyReply, kind: 'ok' | 'err', msg: string) =>
    reply.redirect(`/secrets?${kind}=${encodeURIComponent(msg)}`);

  ui.post('/settings/orgs', async (req, reply) => {
    if (!needSuper(req, reply)) return reply;
    const name = String((req.body as Input).name ?? '')
      .trim()
      .slice(0, 60);
    const slug = slugifyOrg(name);
    if (!name || !slug) return back(reply, 'err', 'Give the team a name.');
    try {
      const id = (
        await db.query('INSERT INTO orgs (slug, name) VALUES ($1,$2) RETURNING id', [slug, name])
      ).rows[0].id;
      if (U(req).userId)
        await db.query(`INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'admin')`, [
          id,
          U(req).userId,
        ]);
      await getRepo(orgTestsDir(cfg.testsDir, slug));
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        return back(reply, 'err', 'A team with that name already exists.');
      throw e;
    }
    reply.header(
      'set-cookie',
      cookieHeader(cfg, COOKIE_ORG, slug, 365 * 86400, req.protocol === 'https'),
    );
    return back(
      reply,
      'ok',
      `Team "${name}" created and selected. Add its agents and people next.`,
    );
  });

  // Deleting a team removes everything it owns: checks, agents, alerts, runs, evidence files,
  // tokens, memberships and its tests code.
  // ---------- API tokens (per team) ----------
  ui.post('/settings/tokens', async (req, reply) => {
    const b = req.body as Input;
    const name = String(b.name ?? '')
      .trim()
      .slice(0, 60);
    if (!name) return back(reply, 'err', 'Give the token a name, such as "ci-deploy".');
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    await db.query(
      'INSERT INTO api_tokens (org_id, name, token_hash, role, created_by) VALUES ($1,$2,$3,$4,$5)',
      [U(req).orgId, name, sha256(token), tokenRole(req, b.role), U(req).name],
    );
    const base = baseUrlFor(cfg, req);
    return page(
      reply,
      layout(
        'New API token',
        U(req),
        '/settings',
        html`<h1>API token created</h1>
      <div class="card"><p>Copy it now. It is shown once and only a fingerprint is kept.</p><pre class="mono" data-copy="the token" style="white-space:pre-wrap;word-break:break-all;user-select:all">${token}</pre>
      <p class="mut">Try it:</p><pre class="mono" data-copy="the command" style="white-space:pre-wrap;word-break:break-all">curl -H "Authorization: Bearer ${token}" ${base}/api/v1/org/checks</pre>
      <a class="btn pri" href="/settings">Back to settings</a></div>`,
      ),
    );
  });
  ui.post('/settings/secrets', async (req, reply) => {
    const b = req.body as Input;
    try {
      await putSecret(
        db,
        cfg,
        U(req).orgId,
        String(b.name ?? ''),
        String(b.value ?? ''),
        U(req).name,
      );
    } catch (e) {
      if (e instanceof SecretError) return backTo(reply, 'err', e.message);
      throw e;
    }
    return backTo(
      reply,
      'ok',
      `Secret ${String(b.name ?? '')
        .trim()
        .toUpperCase()} saved.`,
    );
  });
  ui.post('/settings/secrets/external', async (req, reply) => {
    const b = req.body as Input;
    const reference: Record<string, string> = {};
    for (const [k, v] of Object.entries(b))
      if (k.startsWith('ref_') && typeof v === 'string' && v.trim()) reference[k.slice(4)] = v;
    try {
      await putExternalSecret(
        db,
        U(req).orgId,
        String(b.name ?? ''),
        String(b.provider ?? ''),
        reference,
        U(req).name,
      );
    } catch (e) {
      if (e instanceof SecretError) return backTo(reply, 'err', e.message);
      throw e;
    }
    return backTo(
      reply,
      'ok',
      `Secret ${String(b.name ?? '')
        .trim()
        .toUpperCase()} saved. The agent fetches it when a run needs it.`,
    );
  });
  ui.post('/settings/secrets/:name/delete', async (req, reply) => {
    const ok = await deleteSecret(db, U(req).orgId, param(req, 'name'));
    return backTo(reply, ok ? 'ok' : 'err', ok ? 'Secret deleted.' : 'No such secret.');
  });
  ui.post('/settings/tokens/:id/delete', async (req, reply) => {
    const id = param(req, 'id');
    if (isUuid(id))
      await db.query('DELETE FROM api_tokens WHERE id = $1 AND org_id = $2', [id, U(req).orgId]);
    return back(reply, 'ok', 'Token revoked.');
  });

  ui.post('/settings/orgs/:slug/delete', (req, reply) =>
    asSystem(async () => {
      // removes another team's rows, so it runs unscoped
      if (!needSuper(req, reply)) return reply;
      const slug = param(req, 'slug');
      const org = (await db.query('SELECT id, name FROM orgs WHERE slug = $1', [slug])).rows[0];
      if (!org) return back(reply, 'err', 'No such team.');
      if (String((req.body as Input).confirm ?? '').trim() !== org.name)
        return back(
          reply,
          'err',
          `To delete ${org.name}, type its name exactly in the confirmation box.`,
        );
      if (Number((await db.query('SELECT count(*) AS n FROM orgs')).rows[0].n) <= 1)
        return back(reply, 'err', 'You cannot delete the only team.');
      const uids = (await db.query('SELECT uid FROM runs WHERE org_id = $1', [org.id])).rows.map(
        (r) => r.uid as string,
      );
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM runs WHERE org_id = $1', [org.id]);
        await client.query('DELETE FROM alert_events WHERE org_id = $1', [org.id]);
        await client.query('DELETE FROM orgs WHERE id = $1', [org.id]); // cascades to checks, agents, jobs, alerts, maintenance, members, tokens
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      for (const uid of uids)
        await evidenceFor(cfg)
          .remove(uid)
          .catch(() => undefined);
      if (slug !== 'main') {
        const dir = orgTestsDir(cfg.testsDir, slug);
        forgetRepo(dir);
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (U(req).orgSlug === slug)
        reply.header('set-cookie', cookieHeader(cfg, COOKIE_ORG, '', 0, req.protocol === 'https'));
      return back(reply, 'ok', `Team "${org.name}" and everything in it was deleted.`);
    }),
  );

  ui.post('/settings/users/:uid/disable', async (req, reply) => {
    if (!needSuper(req, reply)) return reply;
    const uid = param(req, 'uid');
    if (!isUuid(uid) || uid === U(req).userId)
      return back(reply, 'err', 'You cannot disable your own account.');
    const r = await db.query(
      'UPDATE users SET disabled = NOT disabled WHERE id = $1 RETURNING disabled',
      [uid],
    );
    if (r.rows[0]?.disabled) await db.query('DELETE FROM sessions WHERE user_id = $1', [uid]);
    return back(reply, 'ok', 'Account updated.');
  });

  // A per-team limit on stored evidence: over it, that team's oldest evidence goes first (see storagehealth.ts).
  ui.post('/settings/storage/quota', async (req, reply) => {
    if (!needSuper(req, reply)) return reply;
    const b = req.body as Input;
    const id = String(b.team ?? '');
    const raw = String(b.quota_gb ?? '').trim();
    const gb = raw === '' ? null : Number(raw);
    if (!isUuid(id)) return back(reply, 'err', 'Pick a team.');
    if (gb !== null && (!Number.isFinite(gb) || gb < 0.1 || gb > 1_000_000))
      return back(
        reply,
        'err',
        'The quota is a number of GB between 0.1 and 1,000,000, or empty for no limit.',
      );
    const r = await db.query(
      'UPDATE orgs SET evidence_quota_gb = $2 WHERE id = $1 RETURNING name',
      [id, gb],
    );
    if (!r.rowCount) return back(reply, 'err', 'That team no longer exists.');
    return back(
      reply,
      'ok',
      gb === null
        ? `${r.rows[0].name} has no evidence quota.`
        : `${r.rows[0].name} may keep ${gb} GB of evidence.`,
    );
  });
  ui.post('/settings/users/:uid/superadmin', async (req, reply) => {
    if (!needSuper(req, reply)) return reply;
    const uid = param(req, 'uid');
    if (!isUuid(uid) || uid === U(req).userId)
      return back(reply, 'err', 'You cannot change your own site-admin status.');
    await db.query('UPDATE users SET superadmin = NOT superadmin WHERE id = $1', [uid]);
    return back(reply, 'ok', 'Account updated.');
  });
}
