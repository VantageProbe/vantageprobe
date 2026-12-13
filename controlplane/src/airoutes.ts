import type { FastifyReply, FastifyRequest } from 'fastify';
import type { User } from './auth';
import type { UiKit } from './uikit';
import { html, layout, raw, type Input } from './views';
import { settingsTabs } from './pages.kit';
import { ask, checkSettings, getSettings, AiError, type AiSettings } from './ai';
import { answer, pageContext, ASSISTANT_NAME, type Turn } from './assistant';
import type { WfFetch } from './workflows';

const sentToModel = [
  'the details of a failure when a workflow has a step that asks the model (the check, the error, the fields the question uses)',
  `what you type to ${ASSISTANT_NAME}, and what its read-only questions return: check names, run results, errors, alert states`,
];

export function registerAiRoutes(k: UiKit): void {
  const { ui, deps, db, page, U } = k;
  const aiDeps = () => ({ db, cfg: deps.cfg, fetch: deps.fetch as unknown as WfFetch | undefined });

  const settingsPage = async (
    u: User,
    s: AiSettings,
    flash?: { ok?: string; err?: string },
  ): Promise<string> => {
    const secrets = (
      await db.query('SELECT name FROM secrets WHERE org_id = $1 ORDER BY name', [u.orgId])
    ).rows.map((r: { name: string }) => r.name);
    return layout(
      'Settings',
      u,
      '/settings',
      html`
      <h1>Settings</h1>${settingsTabs(u, 'model')}
      <p class="sub" style="margin:0 0 14px">Lets workflows ask a language model and gives everyone ${ASSISTANT_NAME}, an assistant that answers questions about the checks.</p>
      ${flash?.err ? html`<div class="err" role="alert">${flash.err}</div>` : ''}
      ${flash?.ok ? html`<div class="ok" role="status">${flash.ok}</div>` : ''}
      <div class="card"><h2 style="margin-top:0">What leaves this installation</h2>
        <p class="mut">Nothing is sent while the connection is off. When it is on, text is sent to the address below:</p>
        <ul class="mut">${sentToModel.map((t) => html`<li>${t}</li>`)}</ul>
        <p class="mut">Tokens, keys and passwords that look like credentials are hidden before sending. Choose a service you trust with that information, or a model running on your own network.</p></div>
      <form method="post" action="/settings/ai" class="card" style="max-width:640px">
        <label class="wf-check"><input type="checkbox" name="enabled" ${s.enabled ? raw('checked') : ''}> Turn the connection on</label>
        <label class="wf-f"><span>Address</span><input type="text" name="endpoint" value="${s.endpoint}" placeholder="https://models.example.com/v1" maxlength="300"><small class="mut">Any service or local server that offers the chat-completions interface. The address ends before <code>/chat/completions</code>.</small></label>
        <label class="wf-f"><span>Model</span><input type="text" name="model" value="${s.model}" maxlength="120" placeholder="the model’s name"></label>
        <label class="wf-f"><span>Key</span><select name="key_secret"><option value="">No key</option>${secrets.map((n) => html`<option value="${n}" ${n === s.key_secret ? raw('selected') : ''}>${n}</option>`)}</select><small class="mut">The name of a team secret that holds the key. Add one under Settings → Secrets.</small></label>
        <label class="wf-check"><input type="checkbox" name="assistant" ${s.assistant ? raw('checked') : ''}> Show ${ASSISTANT_NAME} to people who can see checks</label>
        <div class="inl" style="margin-top:14px"><button class="pri">Save</button><button class="btn" formaction="/settings/ai/test">Save and test</button></div>
      </form>`,
    );
  };

  const read = (b: Input): AiSettings => ({
    enabled: b.enabled === 'on',
    endpoint: String(b.endpoint ?? '').trim(),
    model: String(b.model ?? '').trim(),
    key_secret: String(b.key_secret ?? '').trim(),
    assistant: b.assistant === 'on',
  });
  const save = async (req: FastifyRequest, s: AiSettings) => {
    await db.query(
      `INSERT INTO ai_settings (org_id, enabled, endpoint, model, key_secret, assistant, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (org_id) DO UPDATE SET enabled = $2, endpoint = $3, model = $4, key_secret = $5, assistant = $6, updated_by = $7, updated_at = now()`,
      [U(req).orgId, s.enabled, s.endpoint, s.model, s.key_secret, s.assistant, U(req).name],
    );
  };

  ui.get('/settings/ai', async (req, reply) =>
    page(reply, await settingsPage(U(req), await getSettings(db, U(req).orgId))),
  );

  const submit = (test: boolean) => async (req: FastifyRequest, reply: FastifyReply) => {
    const s = read(req.body as Input);
    // an address and a model are needed to turn it on; they may be left empty while it is off
    const bad = s.enabled || s.endpoint ? checkSettings(s) : null;
    if (bad) return page(reply.code(400), await settingsPage(U(req), s, { err: bad }));
    await save(req, s);
    if (!test) return page(reply, await settingsPage(U(req), s, { ok: 'Saved.' }));
    // the test runs even while the connection is still switched off; what was saved stays as it was, and is restored before the answer goes out
    let flash: { ok?: string; err?: string };
    let code = 200;
    try {
      await db.query('UPDATE ai_settings SET enabled = true WHERE org_id = $1', [U(req).orgId]);
      const text = await ask(aiDeps(), U(req).orgId, 'Reply with the single word OK.');
      flash = { ok: `The model answered: ${text.slice(0, 120)}` };
    } catch (e) {
      if (!(e instanceof AiError)) throw e;
      flash = { err: e.message };
      code = 502;
    } finally {
      await db.query('UPDATE ai_settings SET enabled = $2 WHERE org_id = $1', [
        U(req).orgId,
        s.enabled,
      ]);
    }
    return page(reply.code(code), await settingsPage(U(req), s, flash));
  };
  ui.post('/settings/ai', submit(false));
  ui.post('/settings/ai/test', submit(true));

  // the assistant: a conversation in, an answer with the pages it is based on out
  ui.post('/ui/assistant', async (req, reply) => {
    const u = U(req);
    if (u.groups)
      return reply
        .code(403)
        .send({ error: `${ASSISTANT_NAME} is not available to people limited to some groups.` });
    const s = await getSettings(db, u.orgId);
    if (!s.enabled || !s.assistant)
      return reply.code(409).send({
        error: `${ASSISTANT_NAME} is not switched on. An admin can do that under Settings → Model connection.`,
      });
    const body = (req.body ?? {}) as { messages?: unknown; page?: unknown };
    const turns: Turn[] = (Array.isArray(body.messages) ? body.messages : [])
      .filter(
        (m): m is Turn =>
          !!m &&
          typeof m === 'object' &&
          ['user', 'assistant'].includes((m as Turn).role) &&
          typeof (m as Turn).content === 'string',
      )
      .slice(-10);
    if (!turns.length || turns[turns.length - 1].role !== 'user')
      return reply.code(400).send({ error: 'Ask a question.' });
    try {
      return await answer(
        aiDeps(),
        u.orgId,
        turns,
        await pageContext(db, u.orgId, (body as { page?: unknown }).page),
      );
    } catch (e) {
      if (e instanceof AiError) return reply.code(502).send({ error: e.message });
      throw e;
    }
  });
}
