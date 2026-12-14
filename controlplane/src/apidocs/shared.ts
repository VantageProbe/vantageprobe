/**
 * The team API, described once. The in-app reference (/api-docs) and the OpenAPI document
 * (/api/v1/openapi.json) are both made from this
 * list, and a test fails if the server has a route that is not described here (or this describes
 * one that does not exist).
 */
export type FieldType =
  | 'string'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'object'
  | 'array'
  | 'uuid'
  | 'datetime';
export interface Field {
  name: string;
  type: FieldType;
  required?: boolean;
  desc: string;
  values?: string[];
}
export interface Endpoint {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string; // with {id} style parameters, relative to /api/v1/org
  tag: string;
  summary: string;
  desc?: string;
  params?: Field[]; // path parameters (name, description)
  query?: Field[];
  body?: Field[];
  status?: number; // success status (default 200)
  example?: unknown; // a typical response body
  text?: string; // for responses that are not JSON
  admin?: boolean; // needs an admin token (default: anything but GET)
  perm?: string; // permission an admin token acts with, when it is narrower than that
}

export const f = (
  name: string,
  type: FieldType,
  desc: string,
  required = false,
  values?: string[],
): Field => ({ name, type, desc, required, ...(values ? { values } : {}) });
export const ID = f('id', 'uuid', 'The id from the list call');
export const N = f('n', 'integer', 'Version number, from the versions list');
export const NAME = f('name', 'string', 'The name');
export const UUID = '3f2c9d1e-7a41-4b6e-9c3a-5d2e8f10a4b7';
export const TS = '2026-11-26T14:03:09.000Z';

export const TAGS: Array<{ id: string; name: string; desc: string }> = [
  { id: 'general', name: 'Team', desc: 'Who the token is and a summary of the team.' },
  { id: 'checks', name: 'Checks', desc: 'Create, change, run and read checks and their results.' },
  { id: 'alerts', name: 'Alerts', desc: 'Firing alerts, rules and the channels they notify.' },
  {
    id: 'agents',
    name: 'Agents and endpoints',
    desc: 'The machines that run checks, and enrolled devices.',
  },
  { id: 'config', name: 'Variables and secrets', desc: 'Values checks can use.' },
  {
    id: 'ops',
    name: 'Operations',
    desc: 'Maintenance windows, SLOs, status pages, change markers and reports.',
  },
  { id: 'tests', name: 'Browser tests', desc: 'The tests project agents pull.' },
  { id: 'audit', name: 'Audit log', desc: 'Who did what, for a log shipper or an auditor.' },
];

export const CHECK_BODY: Field[] = [
  f('name', 'string', 'Display name', true),
  f('type', 'string', 'What to run', true, [
    'http',
    'api',
    'browser',
    'tcp',
    'ping',
    'ssl',
    'dns',
    'traceroute',
    'bgp',
    'smtp',
    'ftp',
    'sip',
    'snmp',
    'ssh',
    'ntp',
    'udp',
    'websocket',
    'grpc',
    'perf',
    'a2a',
    'heartbeat',
    'domain',
    'postgres',
    'mysql',
    'redis',
    'mongodb',
  ]),
  f(
    'target',
    'string',
    'What to test: a URL, host, host:port or prefix, by type (not needed for heartbeat checks, which are called by your job: the response carries `ping_path`). Required for every other type',
  ),
  f('interval_seconds', 'integer', 'How often (seconds)', true),
  f('slug', 'string', 'Short name used in alerts and URLs (made from the name when absent)'),
  f('timeout_seconds', 'integer', 'Give up after this long (default 60)'),
  f('enabled', 'boolean', 'false creates it paused (default true)'),
  f('group', 'string', 'Group (folder) name'),
  f('tags', 'array', 'Tags'),
  f('environment', 'string', 'Name of an environment whose variable values apply'),
  f(
    'all_agents',
    'boolean',
    'Run from every agent (default true; false with sites or agents picks some)',
  ),
  f('sites', 'array', 'Sites to run from: [{ "site": "Dallas", "every_agent": false }]'),
  f('agents', 'array', 'Agent ids to run from'),
  f(
    'config',
    'object',
    'Type-specific options, as listed for each type in Checks (assertions, headers, steps, spec…)',
  ),
];
export const checkExample = {
  id: UUID,
  name: 'Checkout flow',
  slug: 'checkout-flow',
  type: 'browser',
  target: 'https://shop.example.com',
  interval_seconds: 300,
  timeout_seconds: 150,
  enabled: true,
  group: 'storefront',
  tags: ['prod'],
  environment: null,
  config: { spec: 'checkout.spec.ts' },
  last_status: 'passed',
  last_run_at: TS,
  availability_24h: 99.65,
};
export const channelExample = {
  id: UUID,
  name: 'ops-slack',
  kind: 'slack',
  enabled: true,
  sign_secret: null,
  settings: { text: '{{message}}' },
  url_set: true,
  url_host: 'hooks.slack.com',
};
export const ruleExample = {
  id: UUID,
  name: 'Checkout failing',
  kind: 'consecutive_failures',
  threshold: 0,
  consecutive: 2,
  enabled: true,
  severity: 'critical',
  message_template: null,
  error_contains: null,
  renotify_minutes: 30,
  escalate_after_minutes: null,
  check: 'checkout-flow',
  channel: 'ops-slack',
  escalate_channel: null,
  muted: false,
};
