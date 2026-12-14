/** Core Web Vitals as Google publishes them: what is good, what needs work and what is poor. */
export type Rating = 'good' | 'ok' | 'poor';
export interface VitalDef {
  key: 'lcp_ms' | 'cls' | 'inp_ms' | 'fcp_ms' | 'ttfb_ms';
  short: string;
  name: string;
  unit: 'ms' | 'score';
  good: number;
  poor: number;
  core: boolean;
  hint: string;
}

export const VITALS: VitalDef[] = [
  {
    key: 'lcp_ms',
    short: 'LCP',
    name: 'Largest Contentful Paint',
    unit: 'ms',
    good: 2500,
    poor: 4000,
    core: true,
    hint: 'When the main content appeared',
  },
  {
    key: 'cls',
    short: 'CLS',
    name: 'Cumulative Layout Shift',
    unit: 'score',
    good: 0.1,
    poor: 0.25,
    core: true,
    hint: 'How much the page jumped around while loading',
  },
  {
    key: 'inp_ms',
    short: 'INP',
    name: 'Interaction to Next Paint',
    unit: 'ms',
    good: 200,
    poor: 500,
    core: true,
    hint: 'The slowest reaction to a click or key press',
  },
  {
    key: 'fcp_ms',
    short: 'FCP',
    name: 'First Contentful Paint',
    unit: 'ms',
    good: 1800,
    poor: 3000,
    core: false,
    hint: 'When anything first appeared',
  },
  {
    key: 'ttfb_ms',
    short: 'TTFB',
    name: 'Time to First Byte',
    unit: 'ms',
    good: 800,
    poor: 1800,
    core: false,
    hint: 'How long the server took to start answering',
  },
];

export const rate = (v: VitalDef, value: number): Rating =>
  value <= v.good ? 'good' : value <= v.poor ? 'ok' : 'poor';
export const vitalByKey = (k: string) => VITALS.find((v) => v.key === k);
export const fmtVital = (v: VitalDef, value: number) =>
  v.unit === 'score'
    ? value.toFixed(value < 0.1 ? 3 : 2)
    : value >= 1000
      ? `${(value / 1000).toFixed(2)} s`
      : `${Math.round(value)} ms`;
