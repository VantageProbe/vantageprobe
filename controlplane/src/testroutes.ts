import { listProxyProfiles } from './proxyprofiles';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { testUses } from './checkuses';
import { secretsInTest, stepsFileOf } from './testsecrets';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { testsPage } from './testpages';
import { browserDefaultsPage } from './pages.browserdefaults';
import { saveTeamBrowserSettings, settingsProblem, teamBrowserSettings } from './browsersettings';
import { can } from './permissions';
import { filesOfTest, getRepo, orgTestsDir, RepoError, RUNTIME_FILES, STARTER } from './testrepo';
import type { Input } from './views';
import type { UiKit } from './uikit';

export function registerTestRoutes(k: UiKit): void {
  const { ui, db, cfg, page, U } = k;
  // ---------- tests: edit Playwright code and deploy it to agents ----------
  /** A test's files as they were named in the past too, so a test that lost its spec or steps file keeps its whole history. */
  const sibling = (sel: string) => {
    const base = /^(.*?)(\.steps\.json|\.spec\.(ts|js))?$/.exec(sel)?.[1] ?? sel;
    return [`${base}.steps.json`, `${base}.spec.ts`, `${base}.spec.js`];
  };
  const renderTests = async (
    req: FastifyRequest,
    reply: FastifyReply,
    sel: string | null,
    extra: { flash?: string; ok?: string; content?: string } = {},
  ) => {
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    const files = await repo.files();
    if (sel === null && files[0]) sel = files[0].path;
    let content = extra.content ?? '';
    if (sel !== null) {
      try {
        if (extra.content === undefined) content = await repo.read(sel);
      } catch {
        content = '';
        sel = files[0]?.path ?? null;
      }
    }
    const checks = sel
      ? (
          await db.query(
            `SELECT id, name, target, interval_seconds, enabled FROM checks WHERE type = 'browser' AND config->>'spec' = $1 AND org_id = $2 ORDER BY name`,
            [sel, U(req).orgId],
          )
        ).rows
      : [];
    const isSpec = sel !== null && /\.spec\.(ts|js)$/.test(sel);
    const uses = isSpec
      ? await testUses(
          db,
          U(req).orgId,
          [content, (await repo.read(stepsFileOf(sel!) ?? '').catch(() => '')) ?? ''],
          await secretsInTest((p) => repo.read(p).catch(() => null), sel!),
        )
      : null;
    return page(
      reply,
      testsPage(U(req), {
        uses,
        files,
        dirty: await repo.dirty(),
        sel,
        content,
        // the history of this test, not of every test: only the deploys that touched its files
        log: await repo.log(
          30,
          sel
            ? [
                ...new Set([
                  ...filesOfTest(
                    sel,
                    files.map((f) => f.path),
                  ),
                  ...sibling(sel),
                ]),
              ]
            : undefined,
        ),
        head: await repo.head(),
        checks,
        changes: await repo.changes().catch(() => []),
        remote: cfg.testsRemote,
        ...extra,
      }),
    );
  };

  const defaultsPage = async (
    req: FastifyRequest,
    reply: FastifyReply,
    extra: { ok?: string; err?: string } = {},
  ) => {
    const org = U(req).orgId;
    const checks = (
      await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM checks WHERE org_id = $1 AND type = 'browser'",
        [org],
      )
    ).rows[0].n;
    return page(
      reply,
      browserDefaultsPage(U(req), {
        settings: await teamBrowserSettings(db, org),
        checks,
        proxyNames: (await listProxyProfiles(db, org)).map((p) => p.name),
        ...extra,
      }),
    );
  };
  ui.get('/tests/defaults', async (req, reply) =>
    defaultsPage(req, reply, {
      ok: String((req.query as Input).ok ?? ''),
      err: String((req.query as Input).err ?? ''),
    }),
  );
  ui.post('/tests/defaults', async (req, reply) => {
    if (!can(U(req), 'tests.edit'))
      return reply.code(403).send('Only team admins can change these.');
    const problem = settingsProblem(req.body as Input);
    if (problem) return reply.redirect(`/tests/defaults?err=${encodeURIComponent(problem)}`);
    const saved = await saveTeamBrowserSettings(db, U(req).orgId, req.body as Input, U(req).name);
    return reply.redirect(
      `/tests/defaults?ok=${encodeURIComponent(Object.keys(saved).length ? 'Saved. New runs use these defaults.' : 'Saved. Nothing is set, so the built-in values apply.')}`,
    );
  });

  // Where a check's test name leads: a no-code test opens in the step builder, any other in the code editor.
  ui.get('/tests/open', async (req, reply) => {
    const spec = String((req.query as Input).spec ?? '');
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    const all = (await repo.files()).map((f) => f.path);
    const base = /^(.*)\.spec\.(ts|js)$/.exec(spec)?.[1];
    if (base !== undefined && all.includes(`${base}.steps.json`))
      return reply.redirect(`/tests/builder?name=${encodeURIComponent(base)}`);
    return reply.redirect(`/tests?file=${encodeURIComponent(spec)}`);
  });

  ui.get('/tests', async (req, reply) =>
    renderTests(req, reply, ((req.query as Input).file as string) ?? null),
  );

  ui.post('/tests/save', async (req, reply) => {
    const b = req.body as Input;
    const rel = String(b.path ?? '');
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    try {
      await repo.write(rel, String(b.content ?? ''));
      if (b.do === 'deploy') {
        const r = await repo.deploy(String(b.message ?? ''), U(req).name, cfg.testsRemote);
        return renderTests(req, reply, rel, {
          ok: r.changed
            ? `Deployed ${r.commit}${r.pushed ? ' and pushed to the remote' : ''}. Agents pick it up on their next sync.`
            : 'Nothing to deploy: no changes.',
        });
      }
      return renderTests(req, reply, rel, { ok: 'Draft saved. Deploy to send it to agents.' });
    } catch (e) {
      if (e instanceof RepoError)
        return renderTests(req, reply, rel || null, {
          flash: e.message,
          content: String(b.content ?? ''),
        });
      throw e;
    }
  });

  ui.post('/tests/new', async (req, reply) => {
    const rel = String((req.body as Input).path ?? '').trim();
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    try {
      if (!/\.(ts|js)$/.test(rel)) throw new RepoError('New files must end in .ts or .js.');
      if ((await repo.files()).some((f) => f.path === rel))
        throw new RepoError('That file already exists.');
      await repo.write(rel, /\.spec\./.test(rel) ? STARTER : '');
      return reply.redirect(`/tests?file=${encodeURIComponent(rel)}`);
    } catch (e) {
      if (e instanceof RepoError) return renderTests(req, reply, null, { flash: e.message });
      throw e;
    }
  });

  // Delete a test: its file and, for a no-code test, its steps file with it. A draft like any other change: Deploy sends it to the agents, Discard brings it back.
  ui.post('/tests/delete', async (req, reply) => {
    if (!can(U(req), 'tests.edit') || U(req).groups)
      return reply.code(403).send('Deleting tests needs permission to edit tests.');
    const rel = String((req.body as Input).path ?? '');
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    const all = (await repo.files()).map((f) => f.path);
    // a refusal is not a change: it answers with an error status, so the audit log does not record a delete that did not happen
    if (!all.includes(rel))
      return renderTests(req, reply.code(409), null, { flash: 'That file does not exist.' });
    if (RUNTIME_FILES.has(rel.split('/').pop() ?? ''))
      return renderTests(req, reply.code(409), rel, {
        flash: `${rel} is part of what makes tests run here. VantageProbe keeps it up to date, so it is not deleted from the interface.`,
      });
    const files = filesOfTest(rel, all);
    const specs = files.filter((f) => /\.spec\.(ts|js)$/.test(f));
    const used = (
      await db.query(
        `SELECT name FROM checks WHERE org_id = $1 AND type = 'browser' AND config->>'spec' = ANY($2::text[]) ORDER BY name`,
        [U(req).orgId, specs],
      )
    ).rows.map((r) => r.name as string);
    if (used.length)
      return renderTests(req, reply.code(409), rel, {
        flash: `${files.join(' and ')} cannot be deleted while ${used.length === 1 ? 'a check runs it' : `${used.length} checks run it`}: ${used.join(', ')}. Point ${used.length === 1 ? 'it' : 'them'} at another test, or delete ${used.length === 1 ? 'it' : 'them'}, first.`,
      });
    for (const f of files) await repo.remove(f);
    return renderTests(req, reply, null, {
      ok: `Deleted ${files.join(' and ')}. This is a draft: Deploy to remove it from the agents, or Discard to bring it back.`,
    });
  });

  ui.post('/tests/discard', async (req, reply) => {
    await (await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug))).discard();
    return reply.redirect('/tests');
  });

  // Roll one test back to how it was in an older deploy. A new commit, so nothing is rewritten and the rollback is itself in the history.
  ui.post('/tests/rollback', async (req, reply) => {
    if (!can(U(req), 'tests.edit') || U(req).groups)
      return reply.code(403).send('Rolling back tests needs permission to edit tests.');
    const b = req.body as Input;
    const repo = await getRepo(orgTestsDir(cfg.testsDir, U(req).orgSlug));
    const rel = String(b.path ?? '');
    try {
      const existing = (await repo.files()).map((f) => f.path);
      if (!rel) throw new RepoError('Open a test first: a rollback is for one test at a time.');
      const head = await repo.rollbackTest(String(b.commit ?? ''), rel, existing, U(req).name);
      if (cfg.testsRemote) await repo.push(cfg.testsRemote);
      const stillThere = (await repo.files()).some((f) => f.path === rel);
      return renderTests(req, reply, stillThere ? rel : null, {
        ok: `Rolled back ${rel} to ${String(b.commit).slice(0, 7)}; agents now receive ${head}.`,
      });
    } catch (e) {
      if (e instanceof RepoError)
        return renderTests(req, reply.code(409), rel || null, { flash: e.message });
      throw e;
    }
  });
}
