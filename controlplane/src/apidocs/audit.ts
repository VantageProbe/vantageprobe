import type { Endpoint } from './shared';
import { TS, f } from './shared';

export const AUDIT_ENDPOINTS: Endpoint[] = [
  // ---- audit
  {
    method: 'GET',
    path: '/audit',
    tag: 'audit',
    summary: 'The audit log',
    desc: 'Newest first; with `after` it returns events after that id, oldest first, with a `next` cursor, so a log shipper can poll.',
    admin: true,
    perm: 'audit.view',
    query: [
      f('after', 'integer', 'Return events after this id (oldest first)'),
      f('limit', 'integer', '1 to 1000 (default 200)'),
      f('range', 'string', 'Recent period', false, ['1h', '24h', '7d', '30d']),
      f('from', 'datetime', 'Start'),
      f('to', 'datetime', 'End'),
      f('actor', 'string', 'Who'),
      f('actor_type', 'string', 'Kind of actor', false, ['user', 'token', 'sso', 'scim', 'system']),
      f('action', 'string', 'Action prefix, such as `check.` or `member.set_role`'),
      f('resource_type', 'string', 'Kind of thing'),
      f('resource_id', 'string', 'One thing'),
      f('outcome', 'string', 'Result', false, ['success', 'denied', 'failed']),
      f('q', 'string', 'Any word'),
    ],
    example: {
      events: [
        {
          id: 1042,
          ts: TS,
          actor: 'token:ci-deploy',
          actor_type: 'token',
          action: 'check.update',
          outcome: 'success',
          resource_type: 'check',
          resource_name: 'Checkout flow',
          changes: [{ field: 'interval_seconds', from: 300, to: 120 }],
          hash: '…',
        },
      ],
      next: 1042,
    },
  },
  {
    method: 'GET',
    path: '/audit/verify',
    tag: 'audit',
    summary: 'Check the audit log’s hash chain',
    desc: 'Recomputes the chain. When something was changed after it was written, `ok` is false and `brokenAt` names the first such event. With `id` and `hash` (an anchor kept outside VantageProbe, for example from the audit stream), checks that the event still has that hash and that every event after it follows from it: this catches a rewrite that recomputed every hash, which the chain alone does not.',
    query: [
      f('id', 'integer', 'An anchor kept outside VantageProbe: the event number'),
      f('hash', 'string', 'and its hash (64 hex characters)'),
    ],
    admin: true,
    perm: 'audit.view',
    example: { ok: true, checked: 1042, head: '9f2c…', headId: 1042, since: TS },
  },
];
