import type { ServerResponse } from 'node:http';
import { isUuid } from './checkform';
import type { UiKit } from './uikit';
import { concerns } from './changehub';
import { Coalescer } from './coalesce';
import { asTeam } from './db';
import type { RunRow } from './dbtypes';
import { awaitsPath } from './pathwait';
import { OFFLINE_AFTER_FACTOR, REPORT_EVERY_SQL } from './endpoints';

/**
 * What says whether a page still shows what is true: a short text, the token, that is different when something on the page is different.
 *
 * A page is sent with the token of the moment before its data was read (`User.pulse`, which the layout writes into its head), and while it is
 * open it asks for the token of now (/ui/pulse). Only when the two differ is the page made again and brought up to date in place
 * (public/pulse.js), so a page that is only open costs a cheap query now and then, not a rendering. As the token is older than the data it is
 * sent with, nothing that changes while a page is on its way can be missed; at worst it is brought up to date once more than it had to be.
 *
 * A token is made of pieces, each a scalar in SQL about one kind of thing ($1 is the team, $2 and on what the page is about).
 */
const one = (what: string, from: string) => `(SELECT concat_ws(' ', ${what}) FROM ${from})`;

/** Every result that is the newest of its check and agent moves the sum, also one that is older than the newest of all: a slow check beside a quick one. */
const NEWEST = 'count(*), sum(extract(epoch FROM ts))';
const RESULTS = one(NEWEST, 'run_latest WHERE org_id = $1');
const MESH = one(
  'count(*), sum(extract(epoch FROM l.ts))',
  `run_latest l JOIN checks c ON c.id = l.check_id WHERE l.org_id = $1 AND c.type = 'a2a'`,
);
/** Runs started by hand are nobody's newest result, but they are on the lists. */
const RUNS = one('max(ts)', `runs WHERE org_id = $1 AND ts > now() - interval '1 day'`);
/** Browser tests that are going now: the list of checks links to each. */
const GOING = one(
  'count(*), max(id)',
  `jobs WHERE org_id = $1 AND status = 'leased' AND lane = 'browser'`,
);
const FIRING = `count(*), max(greatest(s.since, s.acked_at, s.escalated_at, s.last_notified)),
  md5(string_agg(coalesce(s.reading, ''), ',' ORDER BY s.rule_id, s.check_id, s.agent_id))`;
const ALERTS = one(
  FIRING,
  `alert_state s JOIN checks c ON c.id = s.check_id WHERE c.org_id = $1 AND s.state = 'firing'`,
);
const EVENTS = one('max(ts)', 'alert_events WHERE org_id = $1');
/** Who is online, not when each last called. */
const ONLINE = one(
  `count(*), md5(string_agg(id::text || coalesce(version, ''), ',' ORDER BY id))`,
  `agents WHERE org_id = $1 AND NOT system AND enabled AND last_seen > now() - interval '90 seconds'`,
);
const DEVICES = one(
  `count(*), md5(string_agg(id::text || (last_seen > now() - make_interval(secs => ${OFFLINE_AFTER_FACTOR} * ${REPORT_EVERY_SQL}))::text || health || coalesce(power, ''), ',' ORDER BY id))`,
  'endpoints e WHERE org_id = $1',
);

interface Watched {
  /** However little happens, a page is made again this often: what someone else edited, a maintenance window that began, "last 24 hours". */
  minutes: number;
  pieces: string[];
}
const TEAM = [RESULTS, RUNS, ALERTS, ONLINE];
const PAGES: Record<string, Watched> = {
  '': { minutes: 5, pieces: TEAM },
  checks: { minutes: 5, pieces: [...TEAM, GOING] },
  runs: { minutes: 5, pieces: TEAM },
  dashboards: { minutes: 5, pieces: TEAM },
  window: { minutes: 5, pieces: TEAM },
  alerts: { minutes: 5, pieces: [ALERTS, EVENTS] },
  // agents and devices say how they are every minute
  map: { minutes: 1, pieces: [RESULTS, ONLINE] },
  mesh: { minutes: 1, pieces: [MESH, ONLINE] },
  agents: { minutes: 1, pieces: [ONLINE] },
  endpoints: { minutes: 1, pieces: [DEVICES] },
};
/** The newest results of one check, and whether the path of one is still to come. */
const RESULTS_OF_CHECK = one(
  `${NEWEST}, count(*) FILTER (WHERE path_pending)`,
  'run_latest WHERE check_id = $2',
);
/** One check: its results, its alerts, and its own settings. */
const CHECK: Watched = {
  minutes: 5,
  pieces: [
    RESULTS_OF_CHECK,
    one('max(ts)', `runs WHERE check_id = $2 AND ts > now() - interval '1 day'`),
    one(FIRING, `alert_state s WHERE s.check_id = $2 AND s.state = 'firing'`),
    one('updated_at', 'checks WHERE id = $2'),
  ],
};
/** One alert (of rule $3 on check $2 for agent $4), on its own page: all that happens to it is in its state. */
const ALERT: Watched = {
  minutes: 1,
  pieces: [
    RESULTS_OF_CHECK,
    one('s', 'alert_state s WHERE s.check_id = $2 AND s.rule_id = $3 AND s.agent_id = $4'),
  ],
};

