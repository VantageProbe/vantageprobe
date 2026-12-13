/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * What a role can do, as a list of permissions grouped by the part of the product they belong to. A
 * role is a set of these.
 * "Edit" in an area includes seeing it; the interface and the server both fill that in, so a role
 * can never be able to change
 * something it cannot see. The built-in Admin role holds "*": everything, including permissions
 * added in the future.
 */
export interface PermDef {
  key: string;
  action: 'view' | 'run' | 'ack' | 'edit' | 'delete';
  label: string;
  hint: string;
}
export interface Area {
  id: string;
  label: string;
  hint: string;
  perms: PermDef[];
}

const p = (area: string, action: PermDef['action'], label: string, hint: string): PermDef => ({
  key: `${area}.${action}`,
  action,
  label,
  hint,
});

export const AREAS: Area[] = [
  {
    id: 'checks',
    label: 'Checks and results',
    hint: 'Checks, runs, results, dashboards, incidents and SLA reports',
    perms: [
      p(
        'checks',
        'view',
        'See',
        'Checks, runs and their evidence, dashboards, incidents, SLA reports',
      ),
      p('checks', 'run', 'Run now', 'Start an on-demand test (it never counts toward alerts)'),
      p(
        'checks',
        'edit',
        'Create and edit',
        'Create, edit, pause, duplicate, bulk actions, restore earlier versions',
      ),
      p('checks', 'delete', 'Delete', 'Delete checks'),
    ],
  },
  {
    id: 'alerts',
    label: 'Alerts',
    hint: 'Alert channels and rules',
    perms: [
      p('alerts', 'view', 'See', 'Alerts, rules, channels (addresses are never shown)'),
      p(
        'alerts',
        'ack',
        'Acknowledge and mute',
        'Acknowledge a firing alert, mute a rule for a while',
      ),
      p('alerts', 'edit', 'Create and edit', 'Create, change and delete channels and rules'),
    ],
  },
  {
    id: 'agents',
    label: 'Agents',
    hint: 'The machines that run checks',
    perms: [
      p('agents', 'view', 'See', 'Agents, their sites and whether they are online'),
      p(
        'agents',
        'edit',
        'Add and manage',
        'Add, rename, enable, disable, rotate the token of and delete agents',
      ),
    ],
  },
  {
    id: 'endpoints',
    label: 'Endpoints',
    hint: 'Laptops and desktops',
    perms: [
      p('endpoints', 'view', 'See', 'Devices, their network and app experience'),
      p('endpoints', 'edit', 'Manage', 'Enrollment tokens, endpoint tests, removing devices'),
    ],
  },
  {
    id: 'tests',
    label: 'Browser tests',
    hint: 'The code and recordings behind browser checks',
    perms: [
      p('tests', 'view', 'See', 'Open the tests and the no-code editor'),
      p('tests', 'edit', 'Edit and deploy', 'Change tests, record, deploy and roll back'),
    ],
  },
  {
    id: 'variables',
    label: 'Variables and environments',
    hint: 'Values checks can use',
    perms: [
      p('variables', 'view', 'See', 'Variables and environments'),
      p('variables', 'edit', 'Edit', 'Set and delete variables and environments'),
    ],
  },
  {
    id: 'secrets',
    label: 'Secrets',
    hint: 'Credentials checks can use (their values are never shown to anyone)',
    perms: [
      p('secrets', 'view', 'See names', 'Which secrets exist and which checks use them'),
      p(
        'secrets',
        'edit',
        'Add, replace, delete',
        'Replace or remove a secret (the value cannot be read back)',
      ),
    ],
  },
  {
    id: 'maintenance',
    label: 'Maintenance windows',
    hint: 'Planned work that holds back alerts',
    perms: [
      p('maintenance', 'view', 'See', 'Windows, past and planned'),
      p('maintenance', 'edit', 'Plan and end', 'Create, end and delete windows'),
    ],
  },
  {
    id: 'slos',
    label: 'SLOs',
    hint: 'Objectives and their error budgets',
    perms: [
      p('slos', 'view', 'See', 'SLOs and budgets'),
      p('slos', 'edit', 'Create and delete', 'Create and delete SLOs'),
    ],
  },
  {
    id: 'statuspages',
    label: 'Status pages',
    hint: 'Public pages and incidents',
    perms: [
      p('statuspages', 'view', 'See', 'Status pages, components, subscribers'),
      p(
        'statuspages',
        'edit',
        'Manage',
        'Create and edit pages, post incidents, manage subscribers',
      ),
    ],
  },
  {
    id: 'snapshots',
    label: 'Shared snapshots',
    hint: 'Read-only links to a frozen view of a check',
    perms: [
      p('snapshots', 'view', 'See', 'The snapshots that were shared'),
      p('snapshots', 'edit', 'Share and revoke', 'Create and revoke share links'),
    ],
  },
  {
    id: 'changes',
    label: 'Changes',
    hint: 'Deploy and config markers',
    perms: [
      p('changes', 'view', 'See', 'The changes recorded and their measured impact'),
      p('changes', 'edit', 'Record', 'Record and delete changes'),
    ],
  },
  {
    id: 'audit',
    label: 'Audit log',
    hint: 'Who did what, field by field',
    perms: [p('audit', 'view', 'See and export', 'Read, search, verify and export the audit log')],
  },
  {
    id: 'members',
    label: 'People',
    hint: 'Who is in the team and with which role',
    perms: [
      p('members', 'view', 'See', 'The people in the team and their roles'),
      p(
        'members',
        'edit',
        'Add and manage',
        'Add and remove people, set their role and groups, reset passwords and two-factor',
      ),
    ],
  },
  {
    id: 'roles',
    label: 'Roles',
    hint: 'What each role may do',
    perms: [
      p(
        'roles',
        'edit',
        'Create, edit, delete',
        'Manage roles. A role can only grant what its holder has',
      ),
    ],
  },
  {
    id: 'tokens',
    label: 'API tokens',
    hint: 'Access for scripts, CI and Terraform',
    perms: [
      p('tokens', 'view', 'See', 'The tokens that exist'),
      p(
        'tokens',
        'edit',
        'Create and revoke',
        'Create and revoke tokens (an admin token needs an admin)',
      ),
    ],
  },
];

