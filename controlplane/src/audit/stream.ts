import { createHmac } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import type { Db } from '../db';
import type { AuditLogRow } from '../dbtypes';
import { auditListeners, verifyChain } from './chain';
import { cefLine } from './cef';
import { eventJson } from './routes';

/**
 * Pushes every audit event, as it is written, to a receiver outside VantageProbe (AUDIT_STREAM_URL), and every so often the head
 * of the chain as an anchor. Someone who can write to the database can rewrite the log and recompute every hash after the
 * change; they cannot reach the copy the receiver already has. An anchor kept there proves that nothing up to it was changed
 * or removed: give its id and hash to Verify integrity (or GET /api/v1/org/audit/verify?id=&hash=).
 *
 * Receivers:
 *   https://… (or http://)   POST of JSON {source, events:[…], anchor?}, signed with AUDIT_STREAM_SECRET:
 *                            X-VantageProbe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">
 *   syslog+tls://host:port   RFC 5424 messages over TLS with octet counting (RFC 6587), the event as a CEF line
 *   syslog://host:port       the same over plain TCP, for a relay on the same network
 *
 * The cursor (the last event the receiver has) is a row in the database, so a restart or a new leader carries on where the
 * last one stopped: an event is sent at least once, in order, and is never skipped while the receiver is down.
 */
export interface StreamTarget {
  kind: 'webhook' | 'syslog';
  url: URL;
  tls: boolean;
  /** Where events go, without any credentials in the URL: stored with the cursor and shown on the page. */
  label: string;
}

export function parseTarget(raw: string): StreamTarget | { error: string } | null {
  const s = raw.trim();
  if (!s) return null;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { error: 'AUDIT_STREAM_URL is not a URL' };
  }
  const label = `${url.protocol}//${url.host}${url.protocol.startsWith('http') ? url.pathname : ''}`;
  if (url.protocol === 'https:' || url.protocol === 'http:')
    return { kind: 'webhook', url, tls: url.protocol === 'https:', label };
  if (url.protocol === 'syslog:' || url.protocol === 'syslog+tls:') {
    if (!url.hostname || !url.port)
      return {
        error: 'a syslog AUDIT_STREAM_URL needs a host and a port, e.g. syslog+tls://siem:6514',
      };
    return { kind: 'syslog', url, tls: url.protocol === 'syslog+tls:', label };
  }
  return {
    error: 'AUDIT_STREAM_URL must start with https://, http://, syslog+tls:// or syslog://',
  };
}

export interface Anchor {
  id: number;
  hash: string;
  time: string;
  /** Events verified since the anchor before this one. */
  checked: number;
}

/** What the receiver is told when the chain does not hold together. */
export interface Broken {
  id: number;
  reason: string;
}

export interface Extra {
  anchor?: Anchor;
  broken?: Broken;
}

export type Sender = (events: AuditLogRow[], extra?: Extra) => Promise<void>;

const TIMEOUT = 10_000;

export function sign(secret: string, t: number, body: string): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

function webhookSender(t: StreamTarget, secret: string, fetchFn: typeof fetch): Sender {
  return async (events, extra = {}) => {
    const body = JSON.stringify({
      source: 'vantageprobe',
      events: events.map(eventJson),
      ...(extra.anchor ? { anchor: extra.anchor } : {}),
      ...(extra.broken ? { chain_broken: extra.broken } : {}),
    });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (secret)
      headers['x-vantageprobe-signature'] = sign(secret, Math.floor(Date.now() / 1000), body);
    const res = await fetchFn(t.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT),
    });
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) throw new Error(`the receiver answered ${res.status}`);
  };
}

/** One RFC 5424 message with RFC 6587 octet counting. Facility 13 (log audit); notice for an allowed action, warning otherwise. */
export function syslogFrame(
  msgid: string,
  severity: number,
  text: string,
  at = new Date(),
): string {
  const host =
    os
      .hostname()
      .replace(/[^\x21-\x7e]/g, '')
      .slice(0, 255) || '-';
  const msg = `<${13 * 8 + severity}>1 ${at.toISOString()} ${host} vantageprobe ${process.pid} ${msgid} - ${text}`;
  return `${Buffer.byteLength(msg)} ${msg}`;
}

export function anchorCef(a: Anchor): string {
  return `CEF:0|VantageProbe|VantageProbe|1|audit.anchor|Audit chain head|3|rt=${Date.parse(a.time)} externalId=${a.id} cs5Label=hash cs5=${a.hash} cn1Label=verified cn1=${a.checked}`;
}

