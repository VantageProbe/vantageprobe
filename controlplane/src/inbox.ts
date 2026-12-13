import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { asSystem, type Db } from './db';
import type { Deps } from './ingest';
import { RateLimiter, limited } from './ratelimit';

/**
 * Message inboxes: where a code sent by text message or email during a browser test (two-step sign-in) arrives, so a step can type it.
 * A team makes an inbox and gets a secret address; it points its SMS number (Twilio) or a forwarding email address (Mailgun, Postmark,
 * SendGrid, or anything that can post JSON or text) at that address. A step reads the newest message that arrived after its test began.
 * A message is kept for an hour at most and an inbox holds its last 50: they exist to be read once.
 *
 * The test reads through a key the control plane signs into each browser job: it names the team and expires shortly after the job's own
 * time limit, so a test can read its own team's inboxes for the length of its run and nothing else.
 */

export const INBOX_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const TOKEN_PREFIX = 'ib_';
const KEEP_MS = 60 * 60 * 1000;
const KEEP_COUNT = 50;
const MAX_BODY = 4000;

export class InboxError extends Error {}

export interface Inbox {
  name: string;
  token: string;
  created_at: Date;
  last_message: Date | null;
  messages: number;
}

export async function listInboxes(db: Db, orgId: string): Promise<Inbox[]> {
  return (
    await db.query(
      `SELECT i.name, i.token, i.created_at,
              (SELECT max(m.received_at) FROM inbox_messages m WHERE m.org_id = i.org_id AND m.inbox = i.name) AS last_message,
              (SELECT count(*)::int FROM inbox_messages m WHERE m.org_id = i.org_id AND m.inbox = i.name AND m.received_at > now() - interval '1 hour') AS messages
         FROM message_inboxes i WHERE i.org_id = $1 ORDER BY i.name`,
      [orgId],
    )
  ).rows;
}