export const ALL_KEYS: string[] = AREAS.flatMap((a) => a.perms.map((x) => x.key));
const KNOWN = new Set(ALL_KEYS);

/** A permission that is only useful with another: the other comes with it. */
const EXTRA: Record<string, string[]> = {
  'alerts.edit': ['alerts.ack'],
  'roles.edit': ['members.view'],
};

/** Valid keys only, with what each one implies filled in, in catalog order. "*" stands for everything. */
export function normalize(input: Iterable<string>): string[] {
  const set = new Set<string>();
  for (const k of input) {
    if (k === '*') return ['*'];
    if (KNOWN.has(k)) set.add(k);
  }
  for (const k of [...set]) {
    const area = k.split('.')[0];
    if (KNOWN.has(`${area}.view`)) set.add(`${area}.view`);
    for (const x of EXTRA[k] ?? []) set.add(x);
  }
  return ALL_KEYS.filter((k) => set.has(k));
}

export interface RoleDef {
  name: string;
  description: string;
  perms: string[];
}

const VIEWER_HIDDEN = new Set(['audit.view', 'members.view', 'tokens.view', 'secrets.view']);
const viewOnly = ALL_KEYS.filter((k) => k.endsWith('.view') && !VIEWER_HIDDEN.has(k));

/** The two roles every team has. They cannot be edited or deleted. */
export const BUILTIN: Record<string, RoleDef> = {
  admin: {
    name: 'Admin',
    description: 'Everything, including people, roles, API tokens and secrets',
    perms: ['*'],
  },
  viewer: {
    name: 'Viewer',
    description: 'Sees checks, results, alerts, agents and configuration; changes nothing',
    perms: viewOnly,
  },
};

/** Starting points offered when creating a role. They are copied, not linked. */
export const TEMPLATES: Array<RoleDef & { slug: string }> = [
  {
    slug: 'operator',
    name: 'Operator',
    description:
      'Watches the service: runs checks, acknowledges and mutes alerts, plans maintenance',
    perms: normalize([...viewOnly, 'checks.run', 'alerts.ack', 'maintenance.edit', 'changes.edit']),
  },
  {
    slug: 'author',
    name: 'Check author',
    description:
      'Builds and maintains checks and browser tests, variables, SLOs and shared snapshots, but not alerts, people or secrets',
    perms: normalize([
      ...viewOnly,
      'checks.run',
      'checks.edit',
      'checks.delete',
      'tests.edit',
      'variables.edit',
      'slos.edit',
      'snapshots.edit',
      'changes.edit',
    ]),
  },
  {
    slug: 'auditor',
    name: 'Auditor',
    description: 'Reads everything including the audit log and people, and changes nothing',
    perms: normalize([...viewOnly, 'audit.view', 'members.view', 'tokens.view', 'secrets.view']),
  },
];

/** Who the pages and routes are asking about: a set of permissions. */
export interface HasPerms {
  perms?: Set<string>;
}
export const can = (u: HasPerms | undefined | null, key: string): boolean =>
  !!u?.perms && (u.perms.has('*') || u.perms.has(key));
/** Everything the person who grants has, so a role or token cannot give more than its giver holds. */
export const canGrant = (u: HasPerms | undefined | null, granted: string[]): boolean =>
  !!u?.perms &&
  (u.perms.has('*') || (!granted.includes('*') && granted.every((k) => u.perms!.has(k))));

export const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
export const RESERVED_SLUGS = new Set(['admin', 'viewer', 'new', 'edit', 'delete']);

// ---- which permission a request needs ----

