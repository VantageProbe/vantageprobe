import type { Endpoint } from './shared';
import { ID, UUID, f } from './shared';

export const AGENTS_ENDPOINTS: Endpoint[] = [
  // ---- agents and endpoints
  {
    method: 'GET',
    path: '/agents',
    tag: 'agents',
    summary: 'Agents, whether they are online, where they are and what needs attention',
    example: {
      agents: [
        {
          id: UUID,
          name: 'dallas-dc-01',
          site: 'Dallas',
          enabled: true,
          version: '1.8.0',
          browser: true,
          provider: 'gcp',
          region: 'us-south1',
          location: 'Dallas',
          lat: 32.78,
          lon: -96.8,
          online: true,
          health: {
            uptime_s: 86400,
            clock_skew_ms: -120,
            spool_depth: 0,
            spool_oldest_s: 0,
            tools: { mtr: true, ping: true, raw: true, browser: true, git: true },
            os: 'linux/amd64',
          },
          warnings: [],
        },
      ],
    },
  },
  {
    method: 'GET',
    path: '/endpoints',
    tag: 'agents',
    summary: 'Enrolled devices with status, network and the problem found',
  },
  {
    method: 'POST',
    path: '/endpoints/enroll-tokens',
    tag: 'agents',
    summary: 'Create an enrollment token',
    desc: 'Shown once. Devices use it to enroll.',
    body: [f('name', 'string', 'A label for the token')],
    status: 201,
    example: { token: 'enr_…' },
  },
  {
    method: 'GET',
    path: '/endpoint-tests',
    tag: 'agents',
    summary: 'Tests run from enrolled devices, with 24 h success',
  },
  {
    method: 'POST',
    path: '/endpoint-tests',
    tag: 'agents',
    summary: 'Add an endpoint test',
    body: [
      f('name', 'string', 'Unique name', true),
      f('type', 'string', 'Kind', true, ['http', 'tcp', 'dns', 'ping', 'ssl']),
      f('target', 'string', 'What to test', true),
      f('interval_seconds', 'integer', 'How often'),
      f('alert_pct', 'integer', 'Flag when fewer than this percent of devices pass'),
    ],
    status: 201,
    example: { id: UUID },
  },
  {
    method: 'DELETE',
    path: '/endpoint-tests/{id}',
    tag: 'agents',
    summary: 'Delete an endpoint test',
    params: [ID],
    status: 204,
  },
];
