import { hint } from './agentchannel';
import { createHash, X509Certificate } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from './db';
import type { UiKit } from './uikit';
import { can } from './permissions';
import { html, layout, raw, when, type Raw } from './views';
import { settingsTabs } from './pages.kit';

/**
 * The team's certificate store: CA certificates its agents trust, added once here instead of on every agent's server. Agents
 * fetch the set (GET /api/v1/agent/trust, the set's fingerprint as the ETag) every minute and trust it in HTTP, API, SSL,
 * gRPC and browser checks, and in git and npm. EXTRA_CA_CERTS on the agent stays for what it must trust before it can reach
 * the control plane: the control plane's own certificate.
 */

export interface ParsedCert {
  pem: string;
  fingerprint: string;
  subject: string;
  issuer: string;
  notBefore: Date;
  notAfter: Date;
  isCa: boolean;
  /** the common name, or the whole subject when there is none */
  cn: string;
}

const MAX_CERTS = 200;
const MAX_PEM = 512 * 1024;

const oneLine = (dn: string) =>
  dn
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .join(', ');

/** Every certificate in pasted text: PEM blocks, or one certificate in base64 DER. A private key in the text is refused outright, so it is never stored. */
export function parseCerts(text: string): { certs: ParsedCert[] } | { error: string } {
  const t = text.replace(/\r/g, '').trim();
  if (!t) return { error: 'Paste a certificate, or choose a file.' };
  if (t.length > MAX_PEM) return { error: 'That is more than 512 KB of text.' };
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t))
    return {
      error:
        'That text holds a private key. Only certificates belong here: remove the key (and keep it safe) and paste the certificate alone.',
    };
  const blocks = t.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const sources = blocks.length
    ? blocks
    : /^[A-Za-z0-9+/=\s]+$/.test(t)
      ? [
          `-----BEGIN CERTIFICATE-----\n${(t.replace(/\s+/g, '').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----`,
        ]
      : [];
  if (!sources.length)
    return {
      error:
        'No certificate found. Paste PEM text (it starts with -----BEGIN CERTIFICATE-----); a binary .cer or .der file can be converted with: openssl x509 -inform der -in file.cer -out file.pem',
    };
  if (sources.length > MAX_CERTS) return { error: `At most ${MAX_CERTS} certificates at a time.` };
  const certs: ParsedCert[] = [];
  for (const [i, src] of sources.entries()) {
    let x: X509Certificate;
    try {
      x = new X509Certificate(src);
    } catch {
      return {
        error: `Certificate ${sources.length > 1 ? `${i + 1} ` : ''}could not be read: the text is damaged or is not a certificate.`,
      };
    }
    const subject = oneLine(x.subject);
    certs.push({
      pem: `${x.toString().trim()}\n`,
      fingerprint: x.fingerprint256,
      subject,
      issuer: oneLine(x.issuer),
      notBefore: new Date(x.validFrom),
      notAfter: new Date(x.validTo),
      isCa: x.ca,
      cn: /(?:^|, )CN=([^,]+)/.exec(subject)?.[1] ?? subject,
    });
  }
  return { certs };
}

/** The set an agent trusts, as one PEM text, and its ETag: unchanged while no certificate is added or removed. */
export async function trustBundle(db: Db, orgId: string): Promise<{ pem: string; etag: string }> {
  const r = await db.query<{ pem: string; fingerprint: string }>(
    'SELECT pem, fingerprint FROM trusted_cas WHERE org_id = $1 ORDER BY fingerprint',
    [orgId],
  );
  const etag = `"${createHash('sha256')
    .update(r.rows.map((x) => x.fingerprint).join(';'))
    .digest('hex')
    .slice(0, 32)}"`;
  return { pem: r.rows.map((x) => x.pem).join(''), etag };
}