type Need = string | ((body: Record<string, any>) => string);
// first match wins; an empty string means "everyone who is signed in" (their own account)
const MUTATIONS: Array<[RegExp, Need]> = [
  [/^\/(settings\/(password|email)|org\/switch)$/, ''],
  [/^\/settings\/2fa(\/|$)/, ''],
  [/^\/checks\/[^/]+\/run-now$/, 'checks.run'],
  [/^\/checks\/[^/]+\/live\/cancel$/, 'checks.run'],
  [/^\/runs\/[^/]+\/visual\/accept$/, 'checks.edit'],
  [/^\/checks\/[^/]+\/delete$/, 'checks.delete'],
  [/^\/checks\/[^/]+\/share$/, 'snapshots.edit'],
  [/^\/boards(\/|$)/, 'checks.edit'],
  [
    /^\/(checks\/bulk|groups\/action)$/,
    (b) => (b.do === 'run' ? 'checks.run' : b.do === 'delete' ? 'checks.delete' : 'checks.edit'),
  ],
  [/^\/checks(\/|$)/, 'checks.edit'],
  [/^\/real-users(\/|$)/, 'checks.edit'],
  [/^\/agents(\/|$)/, 'agents.edit'],
  [/^\/alerts\/(ack|tickets(\/[^/]+\/delete)?|rules\/[^/]+\/mute)$/, 'alerts.ack'],
  [/^\/alerts(\/|$)/, 'alerts.edit'],
  [/^\/workflows(\/|$)/, 'alerts.edit'],
  [/^\/ui\/assistant$/, 'checks.view'],
  [/^\/variables(\/|$)/, 'variables.edit'],
  [/^\/settings\/secrets(\/|$)/, 'secrets.edit'],
  [/^\/maintenance(\/|$)/, 'maintenance.edit'],
  [/^\/slos(\/|$)/, 'slos.edit'],
  [/^\/status-pages(\/|$)/, 'statuspages.edit'],
  [/^\/snapshots(\/|$)/, 'snapshots.edit'],
  [/^\/endpoints(\/|$)/, 'endpoints.edit'],
  [/^\/tests(\/|$)/, 'tests.edit'],
  [/^\/changes(\/|$)/, 'changes.edit'],
  [/^\/settings\/roles(\/|$)/, 'roles.edit'],
  [/^\/settings\/tokens(\/|$)/, 'tokens.edit'],
  [/^\/settings\/(members|users)(\/|$)/, 'members.edit'],
];
const VIEWS: Array<[RegExp, string]> = [
  [/^\/checks\/new$/, 'checks.edit'],
  [/^\/checks\/[^/]+\/edit$/, 'checks.edit'],
  [/^\/checks\/[^/]+\/share$/, 'snapshots.edit'],
  [/^\/boards\/(new|[^/]+\/edit)$/, 'checks.edit'],
  [
    /^\/(checks|runs|dashboards|boards|sla|insights|real-users|explore|window|ui\/search|artifacts)(\/|\.|$)/,
    'checks.view',
  ],
  [/^\/alerts\/(channels|rules|measures)\/(new|[^/]+)$/, 'alerts.edit'],
  [/^\/workflows\/[^/]+\/edit$/, 'alerts.edit'],
  [/^\/settings\/ai$/, '*'],
  [/^\/settings\/server$/, '*'],
  [/^\/(alerts|workflows)(\/|$)/, 'alerts.view'],
  [/^\/(agents|map|mesh|networks)(\/|$)/, 'agents.view'],
  [/^\/endpoints(\/|$)/, 'endpoints.view'],
  [/^\/tests(\/|$)/, 'tests.view'],
  [/^\/variables(\/|$)/, 'variables.view'],
  [/^\/secrets(\/|$)/, 'secrets.view'],
  [/^\/maintenance(\/|$)/, 'maintenance.view'],
  [/^\/slos(\/|$)/, 'slos.view'],
  [/^\/status-pages(\/|$)/, 'statuspages.view'],
  [/^\/snapshots(\/|$)/, 'snapshots.view'],
  [/^\/changes(\/|$)/, 'changes.view'],
  [/^\/audit(\/|\.|$)/, 'audit.view'],
  [/^\/settings\/roles\/(new|[^/]+\/delete)$/, 'roles.edit'],
  [/^\/settings\/roles(\/|$)/, 'members.view'],
];

/**
 * The permission a request needs. "" means anyone signed in; "*" means a full admin (anything the
 * table does not know). */
export function needFor(method: string, urlPath: string, body: Record<string, any> = {}): string {
  const read = method === 'GET' || method === 'HEAD';
  for (const [re, need] of read ? VIEWS : MUTATIONS)
    if (re.test(urlPath)) return typeof need === 'function' ? need(body) : need;
  return read ? '' : '*';
}

export const hasNeed = (u: HasPerms | undefined | null, need: string): boolean =>
  need === '' || (need === '*' ? !!u?.perms?.has('*') : can(u, need));
