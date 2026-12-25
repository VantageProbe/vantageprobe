import type { Quorum } from './alertrules';
import type { Db } from './db';
import { jsonText } from './bulk';

type Client = Pick<Db, 'query'>;

/** Which alert: of which rule, on which check, held by which agent (the team's hidden one when it is about the check as a whole). */
export interface AlertKey {
  ruleId: string;
  checkId: string;
  agentId: string;
}
/** The same as one text: what receivers get as the dedup key. */
export const alertKey = (a: AlertKey): string => `${a.ruleId}:${a.checkId}:${a.agentId}`;

/** What an event knows about the moment it is about. People are told from this, a moment later, when other results may have come in. */
export interface EventDetail {
  /** When the problem started (to the microsecond, as the database says it). */
  since: string;
  /** What the result measured, in words. */
  reading?: string;
  /** The locations that see it, for a rule that wants several. */
  quorum?: Quorum;
  /** What is normal, for a rule about being slower than usual. */
  usual?: { ms: number; basis: string };
  /** It repeats a problem that people were told of before. */
  reminder?: true;
  /** Nothing ended the problem: the alert was closed, for this reason. Only who was told of it needs to know. */
  closed?: string;
}

/** Something that happened to an alert. */
export interface NewEvent extends AlertKey {
  /** Names as they are now: the history keeps them. */
  rule: string;
  slug: string;
  agent: string;
  state: 'firing' | 'escalated' | 'ok';
  /** The text people get if a fuller one cannot be made. */
  message: string;
  runUid: string | null;
  detail: EventDetail;
}

/**
 * Keeps rules and checks from being deleted while a transaction changes their alerts. Deleting one locks it first and its alerts after it;
 * a change that did it the other way round could end up waiting for a deletion that waits for the change.
 */
export async function holdRules(
  client: Client,
  ruleIds: string[],
  checkIds: string[],
): Promise<void> {
  await client.query(
    'SELECT 1 FROM alert_rules WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE',
    [ruleIds],
  );
  await client.query('SELECT 1 FROM checks WHERE id = ANY($1::uuid[]) ORDER BY id FOR KEY SHARE', [
    checkIds,
  ]);
}

/**
 * Writes events into the history, to be told to people (alerttell.ts). To be called in the transaction that makes the change they are about,
 * so a change is never without its event, nor an event without its change.
 */
export async function announce(client: Client, org: string, events: NewEvent[]): Promise<void> {
  if (!events.length) return;
  await client.query(
    `INSERT INTO alert_events (org_id, rule_id, check_id, agent_id, rule_name, check_slug, agent_name, state, message, run_uid, detail, tell_at)
     SELECT $1, w.*, now() FROM unnest($2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::jsonb[]) AS w`,
    [
      org,
      events.map((e) => e.ruleId),
      events.map((e) => e.checkId),
      events.map((e) => e.agentId),
      events.map((e) => e.rule),
      events.map((e) => e.slug),
      events.map((e) => e.agent),
      events.map((e) => e.state),
      events.map((e) => e.message),
      events.map((e) => e.runUid),
      events.map((e) => jsonText(e.detail)),
    ],
  );
}
