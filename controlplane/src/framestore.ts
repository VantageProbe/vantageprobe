import type { Db } from './db';

/**
 * The latest picture of a page someone is watching: a recording in progress or a live run. Pictures are kept in the
 * unlogged live_frames table (migration 101), so the many writes a second they take never reach the write-ahead log,
 * a standby or a backup, while every replica can still read the picture an agent sent to any other replica.
 */
export type FrameKey = `rec:${string}` | `job:${number}`;

/** Most bytes kept for one picture (a small JPEG of the page is far less). */
export const MAX_FRAME_BYTES = 450 * 1024;

/** True for the start of a JPEG of a sensible size: nothing else is ever kept. */
export function isJpeg(buf: Buffer | null | undefined): buf is Buffer {
  return (
    !!buf && buf.length > 3 && buf.length <= MAX_FRAME_BYTES && buf[0] === 0xff && buf[1] === 0xd8
  );
}

/** A base64 picture from a JSON body, when it is a JPEG. */
export function jpegFromBase64(v: unknown, maxChars = 620_000): Buffer | null {
  if (typeof v !== 'string' || !v || v.length > maxChars) return null;
  const buf = Buffer.from(v, 'base64');
  return isJpeg(buf) ? buf : null;
}

/** Keeps the newest picture for key and returns its number (1, 2, 3 ... for as long as the key lives). */
export async function putFrame(
  db: Db,
  key: FrameKey,
  orgId: string,
  jpeg: Buffer,
): Promise<number> {
  const { rows } = await db.query(
    `INSERT INTO live_frames (key, org_id, frame) VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET frame = EXCLUDED.frame, seq = live_frames.seq + 1, at = now()
       WHERE live_frames.org_id = EXCLUDED.org_id
     RETURNING seq`,
    [key, orgId, jpeg],
  );
  return Number(rows[0]?.seq ?? 0);
}

/** The newest picture for key in this team, or undefined. */
export async function getFrame(
  db: Db,
  key: FrameKey,
  orgId: string,
): Promise<{ frame: Buffer; seq: number; at: Date } | undefined> {
  const { rows } = await db.query(
    'SELECT frame, seq, at FROM live_frames WHERE key = $1 AND org_id = $2',
    [key, orgId],
  );
  const r = rows[0];
  return r ? { frame: r.frame as Buffer, seq: Number(r.seq), at: r.at as Date } : undefined;
}

/** The picture numbers (and when they were taken) of several keys, for pages that only need to know whether to fetch. */
export async function frameStamps(
  db: Db,
  keys: FrameKey[],
  orgId: string,
): Promise<Map<string, { seq: number; at: number }>> {
  const out = new Map<string, { seq: number; at: number }>();
  if (!keys.length) return out;
  const { rows } = await db.query(
    `SELECT key, seq, (extract(epoch FROM at) * 1000)::bigint AS at FROM live_frames WHERE key = ANY($1::text[]) AND org_id = $2`,
    [keys, orgId],
  );
  for (const r of rows) out.set(r.key as string, { seq: Number(r.seq), at: Number(r.at) });
  return out;
}

/** Forgets the pictures of keys (the run finished, the recording ended). */
export async function dropFrames(db: { query: Db['query'] }, keys: FrameKey[]): Promise<void> {
  if (keys.length) await db.query('DELETE FROM live_frames WHERE key = ANY($1::text[])', [keys]);
}

/** Removes pictures nobody has updated for a while (a run that never reported back, a recording left open). */
export async function sweepFrames(db: Db, olderThanMinutes = 10): Promise<void> {
  await db.query(`DELETE FROM live_frames WHERE at < now() - make_interval(mins => $1)`, [
    olderThanMinutes,
  ]);
}
