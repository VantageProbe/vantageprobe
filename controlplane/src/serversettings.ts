import type { FastifyReply } from 'fastify';
import type { UiKit } from './uikit';
import { asSystem, type Db } from './db';
import { html, layout } from './views';
import { settingsTabs } from './pages.kit';
import { selfTarget, isLoopback } from './selfmonitor';

/**
 * Settings of the whole installation that an administrator can change in the interface. The environment always wins: a value that is set there is shown as
 * fixed, and what is stored here is used only where the environment says nothing. Today that is the public address.
 */
let urlFromEnv = false;

/** Called once at start, before anything reads the address. */
export async function loadServerSettings(db: Db, cfg: { publicUrl: string }): Promise<void> {
  urlFromEnv = !!cfg.publicUrl;
  if (urlFromEnv) return;
  const r = await asSystem(() =>
    db.query(`SELECT value FROM server_settings WHERE key = 'public_url'`),
  );
  const v = r.rows[0]?.value as string | undefined;
  if (v && selfTarget(v)) cfg.publicUrl = selfTarget(v)!.origin;
}

/** An address as stored: scheme and host (and port) only. Empty clears it. */
export function cleanPublicUrl(raw: string): { value: string } | { error: string } {
  const s = raw.trim();
  if (!s) return { value: '' };
  const t = selfTarget(s);
  if (!t)
    return {
      error:
        'Use an address like https://vantageprobe.example.com, with no user name or password in it.',
    };
  return { value: t.origin };
}

export function registerServerSettings(k: UiKit): void {
  const { ui, db, deps, page, U } = k;
  const cfg = deps.cfg;
  const show = (
    u: Parameters<typeof layout>[1],
    flash: { ok?: string; err?: string } = {},
  ): string =>
    layout(
      'Settings',
      u,
      '/settings',
      html`
      <h1>Settings</h1>${settingsTabs(u, 'server')}
      <p class="sub" style="margin:0 0 14px">How this installation is reached. These are the settings you can change here instead of in the environment.</p>
      ${flash.err ? html`<div class="err" role="alert">${flash.err}</div>` : ''}
      ${flash.ok ? html`<div class="ok" role="status">${flash.ok}</div>` : ''}
      <form method="post" action="/settings/server" class="card" style="max-width:640px">
        <label class="wf-f"><span>Public address</span><input type="text" name="public_url" value="${cfg.publicUrl}" placeholder="https://vantageprobe.example.com" maxlength="300" ${urlFromEnv ? 'disabled' : ''}><small class="mut">${
          urlFromEnv
            ? 'Set by PUBLIC_URL in the environment, which takes precedence. Remove it there to change it here.'
            : 'The address people and devices use to reach this server. It goes into links in emails and alerts and into the commands shown for agents.'
        }</small></label>
        ${urlFromEnv ? '' : html`<div class="inl" style="margin-top:14px"><button class="pri">Save</button></div>`}
      </form>`,
    );

  ui.get('/settings/server', async (req, reply) => page(reply, show(U(req))));
  ui.post('/settings/server', async (req, reply: FastifyReply) => {
    if (urlFromEnv)
      return page(
        reply.code(409),
        show(U(req), { err: 'PUBLIC_URL is set in the environment, which takes precedence.' }),
      );
    const c = cleanPublicUrl(String((req.body as Record<string, unknown>)?.public_url ?? ''));
    if ('error' in c) return page(reply.code(400), show(U(req), { err: c.error }));
    await asSystem(() =>
      c.value
        ? db.query(
            `INSERT INTO server_settings (key, value, updated_by) VALUES ('public_url', $1, $2)
             ON CONFLICT (key) DO UPDATE SET value = $1, updated_by = $2, updated_at = now()`,
            [c.value, U(req).name],
          )
        : db.query(`DELETE FROM server_settings WHERE key = 'public_url'`),
    );
    cfg.publicUrl = c.value;
    const note =
      c.value && isLoopback(c.value)
        ? ' That address only works on the server itself, so other machines cannot use it.'
        : '';
    return page(reply, show(U(req), { ok: `Saved.${note}` }));
  });
}
