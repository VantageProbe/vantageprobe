import type { Endpoint } from './shared';

export const GENERAL_ENDPOINTS: Endpoint[] = [
  // ---- team
  {
    method: 'GET',
    path: '/whoami',
    tag: 'general',
    summary: 'Which team and role this token has',
    example: { team: 'main', token: 'ci-deploy', role: 'admin' },
  },
  {
    method: 'GET',
    path: '/summary',
    tag: 'general',
    summary: 'Counts of checks, agents and firing alerts, and the last 24 hours',
    example: {
      team: 'main',
      checks: { total: 42, enabled: 40 },
      agents: { total: 4, online: 4 },
      alerts_firing: 1,
      last_24h: { runs: 11890, failed: 41, availability: 99.7, p95_ms: 1840 },
    },
  },
  {
    method: 'GET',
    path: '/metrics',
    tag: 'general',
    summary: 'Prometheus metrics for this team',
    desc: 'Prometheus text format, scoped to the token’s team.',
    text: '# TYPE vantageprobe_check_up gauge\nvantageprobe_check_up{check="checkout-flow"} 1',
  },
];
