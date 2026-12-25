import { checkDestination, outboundFetch } from './destinations';
import { createHash, randomBytes } from 'node:crypto';
import formbody from '@fastify/formbody';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Db } from './db';
import type { Deps } from './ingest';
import type { FetchLike } from './destinations';
import { EMAIL_RE, deliver } from './notify';
import { esc, headCommon, logoMark, THEME_SCRIPT, type Input } from './views';
import { param } from './input';

/**
 * Status page subscriptions. People subscribe by email on the public page (double opt-in, one-click
 * unsubscribe, rate limited);
 * team admins can also add webhook subscribers. Subscribers are told when an incident is posted,
 * updated or resolved.
 * Webhooks are admin-only because a URL anyone could add would let the public make this server call
 * arbitrary addresses.
 */
const MAX_SUBSCRIBERS = 5000;
const MAX_PENDING = 1000;
const hits = new Map<string, number[]>();
const limited = (ip: string): boolean => {
  const now = Date.now(),
    list = (hits.get(ip) ?? []).filter((t) => now - t < 3600_000);
  hits.set(ip, list);
  if (list.length >= 5) return true;
  list.push(now);
  if (hits.size > 5000)
    for (const [k, v] of hits) if (!v.some((t) => now - t < 3600_000)) hits.delete(k);
  return false;
};
export const _resetSubscribeLimits = () => hits.clear();