const tokenSql = (w: Watched, where = '') =>
  `SELECT floor(extract(epoch FROM now()) / ${60 * w.minutes}) || '.' || md5(concat_ws('|', ${w.pieces.join(', ')})) AS token ${where}`;

/**
 * The page pulse (see above): the token written into every page that keeps itself up to date, the question for the token of now, and the stream
 * that tells an open page the moment something it shows may have changed.
 *
 * A page that shows a run whose network path is still to come names that run (`awaits`), and is told whether it still has to wait.
 */
export function registerPulse(k: UiKit): void {
  const { ui, db, U } = k;

  // Pages of one team ask the same question, all of them at the moment a result arrives. One query answers everyone who asked before it began.
  const team = new Coalescer<{ org: string; sql: string }, string>(
    async (_key, asked) => {
      const { org, sql } = asked[0];
      const { rows } = await asTeam(org, () => db.query<{ token: string }>(sql, [org]));
      return asked.map(() => rows[0].token);
    },
    { perKey: 1, maxItems: 10_000 },
  );

  /** For a page about one check, which has to be of the person's team. */
  const checkToken = async (w: Watched, org: string, ids: string[]) => {
    if (!ids.every(isUuid)) return undefined;
    const { rows } = await db.query<{ token: string }>(
      tokenSql(w, 'WHERE EXISTS (SELECT 1 FROM checks WHERE id = $2 AND org_id = $1)'),
      [org, ...ids],
    );
    return rows[0]?.token ?? null;
  };

  /** Undefined for a page that does not keep itself up to date; null when nothing on it changes by itself (or it is not for this person to see). */
  const tokenOf = async (org: string, path: string): Promise<string | null | undefined> => {
    const [page = '', id, ...more] = path.split('?')[0].split('/').filter(Boolean);
    if (id === undefined) {
      const watched = Object.hasOwn(PAGES, page) ? PAGES[page] : undefined;
      if (!watched) return undefined;
      const sql = tokenSql(watched);
      return team.add(`${org} ${sql}`, { org, sql });
    }
    if (page === 'alerts' && id === 'state' && more.length === 3) {
      const [rule, check, agent] = more;
      return checkToken(ALERT, org, [check, rule, agent]);
    }
    if (more.length) return undefined;
    if (page === 'runs') return null; // a run that is over stays as it is
    return page === 'checks' ? checkToken(CHECK, org, [id]) : undefined;
  };

  // Before the page's own queries, which run in its handler.
  ui.addHook('preHandler', async (req) => {
    if (req.method !== 'GET' || !req.user) return;
    const pulse = await tokenOf(req.user.orgId, req.url);
    if (pulse !== undefined) req.user = { ...req.user, pulse };
  });

  const runOf = async (org: string, uid: string) =>
    (
      await db.query<Pick<RunRow, 'check_id' | 'path_pending' | 'ts' | 'duration_ms'>>(
        'SELECT check_id, path_pending, ts, duration_ms FROM runs WHERE uid = $1 AND org_id = $2',
        [uid, org],
      )
    ).rows[0];

  // The pages that are listening: each one hears "changed" the moment something it shows may have changed (a server-sent event stream). It then
  // asks /ui/pulse as before. Without the listening connection (tests, a database that does not allow it) this answers 204 and the page asks on
  // its own every few seconds, as it always did.
  const streams = new Set<ServerResponse>();
  // a server that stops ends them: the pages then listen to another one
  ui.addHook('preClose', async () => {
    for (const res of streams) res.end();
  });
  const MAX_STREAMS = Number(process.env.UI_EVENT_STREAMS ?? 5000);
  ui.get('/ui/events', async (req, reply) => {
    const hub = k.deps.changes;
    if (!hub?.live || streams.size >= MAX_STREAMS) return reply.code(204).send();
    const org = U(req).orgId;
    let path = String((req.query as Record<string, unknown>).path ?? '/').slice(0, 300);
    // the page of a run hears of what happens to the check it is a run of
    const [, uid] = /^\/runs\/([^/?]+)/.exec(path) ?? [];
    const run = uid ? await runOf(org, uid) : undefined;
    if (run?.check_id) path = `/checks/${run.check_id}`;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // nginx and the like pass each event on at once
    });
    streams.add(res);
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
      streams.delete(res);
    };
    req.raw.once('close', end);
  });

  ui.get('/ui/pulse', async (req, reply) => {
    const org = U(req).orgId;
    const q = req.query as Record<string, unknown>;
    const token = await tokenOf(org, String(q.path ?? ''));
    const awaited = typeof q.awaits === 'string' ? await runOf(org, q.awaits) : undefined;
    return reply
      .header('cache-control', 'no-store')
      .send({ token: token ?? null, waiting: !!awaited && awaitsPath(awaited), now: Date.now() });
  });
}