export async function createInbox(
  db: Db,
  orgId: string,
  name: string,
  by: string,
): Promise<string> {
  const n = name.trim().toLowerCase();
  if (!INBOX_NAME.test(n))
    throw new InboxError(
      'An inbox name is lowercase letters, digits and dashes, up to 40, such as sms-login.',
    );
  const token = TOKEN_PREFIX + randomBytes(24).toString('base64url');
  const r = await db.query(
    `INSERT INTO message_inboxes (org_id, name, token, created_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [orgId, n, token, by],
  );
  if (!r.rowCount) throw new InboxError(`There is already an inbox called ${n}.`);
  return n;
}

export async function deleteInbox(db: Db, orgId: string, name: string): Promise<void> {
  await db.query('DELETE FROM inbox_messages WHERE org_id = $1 AND inbox = $2', [orgId, name]);
  await db.query('DELETE FROM message_inboxes WHERE org_id = $1 AND name = $2', [orgId, name]);
}

/** A message as the provider posted it, read the same way whoever sent it. */
export interface Inbound {
  sender: string;
  subject: string;
  body: string;
}

const first = (o: Record<string, unknown>, ...keys: string[]): string => {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      // Postmark's From is a string, its FromFull an object; SendGrid's envelope is JSON text
      const e = (v as Record<string, unknown>).Email ?? (v as Record<string, unknown>).email;
      if (typeof e === 'string') return e;
    }
  }
  return '';
};

/** multipart/form-data, as SendGrid's inbound parse sends it: the text fields only (attachments are not wanted). */
function multipartFields(body: string, contentType: string): Record<string, string> {
  const m = /boundary="?([^";]+)"?/i.exec(contentType);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const part of body.split(`--${m[1]}`)) {
    const head = part.indexOf('\r\n\r\n');
    if (head < 0) continue;
    const headers = part.slice(0, head);
    const name = /name="([^"]+)"/i.exec(headers)?.[1];
    if (!name || /filename=/i.test(headers)) continue;
    out[name] = part.slice(head + 4).replace(/\r\n$/, '');
  }
  return out;
}

/** What an SMS or email provider posted: Twilio (From, Body), Mailgun (sender, subject, body-plain), Postmark (From, Subject, TextBody),
 * SendGrid (from, subject, text, multipart), a JSON object with from / subject / text, or plain text. */
export function parseInbound(contentType: string, raw: string): Inbound {
  const ct = contentType.toLowerCase();
  let o: Record<string, unknown> = {};
  if (ct.includes('application/json')) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === 'object') o = j as Record<string, unknown>;
    } catch {
      throw new InboxError('The body is not valid JSON.');
    }
  } else if (ct.includes('application/x-www-form-urlencoded')) {
    o = Object.fromEntries(new URLSearchParams(raw));
  } else if (ct.includes('multipart/form-data')) {
    o = multipartFields(raw, contentType);
  } else {
    return { sender: '', subject: '', body: raw.slice(0, MAX_BODY) };
  }
  const html = first(o, 'body-html', 'stripped-html', 'HtmlBody', 'html');
  const text =
    first(o, 'Body', 'body-plain', 'stripped-text', 'TextBody', 'text', 'body', 'message') ||
    html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ');
  return {
    sender: first(o, 'From', 'from', 'sender', 'FromFull').slice(0, 300),
    subject: first(o, 'Subject', 'subject').slice(0, 300),
    body: text.slice(0, MAX_BODY),
  };
}

/** Keeps a message for its inbox, and forgets what is older than an hour or beyond the last 50. */
export async function receive(db: Db, token: string, msg: Inbound): Promise<boolean> {
  const box = (await db.query('SELECT org_id, name FROM message_inboxes WHERE token = $1', [token]))
    .rows[0] as { org_id: string; name: string } | undefined;
  if (!box) return false;
  await db.query(
    'INSERT INTO inbox_messages (org_id, inbox, sender, subject, body) VALUES ($1, $2, $3, $4, $5)',
    [box.org_id, box.name, msg.sender, msg.subject, msg.body],
  );
  await db.query(
    `DELETE FROM inbox_messages WHERE org_id = $1 AND inbox = $2
       AND (received_at < now() - make_interval(secs => $3) OR id <= (SELECT id FROM inbox_messages WHERE org_id = $1 AND inbox = $2 ORDER BY id DESC OFFSET $4 LIMIT 1))`,
    [box.org_id, box.name, KEEP_MS / 1000, KEEP_COUNT],
  );
  return true;
}

export interface Message {
  id: number;
  from: string;
  subject: string;
  text: string;
  received_at: Date;
}

/** The messages of a team's inbox after a given one (0: the newest few), newest first, and the id of the newest there is. */
export async function readInbox(
  db: Db,
  orgId: string,
  name: string,
  after: number,
): Promise<{ exists: boolean; latest: number; messages: Message[] }> {
  const exists = !!(
    await db.query('SELECT 1 FROM message_inboxes WHERE org_id = $1 AND name = $2', [orgId, name])
  ).rowCount;
  if (!exists) return { exists, latest: 0, messages: [] };
  const rows = (
    await db.query(
      `SELECT id::int, sender AS from, subject, body AS text, received_at FROM inbox_messages
        WHERE org_id = $1 AND inbox = $2 AND id > $3 AND received_at > now() - interval '1 hour' ORDER BY id DESC LIMIT 10`,
      [orgId, name, after],
    )
  ).rows as Message[];
  const latest =
    rows[0]?.id ??
    Number(
      (
        await db.query(
          'SELECT coalesce(max(id), 0)::int AS id FROM inbox_messages WHERE org_id = $1 AND inbox = $2',
          [orgId, name],
        )
      ).rows[0].id,
    );
  return { exists, latest, messages: rows };
}

// ---------- the key a browser job reads with ----------

let signingKey: Buffer | null = null;
/** The installation's key for signing read keys: made once and kept in the database, so every replica signs and checks alike. */
async function keyOf(db: Db): Promise<Buffer> {
  if (signingKey) return signingKey;
  await db.query(
    `INSERT INTO server_settings (key, value, updated_by) VALUES ('inbox_signing_key', $1, 'vantageprobe') ON CONFLICT (key) DO NOTHING`,
    [randomBytes(32).toString('hex')],
  );
  const v = (await db.query(`SELECT value FROM server_settings WHERE key = 'inbox_signing_key'`))
    .rows[0].value as string;
  signingKey = Buffer.from(v, 'hex');
  return signingKey;
}
export const forgetSigningKey = () => {
  signingKey = null;
};

const sign = (key: Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest('base64url');

/** A key that lets a browser job read its team's inboxes until `seconds` from now. */
export async function inboxReadKey(db: Db, orgId: string, seconds: number): Promise<string> {
  const data = `ik1.${orgId}.${Math.floor(Date.now() / 1000) + Math.max(60, Math.round(seconds))}`;
  return `${data}.${sign(await keyOf(db), data)}`;
}

/** The team a read key is for, or null when it is not one this installation signed or it has expired. */
export async function teamOfReadKey(db: Db, key: string): Promise<string | null> {
  const m = /^(ik1\.([0-9a-f-]{36})\.(\d{1,12}))\.([A-Za-z0-9_-]{43})$/.exec(key);
  if (!m) return null;
  const want = Buffer.from(sign(await keyOf(db), m[1]));
  const got = Buffer.from(m[4]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return Number(m[3]) * 1000 > Date.now() ? m[2] : null;
}

/** The public routes: POST /inbound/<token> (the provider), GET /inbox/<name>/messages (the test, with its job's read key). */
export function registerInboxes(app: FastifyInstance, deps: Deps): void {
  const limit = new RateLimiter(Math.max(deps.cfg.publicRatePerMin, 600));
  app.register(async (r) => {
    // a provider posts whatever it posts: JSON, a form, multipart or text, read here as text and parsed by parseInbound
    r.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 512 * 1024 }, (_q, body, done) =>
      done(null, body),
    );
    r.post('/inbound/:token', async (req: FastifyRequest, reply: FastifyReply) => {
      if (limited(limit, `inbox:${req.ip}`, reply)) return reply;
      const token = String((req.params as { token: string }).token);
      let msg: Inbound;
      try {
        msg = parseInbound(
          String(req.headers['content-type'] ?? ''),
          typeof req.body === 'string' ? req.body : '',
        );
      } catch (e) {
        return reply.code(400).send({ error: (e as Error).message });
      }
      if (!token.startsWith(TOKEN_PREFIX) || !(await asSystem(() => receive(deps.db, token, msg))))
        return reply.code(404).send({ error: 'no such inbox' });
      // Twilio reads the answer as instructions for a reply text: an empty Response sends none
      return reply
        .header('content-type', 'text/xml')
        .header('cache-control', 'no-store')
        .send('<Response></Response>');
    });
  });
  app.get('/inbox/:name/messages', async (req: FastifyRequest, reply: FastifyReply) => {
    if (limited(limit, `inboxread:${req.ip}`, reply)) return reply;
    const auth = String(req.headers.authorization ?? '');
    const orgId = await asSystem(() => teamOfReadKey(deps.db, auth.replace(/^Bearer\s+/i, '')));
    if (!orgId)
      return reply.code(401).send({
        error:
          'This key cannot read inboxes (it is not one this server signed, or its run has ended).',
      });
    const name = String((req.params as { name: string }).name);
    const after = Math.max(0, Math.floor(Number((req.query as { after?: string }).after) || 0));
    const r = await asSystem(() => readInbox(deps.db, orgId, name, after));
    if (!r.exists)
      return reply.code(404).send({
        error: `There is no inbox called ${name}. Add it under Library → Connections.`,
      });
    return reply
      .header('cache-control', 'no-store')
      .send({ latest: r.latest, messages: r.messages });
  });
}