export function brokenCef(b: Broken): string {
  const reason = b.reason.replace(/\\/g, '\\\\').replace(/=/g, '\\=');
  return `CEF:0|VantageProbe|VantageProbe|1|audit.chain_broken|Audit chain broken|10|rt=${Date.now()} externalId=${b.id} msg=${reason}`;
}

function syslogSender(t: StreamTarget): Sender {
  return (events, extra = {}) =>
    new Promise<void>((resolve, reject) => {
      const frames = events.map((e) =>
        syslogFrame('audit', e.outcome === 'success' ? 5 : 4, cefLine(e)),
      );
      if (extra.anchor) frames.push(syslogFrame('anchor', 5, anchorCef(extra.anchor)));
      if (extra.broken) frames.push(syslogFrame('broken', 2, brokenCef(extra.broken)));
      const port = Number(t.url.port);
      const host = t.url.hostname.replace(/^\[|\]$/g, '');
      const sock: net.Socket = t.tls
        ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host })
        : net.connect({ host, port });
      sock.setTimeout(TIMEOUT, () =>
        sock.destroy(new Error('the receiver did not answer in time')),
      );
      sock.once('error', reject);
      sock.once(t.tls ? 'secureConnect' : 'connect', () => {
        sock.end(frames.join(''), () => resolve());
      });
    });
}

export function makeSender(t: StreamTarget, secret: string, fetchFn: typeof fetch = fetch): Sender {
  return t.kind === 'webhook' ? webhookSender(t, secret, fetchFn) : syslogSender(t);
}

const BATCH = 200;

/**
 * Sends what the receiver does not have yet: events in batches of 200, then, when `anchorDue` and the head moved, an anchor
 * of the head after verifying every event since the last anchor. Several replicas can call this at once; the cursor row is
 * locked with SKIP LOCKED so only one sends. Returns how many events were sent.
 */
export async function streamOnce(
  db: Db,
  t: StreamTarget,
  send: Sender,
  opts: { anchorDue: boolean; maxBatches?: number } = { anchorDue: false },
): Promise<{ sent: number; anchored: Anchor | null; busy?: boolean; broken?: Broken }> {
  await db.query(
    `INSERT INTO audit_stream (id, target) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET target = EXCLUDED.target, last_id = 0, last_ok = NULL, last_error = NULL, failing_since = NULL WHERE audit_stream.target <> EXCLUDED.target`,
    [t.label],
  ); // a receiver it has not sent to before gets the whole log, so it can check the chain from the start
  const c = await db.connect();
  let sent = 0;
  let anchored: Anchor | null = null;
  let broken: Broken | undefined;
  try {
    await c.query('BEGIN');
    const cur = (
      await c.query<{ last_id: string }>(
        'SELECT last_id FROM audit_stream WHERE id = 1 FOR UPDATE SKIP LOCKED',
      )
    ).rows[0];
    if (!cur) {
      await c.query('ROLLBACK');
      return { sent: 0, anchored: null, busy: true };
    }
    let last = Number(cur.last_id);
    const save = async (err: string | null) => {
      await c.query(
        err === null
          ? `UPDATE audit_stream SET last_id = $1, last_ok = now(), last_error = NULL, failing_since = NULL WHERE id = 1`
          : `UPDATE audit_stream SET last_id = $1, last_error = $2, failing_since = coalesce(failing_since, now()) WHERE id = 1`,
        err === null ? [last] : [last, err.slice(0, 500)],
      );
    };
    try {
      for (let b = 0; b < (opts.maxBatches ?? 25); b++) {
        const rows = (
          await c.query<AuditLogRow>(
            `SELECT * FROM audit_log WHERE id > $1 ORDER BY id LIMIT ${BATCH}`,
            [last],
          )
        ).rows;
        if (!rows.length) break;
        await send(rows);
        last = Number(rows[rows.length - 1].id);
        sent += rows.length;
        if (rows.length < BATCH) break;
      }
      if (opts.anchorDue) {
        const prev = (
          await c.query<{ event_id: string; hash: string }>(
            'SELECT event_id, hash FROM audit_anchors ORDER BY id DESC LIMIT 1',
          )
        ).rows[0];
        const head = (
          await c.query<{ id: string; hash: string }>(
            'SELECT id, hash FROM audit_log WHERE hash IS NOT NULL AND id <= $1 ORDER BY id DESC LIMIT 1',
            [last],
          )
        ).rows[0];
        if (head && (!prev || Number(prev.event_id) !== Number(head.id))) {
          let report = await verifyChain(db, {
            from: prev ? { id: Number(prev.event_id), hash: prev.hash } : undefined,
            upTo: Number(head.id),
          });
          // the event the last anchor named was deleted by audit retention: check what is left from its start
          if (
            !report.ok &&
            prev &&
            report.checked === 0 &&
            /retention/.test(report.brokenAt?.reason ?? '')
          )
            report = await verifyChain(db, { upTo: Number(head.id) });
          if (!report.ok) {
            // never anchor a chain that does not hold together: tell the receiver instead, at every anchor until someone looks
            broken = report.brokenAt!;
            await send([], { broken });
          } else {
            const a: Anchor = {
              id: Number(head.id),
              hash: head.hash,
              time: new Date().toISOString(),
              checked: report.checked,
            };
            await send([], { anchor: a });
            await c.query(
              'INSERT INTO audit_anchors (event_id, hash, checked, target) VALUES ($1, $2, $3, $4)',
              [a.id, a.hash, a.checked, t.label],
            );
            anchored = a;
          }
        }
      }
      await save(
        broken
          ? `the audit chain is broken at event #${broken.id} (${broken.reason}); no anchor sent`
          : null,
      );
    } catch (err) {
      await save((err as Error).message);
      await c.query('COMMIT');
      throw err;
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
  return { sent, anchored, ...(broken ? { broken } : {}) };
}

export interface StreamStatus {
  to: string;
  sent_through: number;
  behind: number;
  last_ok: Date | null;
  last_error: string | null;
  failing_since: Date | null;
  last_anchor: { id: number; hash: string; at: Date } | null;
}

export async function streamStatus(db: Db): Promise<StreamStatus | null> {
  const s = (await db.query('SELECT * FROM audit_stream WHERE id = 1')).rows[0];
  if (!s) return null;
  const behind = (
    await db.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log WHERE id > $1', [
      s.last_id,
    ])
  ).rows[0].n;
  const a = (
    await db.query('SELECT event_id, hash, ts FROM audit_anchors ORDER BY id DESC LIMIT 1')
  ).rows[0];
  return {
    to: s.target,
    sent_through: Number(s.last_id),
    behind,
    last_ok: s.last_ok,
    last_error: s.last_error,
    failing_since: s.failing_since,
    last_anchor: a ? { id: Number(a.event_id), hash: a.hash, at: a.ts } : null,
  };
}