/** The agent's end: GET /api/v1/agent/trust. */
export async function serveTrust(
  db: Db,
  orgId: string,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply> {
  const b = await trustBundle(db, orgId);
  if (req.headers['if-none-match'] === b.etag) return reply.code(304).send();
  return reply.header('etag', b.etag).type('application/x-pem-file').send(b.pem);
}

interface CaRow {
  id: string;
  name: string;
  fingerprint: string;
  subject: string;
  issuer: string;
  not_before: Date;
  not_after: Date;
  is_ca: boolean;
  created_by: string | null;
  created_at: Date;
}

const daysLeft = (d: Date) => Math.floor((new Date(d).getTime() - Date.now()) / 86400_000);

function certsPage(
  u: Parameters<typeof layout>[1],
  rows: CaRow[],
  agents: { total: number; synced: number },
  flash: { ok?: string; err?: string; name?: string; pem?: string } = {},
): string {
  const edit = can(u, '*');
  const state = (r: CaRow): Raw => {
    const d = daysLeft(r.not_after);
    if (d < 0) return html`<span class="chip bad">expired ${when(r.not_after)}</span>`;
    if (new Date(r.not_before).getTime() > Date.now())
      return html`<span class="chip warn">not valid until ${when(r.not_before)}</span>`;
    if (d < 30)
      return html`<span class="chip warn">expires in ${d} day${d === 1 ? '' : 's'}</span>`;
    return html`<span class="mut small" style="white-space:nowrap">valid until ${new Date(r.not_after).toISOString().slice(0, 10)}</span>`;
  };
  return layout(
    'Settings',
    u,
    '/settings',
    html`<h1>Settings</h1>${settingsTabs(u, 'certs')}
    <p class="sub" style="margin:0 0 14px">Certificate authorities this team's agents trust, beside the ones their systems already do: your company's own CA, or the one a proxy that inspects TLS signs with. Add one here and every agent of the team trusts it within a minute, in HTTP, API, SSL and gRPC checks, browser tests, and when they fetch tests with git or npm. Nothing to install on each agent's server.</p>
    ${flash.err ? html`<div class="err" role="alert">${flash.err}</div>` : ''}
    ${flash.ok ? html`<div class="ok" role="status">${flash.ok}</div>` : ''}
    <div class="card">
      ${
        rows.length
          ? html`<table class="tight certs"><thead><tr><th>Name</th><th>Subject</th><th>Issued by</th><th>Valid</th><th title="SHA-256">Fingerprint</th><th></th></tr></thead><tbody>${rows.map(
              (r) =>
                html`<tr><td><b>${r.name}</b>${r.is_ca ? '' : html`<br><span class="chip" title="Not a CA: it vouches for this one server only">server certificate</span>`}<br><span class="mut small">added by ${r.created_by ?? 'someone'}, ${when(r.created_at)}</span></td>
                <td class="small">${r.subject}</td><td class="small">${r.subject === r.issuer ? html`<span class="mut">itself (a root)</span>` : r.issuer}</td><td>${state(r)}</td>
                <td class="mono small" title="${r.fingerprint}" style="white-space:nowrap">${r.fingerprint.slice(0, 23)}…</td>
                <td>${edit ? html`<form class="inline" method="post" action="/settings/certificates/${r.id}/delete" data-confirm-title="Stop trusting ${r.name}?" data-confirm="Every agent of the team stops trusting it within a minute. Sites whose certificates it vouches for fail their checks with a certificate error." data-confirm-ok="Remove"><button class="sm dng">Remove</button></form>` : ''}</td></tr>`,
            )}</tbody></table>`
          : html`<p class="mut" style="margin:0">No certificates yet. The agents trust what their systems trust, and what each has in EXTRA_CA_CERTS.</p>`
      }
      <p class="mut small" style="margin:10px 0 0">${
        agents.total
          ? `${agents.synced} of ${agents.total} agent${agents.total === 1 ? '' : 's'} of the team reported in during the last 5 minutes; each fetches the certificates every minute. An agent older than this control plane keeps to EXTRA_CA_CERTS until it is updated.`
          : 'The team has no agents yet.'
      }</p>
    </div>
    ${
      edit
        ? html`<h2>Add a certificate</h2>
    <form method="post" action="/settings/certificates" class="card" style="max-width:760px">
      <label class="wf-f"><span>Name <span class="mut">(optional: the certificate's own name is used otherwise)</span></span><input type="text" name="name" maxlength="120" value="${flash.name ?? ''}" placeholder="Corporate root CA"></label>
      <label class="wf-f"><span>Certificate, PEM</span><textarea name="pem" rows="9" class="mono" spellcheck="false" placeholder="-----BEGIN CERTIFICATE-----&#10;…&#10;-----END CERTIFICATE-----" data-certtext>${flash.pem ?? ''}</textarea>
      <small class="mut">One certificate or several (a chain, or a bundle); each becomes its own entry. Only certificates: text with a private key in it is refused.</small></label>
      <label class="wf-f"><span>Or a file</span><input type="file" accept=".pem,.crt,.cer,.txt" data-certfile><small class="mut">.pem, .crt or .cer in PEM form; it is read here and put in the box above.</small></label>
      <div class="inl" style="margin-top:14px"><button class="pri">Add</button></div>
    </form>
    ${raw(`<script>(function(){var f=document.querySelector('[data-certfile]'),t=document.querySelector('[data-certtext]');if(f&&t)f.addEventListener('change',function(){var x=f.files&&f.files[0];if(!x)return;x.text().then(function(s){t.value=s;});});})();</script>`)}`
        : ''
    }
    <p class="mut small">Agents take the set from <code>/api/v1/agent/trust</code>. Keep <code>EXTRA_CA_CERTS</code> on an agent only for the CA of the control plane itself, which the agent must trust before it can fetch anything; set <code>TRUST_SYNC=off</code> on an agent that must not take these.</p>`,
  );
}

export function registerCertificates(k: UiKit): void {
  const { ui, db, page, U } = k;
  const load = async (orgId: string) => {
    const [rows, agents] = await Promise.all([
      db.query<CaRow>(
        `SELECT id, name, fingerprint, subject, issuer, not_before, not_after, is_ca, created_by, created_at
           FROM trusted_cas WHERE org_id = $1 ORDER BY name, created_at`,
        [orgId],
      ),
      db.query<{ total: string; synced: string }>(
        `SELECT count(*) AS total, count(*) FILTER (WHERE last_seen > now() - interval '5 minutes') AS synced
           FROM agents WHERE org_id = $1 AND enabled`,
        [orgId],
      ),
    ]);
    return {
      rows: rows.rows,
      agents: {
        total: Number(agents.rows[0]?.total ?? 0),
        synced: Number(agents.rows[0]?.synced ?? 0),
      },
    };
  };
  const show = async (req: FastifyRequest, flash: Parameters<typeof certsPage>[3] = {}) => {
    const d = await load(U(req).orgId);
    return certsPage(U(req), d.rows, d.agents, flash);
  };

  ui.get('/settings/certificates', async (req, reply) => page(reply, await show(req)));

  ui.post('/settings/certificates', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = String(b.name ?? '')
      .trim()
      .slice(0, 120);
    const text = String(b.pem ?? '');
    const p = parseCerts(text);
    if ('error' in p)
      // text with a private key in it is not sent back, not even into the box it came from
      return page(
        reply.code(400),
        await show(req, {
          err: p.error,
          name,
          pem: /PRIVATE KEY/.test(text) ? '' : text.slice(0, 20000),
        }),
      );
    const u = U(req);
    let added = 0;
    for (const [i, c] of p.certs.entries()) {
      const label = (name ? (p.certs.length > 1 ? `${name} (${i + 1})` : name) : c.cn).slice(
        0,
        120,
      );
      const r = await db.query(
        `INSERT INTO trusted_cas (org_id, name, pem, fingerprint, subject, issuer, not_before, not_after, is_ca, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (org_id, fingerprint) DO NOTHING`,
        [
          u.orgId,
          label,
          c.pem,
          c.fingerprint,
          c.subject,
          c.issuer,
          c.notBefore,
          c.notAfter,
          c.isCa,
          u.name,
        ],
      );
      added += r.rowCount ?? 0;
    }
    if (added) await hint(db, { org: u.orgId }, { t: 'trust' }); // agents with the channel open fetch the set now
    const same = p.certs.length - added;
    const expired = p.certs.filter((c) => c.notAfter.getTime() < Date.now()).length;
    const ok = [
      added
        ? `Added ${added} certificate${added === 1 ? '' : 's'}. The team's agents trust ${added === 1 ? 'it' : 'them'} within a minute.`
        : '',
      same ? `${same} ${same === 1 ? 'was' : 'were'} already here.` : '',
      expired
        ? `${expired} ${expired === 1 ? 'has' : 'have'} expired, and will not make a site trusted.`
        : '',
    ]
      .filter(Boolean)
      .join(' ');
    return page(reply, await show(req, { ok }));
  });

  ui.post('/settings/certificates/:id/delete', async (req, reply) => {
    const id = String((req.params as { id: string }).id);
    const r = /^[0-9a-f-]{36}$/i.test(id)
      ? await db.query('DELETE FROM trusted_cas WHERE id = $1 AND org_id = $2 RETURNING name', [
          id,
          U(req).orgId,
        ])
      : { rows: [] as { name: string }[] };
    if (!r.rows[0])
      return page(reply.code(404), await show(req, { err: 'That certificate is not here.' }));
    await hint(db, { org: U(req).orgId }, { t: 'trust' });
    return page(
      reply,
      await show(req, {
        ok: `Removed ${r.rows[0].name}. The team's agents stop trusting it within a minute.`,
      }),
    );
  });
}
