/* eslint-disable @typescript-eslint/no-explicit-any */
import type { User } from './auth';
import { can } from './permissions';
import type { listSecrets } from './secrets';
import { describeReference, PROVIDERS } from './externalsecrets';
import { html, layout, raw, when } from './views';
import { libraryHead } from './pages.kit';

/** Secrets: the names and where each is kept, never a value. Part of the Library with tests and variables. */
export function secretsPage(
  u: User,
  d: {
    secrets: Awaited<ReturnType<typeof listSecrets>>;
    secretsReady: boolean;
    ok?: string;
    err?: string;
  },
) {
  const edit = can(u, 'secrets.edit');
  return layout(
    'Library',
    u,
    '/secrets',
    html`${libraryHead(u, '/secrets')}
    ${d.err ? html`<div class="err">${d.err}</div>` : ''}${d.ok ? html`<div class="note">${d.ok}</div>` : ''}
    ${html`<div class="card"><h2>Secrets</h2>
    <p class="mut">Passwords, tokens and keys that checks can use without anyone seeing them. Write <span class="mono">{{secret.NAME}}</span> in a check's target, HTTP headers or API steps.
      A browser test uses one by naming it in a step as <span class="mono">{{secret.NAME}}</span>, or by reading <span class="mono">process.env.VANTAGEPROBE_SECRET_NAME</span> in code; the check passes it on, with nothing to list. Values are encrypted, can be replaced but never read back, and are removed from stored results.
      Browser traces and videos of failed runs can still show what a test typed into a page. A value that is not private belongs in <a href="/variables">Variables</a>.</p>
    ${d.secretsReady ? raw('') : html`<div class="err">Secrets are switched off: set <span class="mono">SECRETS_KEY</span> (64 hex characters, <span class="mono">openssl rand -hex 32</span>) on the control plane and restart.</div>`}
    ${
      d.secrets.length
        ? html`<div class="tablewrap"><table><thead><tr><th>Name</th><th>Used by</th><th>Last changed</th><th><span class="sr">Actions</span></th></tr></thead><tbody>
      ${d.secrets.map(
        (
          s,
        ) => html`<tr><td class="mono">${s.name}${s.provider ? html`<br><span class="mut">${PROVIDERS.find((p) => p.id === s.provider)?.label ?? s.provider}: <span class="mono">${describeReference(s.provider, s.reference ?? {})}</span></span>` : ''}</td><td>${s.used_by} check${s.used_by === 1 ? '' : 's'}</td><td>${when(s.updated_at)} <span class="mut">by ${s.updated_by}</span></td>
        <td class="inl">${!edit ? '' : s.provider ? html`<span class="mut">fetched by the agent</span>` : html`<form method="post" action="/settings/secrets" class="inl"><input type="hidden" name="name" value="${s.name}"><input type="password" name="value" placeholder="New value" autocomplete="off" style="width:170px" required> <button class="sm">Replace</button></form>`}
        ${edit ? html`<form method="post" action="/settings/secrets/${s.name}/delete"><button class="sm dng" aria-label="Delete ${s.name}" data-confirm-title="Delete this secret?" data-confirm-ok="Delete secret" data-confirm="${s.used_by ? `Delete ${s.name}? ${s.used_by} check${s.used_by === 1 ? '' : 's'} that use${s.used_by === 1 ? 's' : ''} it will fail until it is set again. The value cannot be recovered.` : `Delete ${s.name}? No check uses it. The value cannot be recovered.`}">Delete</button></form>` : ''}</td></tr>`,
      )}</tbody></table></div>`
        : html`<div class="empty"><b>No secrets yet</b>Save a password or token once and use it by name, such as <span class="mono">{{secret.API_TOKEN}}</span> in a header or <span class="mono">{{secret.SITE_PASSWORD}}</span> in a sign-in step. A check that names a secret that does not exist says so on its page.</div>`
    }
    ${d.secretsReady && edit ? html`<form method="post" action="/settings/secrets" class="inl addrow"><input type="text" name="name" placeholder="NAME, e.g. API_TOKEN" required pattern="[A-Za-z][A-Za-z0-9_]*" style="width:220px" autocomplete="off" aria-label="Secret name"> <input type="password" name="value" placeholder="Value" required autocomplete="off" style="width:300px" aria-label="Secret value"> <button class="pri">Add secret</button></form>` : raw('')}
    ${
      !edit
        ? ''
        : html`<details class="adv" style="margin-top:14px"><summary><b>Fetch from another system</b> <span class="mut">a vault, a cloud secret store or a file on the agent</span></summary>
      <p class="mut">VantageProbe keeps only where the secret lives. The agent fetches the value each time a run needs it, with credentials it holds itself, and removes it from the result. Which server it asks is set on the agent, never here. <a href="https://github.com/VantageProbe/vantageprobe/blob/main/docs/secrets.md" target="_blank" rel="noopener">How to set up an agent for each system</a>.</p>
      ${PROVIDERS.map(
        (
          p,
        ) => html`<form method="post" action="/settings/secrets/external" class="inl" style="margin:8px 0"><input type="hidden" name="provider" value="${p.id}"><b style="min-width:170px">${p.label}</b>
          <input type="text" name="name" placeholder="NAME" required pattern="[A-Za-z][A-Za-z0-9_]*" style="width:140px" autocomplete="off">
          ${[...p.required, ...p.optional].map((f) => html`<input type="text" name="ref_${f}" placeholder="${f}${p.required.includes(f) ? '' : ' (optional)'}" ${p.required.includes(f) ? raw('required') : raw('')} style="width:150px" autocomplete="off">`)}
          <button class="sm">Save</button> <span class="mut">${p.hint}</span></form>`,
      )}</details>`
    }</div>`}`,
  );
}