const tok = () => randomBytes(24).toString('base64url');
const csp = `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'sha256-${createHash('sha256').update(THEME_SCRIPT).digest('base64')}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

const shell = (
  title: string,
  body: string,
) => `<!doctype html><html lang="en"><head>${headCommon(title)}<meta name="robots" content="noindex"><style>
body{min-height:100vh}main.sb{max-width:520px;margin:0 auto;padding:56px 20px}.sb h1{font-size:22px;letter-spacing:-.02em;margin:10px 0 6px}.sb p{color:var(--mut)}.sb .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:18px;margin-top:18px}</style></head><body><main class="sb">
<span class="tile" style="display:inline-grid;width:28px;height:28px;border-radius:8px">${logoMark(15)}</span>${body}</main></body></html>`;

interface PageRow {
  id: string;
  title: string;
  slug: string;
}
const pageOf = async (db: Db, slug: string): Promise<PageRow | null> =>
  /^[a-z0-9-]{2,49}$/.test(slug)
    ? ((
        await db.query('SELECT id, title, slug FROM status_pages WHERE slug = $1 AND published', [
          slug,
        ])
      ).rows[0] ?? null)
    : null;

export interface IncidentEvent {
  type: 'incident_created' | 'incident_updated' | 'incident_resolved';
  title: string;
  status: string;
  impact: string;
  body: string;
}

/** Tells every confirmed subscriber. Never throws: a broken mailbox or webhook is recorded on the subscriber and the rest still get it. */
export async function notifySubscribers(
  db: Db,
  deps: Pick<Deps, 'cfg' | 'fetch' | 'mail'>,
  pageId: string,
  ev: IncidentEvent,
): Promise<{ sent: number; failed: number }> {
  const page = (await db.query('SELECT slug, title FROM status_pages WHERE id = $1', [pageId]))
    .rows[0];
  if (!page) return { sent: 0, failed: 0 };
  const subs = (
    await db.query(
      `SELECT id, kind, target, unsub_token FROM status_subscribers WHERE page_id = $1 AND confirmed ORDER BY created_at LIMIT $2`,
      [pageId, MAX_SUBSCRIBERS],
    )
  ).rows;
  const base = deps.cfg.publicUrl
    ? `${deps.cfg.publicUrl}/status/${page.slug}`
    : `/status/${page.slug}`;
  const subject = `[${page.title}] ${ev.type === 'incident_resolved' ? 'Resolved: ' : ''}${ev.title}`;
  let sent = 0,
    failed = 0;
  const one = async (s: { id: string; kind: string; target: string; unsub_token: string }) => {
    try {
      if (s.kind === 'email') {
        if (!deps.mail) throw new Error('email is not set up on this server');
        await deps.mail({
          to: s.target,
          subject,
          text: `${ev.title}\nStatus: ${ev.status}${ev.impact && ev.impact !== 'none' ? ` · impact: ${ev.impact}` : ''}\n\n${ev.body}\n\nLatest: ${base}\n\nYou get this because you subscribed to ${page.title}. Unsubscribe: ${base}/unsubscribe/${s.unsub_token}\n`,
        });
      } else {
        // The address was typed by whoever edits the status page, so it gets the same check as an alert channel's.
        const dest = await checkDestination(s.target, deps.cfg.webhookBlockPrivate);
        if (!dest.ok) throw new Error(dest.reason ?? 'that destination is not allowed');
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 5000);
        try {
          const res = await ((deps.fetch ?? outboundFetch) as FetchLike)(s.target, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-vantageprobe-event': ev.type },
            body: JSON.stringify({
              event: ev.type,
              page: { title: page.title, url: base },
              incident: { title: ev.title, status: ev.status, impact: ev.impact, update: ev.body },
              ts: new Date().toISOString(),
            }),
            signal: ctl.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
        } finally {
          clearTimeout(timer);
        }
      }
      sent++;
      await db.query('UPDATE status_subscribers SET last_error = NULL WHERE id = $1', [s.id]);
    } catch (e) {
      failed++;
      await db.query('UPDATE status_subscribers SET last_error = $2 WHERE id = $1', [
        s.id,
        String((e as Error).message).slice(0, 200),
      ]);
    }
  };
  for (let i = 0; i < subs.length; i += 5) await Promise.all(subs.slice(i, i + 5).map(one));
  // The team's own alert channels the page was told to use (a Slack room, an SMS list, a webhook):
  // the same message, through the channel's own template.
  const chans = (
    await db.query(
      `SELECT c.kind, c.url, c.sign_secret, c.settings, c.org_id FROM status_page_channels pc JOIN alert_channels c ON c.id = pc.channel_id WHERE pc.page_id = $1 AND c.enabled`,
      [pageId],
    )
  ).rows;
  const resolved = ev.type === 'incident_resolved';
  const text =
    `[${page.title}] ${resolved ? 'Resolved: ' : ev.type === 'incident_created' ? 'Incident: ' : 'Update: '}${ev.title}${ev.status ? ` (${ev.status}${ev.impact && ev.impact !== 'none' ? `, impact: ${ev.impact}` : ''})` : ''}${ev.body ? `: ${ev.body.slice(0, 300)}` : ''} ${base}`.trim();
  for (const ch of chans) {
    const r = await deliver(
      db,
      deps.cfg,
      (deps.fetch ?? outboundFetch) as FetchLike,
      deps.mail,
      ch,
      {
        state: resolved ? 'ok' : 'firing',
        rule: page.title,
        check: '',
        agent: '',
        message: text,
        run: base,
        severity: ev.impact === 'major' ? 'critical' : ev.impact === 'minor' ? 'warning' : 'info',
        dedup: `status:${pageId}:${ev.title}`,
      },
    );
    if (r.delivered) sent++;
    else failed++;
  }
  return { sent, failed };
}

/** The public routes live in their own plugin so the form parser applies to them alone. */
export function registerPublicSubscribe(root: FastifyInstance, deps: Deps): void {
  root.register(async (app) => {
    await app.register(formbody);
    routes(app, deps);
  });
}

function routes(app: FastifyInstance, deps: Deps): void {
  const { db, cfg } = deps;
  const send = (reply: FastifyReply, code: number, html: string) =>
    reply
      .code(code)
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', csp)
      .send(html);
  // The link in a confirmation email is built from PUBLIC_URL and nothing else. The Host header is typed by whoever makes the request, so a
  // link made from it would let anyone have this server send an email, in its name, that points at a site of their choosing.
  const mailBase = (slug: string) => `${cfg.publicUrl}/status/${slug}`;
  const canMail = !!deps.mail && !!cfg.publicUrl;
  const form = (p: PageRow, note = '', ok = false) =>
    shell(
      `Subscribe to ${p.title}`,
      `<h1>Subscribe to ${esc(p.title)}</h1><p>Get an email when an incident is posted, updated or resolved. No other mail.</p>
    <div class="card">${note ? `<div class="${ok ? 'note' : 'err'}" role="${ok ? 'status' : 'alert'}" style="margin-bottom:12px">${esc(note)}</div>` : ''}
    ${
      canMail
        ? `<form method="post" action="/status/${esc(p.slug)}/subscribe"><label for="e">Email address</label><input id="e" type="email" name="email" required autocomplete="email" maxlength="200" placeholder="you@example.com"><p><button class="pri">Subscribe</button></p></form>`
        : `<p>Email notifications are not set up on this server.</p>`
    }<p><a href="/status/${esc(p.slug)}">Back to the status page</a></p></div>`,
    );

  app.get('/status/:slug/subscribe', async (req, reply) => {
    const p = await pageOf(db, param(req, 'slug'));
    return p ? send(reply, 200, form(p)) : reply.code(404).type('text/plain').send('Not found');
  });
  app.post('/status/:slug/subscribe', async (req, reply) => {
    const p = await pageOf(db, param(req, 'slug'));
    if (!p) return reply.code(404).type('text/plain').send('Not found');
    if (!canMail) return send(reply, 200, form(p));
    const email = String(((req.body ?? {}) as Input).email ?? '')
      .trim()
      .slice(0, 200);
    if (!EMAIL_RE.test(email)) return send(reply, 400, form(p, 'Enter a valid email address.'));
    if (limited(req.ip))
      return send(reply, 429, form(p, 'Too many requests from your address. Try again later.'));
    // Only people who confirmed count towards the cap, so a flood of unconfirmed addresses cannot lock real ones out; the unconfirmed
    // rows have a cap of their own (and are deleted after a week), which also bounds how many confirmation emails a page can be made to send.
    const counts = (
      await db.query(
        `SELECT count(*) FILTER (WHERE confirmed)::int AS total, count(*) FILTER (WHERE NOT confirmed)::int AS pending FROM status_subscribers WHERE page_id = $1`,
        [p.id],
      )
    ).rows[0];
    const total = counts.total;
    const generic = form(
      p,
      'If that address can subscribe, a confirmation link is on its way. Open it to start getting updates.',
      true,
    );
    if (total >= MAX_SUBSCRIBERS || counts.pending >= MAX_PENDING) return send(reply, 200, generic);
    const confirm = tok(),
      unsub = tok();
    const ins = await db.query(
      `INSERT INTO status_subscribers (page_id, kind, target, confirm_token, unsub_token) VALUES ($1,'email',$2,$3,$4) ON CONFLICT (page_id, kind, lower(target)) DO NOTHING RETURNING id`,
      [p.id, email, confirm, unsub],
    );
    if (ins.rowCount) {
      const b = mailBase(p.slug);
      try {
        await deps.mail!({
          to: email,
          subject: `Confirm your subscription to ${p.title}`,
          text: `Someone (hopefully you) asked for email updates about ${p.title}.\n\nConfirm: ${b}/confirm/${confirm}\n\nIf it was not you, ignore this message and nothing will be sent.\n`,
        });
      } catch {
        /* the answer is the same: the address is not revealed */
      }
    }
    return send(reply, 200, generic); // the same answer whether or not the address was already subscribed
  });
  app.get('/status/:slug/confirm/:token', async (req, reply) => {
    const { slug, token } = req.params as { slug: string; token: string };
    const p = await pageOf(db, slug);
    if (!p) return reply.code(404).type('text/plain').send('Not found');
    const r = await db.query(
      `UPDATE status_subscribers SET confirmed = true, confirmed_at = now() WHERE page_id = $1 AND confirm_token = $2 RETURNING id`,
      [p.id, token.slice(0, 80)],
    );
    return send(
      reply,
      r.rowCount ? 200 : 404,
      shell(
        'Subscription',
        r.rowCount
          ? `<h1>You are subscribed</h1><p>You will get an email when an incident on ${esc(p.title)} is posted, updated or resolved.</p><p><a href="/status/${esc(p.slug)}">Back to the status page</a></p>`
          : `<h1>That link is not valid</h1><p>It may have been used already, or the subscription was removed.</p>`,
      ),
    );
  });
  // GET only asks; POST removes. Mail scanners that open links must not unsubscribe people.
  app.get('/status/:slug/unsubscribe/:token', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const p = await pageOf(db, slug);
    if (!p) return reply.code(404).type('text/plain').send('Not found');
    return send(
      reply,
      200,
      shell(
        'Unsubscribe',
        `<h1>Unsubscribe from ${esc(p.title)}?</h1><div class="card"><form method="post"><button class="pri">Unsubscribe</button> <a class="btn" href="/status/${esc(p.slug)}">Cancel</a></form></div>`,
      ),
    );
  });
  app.post('/status/:slug/unsubscribe/:token', async (req, reply) => {
    const { slug, token } = req.params as { slug: string; token: string };
    const p = await pageOf(db, slug);
    if (!p) return reply.code(404).type('text/plain').send('Not found');
    await db.query('DELETE FROM status_subscribers WHERE page_id = $1 AND unsub_token = $2', [
      p.id,
      token.slice(0, 80),
    ]);
    return send(
      reply,
      200,
      shell(
        'Unsubscribed',
        `<h1>You are unsubscribed</h1><p>You will not get further updates about ${esc(p.title)}.</p>`,
      ),
    );
  });
}

export { tok as newSubscriberToken };
