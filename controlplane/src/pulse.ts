import { isUuid } from './checkform';
import type { UiKit } from './uikit';
import { concerns } from './changehub';
import { OFFLINE_AFTER_FACTOR, REPORT_EVERY_SQL } from './endpoints';

/**
 * The question that says whether what a page shows has changed. The browser asks once every few seconds and reloads the page only when
 * the answer is different (public/pulse.js), so a page that nobody is watching costs a cheap query, not a rendering of the page.
 *
 * An answer is a short text. It changes when something the page shows changes, and not when it would change only because time
 * passed (an agent's last-seen time moves every poll; whether it is online does not). The pages that ask are in pulsepages.ts.
 */
export function registerPulse(k: UiKit): void {
  const { ui, db, U } = k;

  // The pages that are listening: each one hears "changed" the moment something it shows may have changed (a server-sent event stream). It then
  // asks /ui/pulse as before. Without the listening connection (tests, a database that does not allow it) this answers 204 and the page asks on
  // its own every few seconds, as it always did.
  let streams = 0;
  const MAX_STREAMS = Number(process.env.UI_EVENT_STREAMS ?? 5000);
  ui.get('/ui/events', async (req, reply) => {
    const hub = k.deps.changes;
    if (!hub?.live || streams >= MAX_STREAMS) return reply.code(204).send();
    const org = U(req).orgId;
    const path = String((req.query as Record<string, unknown>).path ?? '/').slice(0, 300);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // nginx and the like pass each event on at once
    });
    streams++;
    // retry: how long the browser waits before connecting again after the line drops
    res.write('retry: 5000\nevent: hello\ndata: {}\n\n');
    // several changes close together are one event (a batch of results lands as many statements)
    let pending: Set<string> | null = null;
    let flush: NodeJS.Timeout | undefined;
    const off = hub.subscribe(org, (c) => {
      if (!concerns(path, c)) return;
      if (!pending) {
        pending = new Set();
        flush = setTimeout(() => {
          const kinds = [...(pending ?? [])];
          pending = null;
          res.write(`event: change\ndata: ${JSON.stringify({ kinds })}\n\n`);
        }, 250);
      }
      pending.add(c.kind);
    });
    // a comment now and then keeps proxies from closing a quiet line
    const beat = setInterval(() => res.write(': \n\n'), 25_000);
    const end = () => {
      clearInterval(beat);
      if (flush) clearTimeout(flush);
      off();
      streams--;
    };
    req.raw.once('close', end);
  });

  ui.get('/ui/pulse', async (req, reply) => {
    const org = U(req).orgId;
    const asked = String((req.query as Record<string, unknown>).path ?? '');
    const parts = asked.split('?')[0].split('/').filter(Boolean);
    // no row means there is nothing here to watch (a check that is not this team's, say)
    const one = async (sql: string, args: unknown[] = [org]) => {
      const t = (await db.query(sql, args)).rows[0]?.t;
      return t === undefined || t === null ? null : String(t);
    };
    let token: string | null = null;

    if (parts[0] === 'checks' && parts[1] && isUuid(parts[1])) {
      // this check: its newest result from any agent, and whether an alert is firing for it
      token = await one(
        `SELECT concat((SELECT count(*) FROM run_latest WHERE check_id = $2), ':', (SELECT max(ts) FROM run_latest WHERE check_id = $2), ':',
                (SELECT count(*) FROM alert_state WHERE check_id = $2 AND state = 'firing')) AS t
         WHERE EXISTS (SELECT 1 FROM checks WHERE id = $2 AND org_id = $1)`,
        [org, parts[1]],
      );
    } else if (
      ['', 'checks', 'runs', 'dashboards', 'window'].includes(parts[0] ?? '') &&
      parts.length <= 1
    ) {
      token = await one(
        `SELECT concat((SELECT max(ts) FROM run_latest WHERE org_id = $1), ':', (SELECT count(*) FROM alert_state s JOIN checks c ON c.id = s.check_id WHERE c.org_id = $1 AND s.state = 'firing')) AS t`,
      );
    } else if (['agents', 'mesh', 'map'].includes(parts[0]) && parts.length === 1) {
      // who is online, not when each last called
      token = await one(
        `SELECT md5(coalesce(string_agg(id::text || (enabled AND last_seen > now() - interval '90 seconds')::text || coalesce(version, ''), ',' ORDER BY id), '')) AS t
         FROM agents WHERE org_id = $1 AND NOT system`,
      );
    } else if (parts[0] === 'alerts' && parts.length === 1) {
      token = await one(
        `SELECT concat((SELECT max(ts) FROM alert_events WHERE org_id = $1), ':', (SELECT count(*) FROM alert_state s JOIN checks c ON c.id = s.check_id WHERE c.org_id = $1 AND s.state = 'firing')) AS t`,
      );
    } else if (parts[0] === 'endpoints' && parts.length <= 2) {
      token = await one(
        `SELECT md5(coalesce(string_agg(id::text || (last_seen > now() - make_interval(secs => ${OFFLINE_AFTER_FACTOR} * ${REPORT_EVERY_SQL}))::text || health || coalesce(power, ''), ',' ORDER BY id), '')) AS t
         FROM endpoints e WHERE org_id = $1`,
      );
    }
    return reply.header('cache-control', 'no-store').send({ token });
  });
}