/** The loop: on every new event (a second later, so a burst goes in one request), every 10 seconds, and an anchor every `anchorMinutes`. */
export function startAuditStream(
  db: Db,
  cfg: { auditStreamUrl: string; auditStreamSecret: string; auditAnchorMinutes: number },
  on: () => boolean = () => true,
  fetchFn: typeof fetch = fetch,
): () => void {
  const t = parseTarget(cfg.auditStreamUrl);
  if (!t) return () => undefined;
  if ('error' in t) {
    console.error(`audit stream: ${t.error}; not streaming`);
    return () => undefined;
  }
  if (t.kind === 'webhook' && !cfg.auditStreamSecret)
    console.warn(
      'audit stream: AUDIT_STREAM_SECRET is not set, so the receiver cannot tell these events came from VantageProbe',
    );
  const send = makeSender(t, cfg.auditStreamSecret, fetchFn);
  let running = false,
    again = false,
    failures = 0,
    retryAt = 0,
    lastAnchor = 0,
    stopped = false,
    wasFailing = false,
    nudge: NodeJS.Timeout | null = null;
  const anchorMs = Math.max(1, cfg.auditAnchorMinutes) * 60_000;
  const tick = async () => {
    if (stopped || !on() || Date.now() < retryAt) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      const anchorDue = Date.now() - lastAnchor >= anchorMs;
      const r = await streamOnce(db, t, send, { anchorDue });
      if (anchorDue && !r.busy) lastAnchor = Date.now();
      if (r.broken)
        console.error(
          `audit stream: the audit chain is broken at event #${r.broken.id} (${r.broken.reason}); sent that to ${t.label} instead of an anchor`,
        );
      if (wasFailing) console.log(`audit stream: sending to ${t.label} again`);
      failures = 0;
      wasFailing = false;
    } catch (err) {
      failures++;
      retryAt = Date.now() + Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6));
      if (!wasFailing)
        console.error(`audit stream (${t.label}): ${(err as Error).message}; retrying`);
      wasFailing = true;
    } finally {
      running = false;
      if (again) {
        again = false;
        void tick();
      }
    }
  };
  const onWrite = () => {
    nudge ??= setTimeout(() => {
      nudge = null;
      void tick();
    }, 1000);
  };
  auditListeners.add(onWrite);
  const timer = setInterval(() => void tick(), 10_000);
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
    if (nudge) clearTimeout(nudge);
    auditListeners.delete(onWrite);
  };
}
