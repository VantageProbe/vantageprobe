// The demo's world: the sites agents run from, the checks that run, and the networks a path crosses.
export const SITES = [
  {
    name: 'chicago-hq',
    site: 'Chicago HQ',
    lat: 1.0,
    geo: { lat: 41.88, lon: -87.63, label: 'Chicago HQ', source: 'declared' },
  },
  {
    name: 'dallas-dc',
    site: 'Dallas DC',
    lat: 1.15,
    geo: {
      lat: 32.78,
      lon: -96.8,
      label: 'Dallas',
      source: 'detected',
      provider: 'gcp',
      region: 'us-south1',
    },
  },
  {
    name: 'raleigh-dc',
    site: 'Raleigh DC',
    lat: 1.1,
    geo: { lat: 35.78, lon: -78.64, label: 'Raleigh DC', source: 'declared' },
  },
  {
    name: 'singapore-hub',
    site: 'Singapore',
    lat: 2.3,
    geo: {
      lat: 1.35,
      lon: 103.82,
      label: 'Singapore',
      source: 'detected',
      provider: 'aws',
      region: 'ap-southeast-1',
    },
  },
];

export type CheckDef = {
  slug: string;
  name: string;
  type: string;
  target: string;
  every: number;
  config: any;
  base: number;
  group?: string;
};
export const CHECKS: CheckDef[] = [
  {
    slug: 'shop-checkout',
    name: 'Shop checkout (demo)',
    type: 'browser',
    target: 'https://shop.example.com',
    every: 15,
    config: {
      spec: 'checkout-flow.spec.ts',
      retries: 1,
      retry_delay_seconds: 10,
      degraded_ms: 24000,
    },
    base: 14500,
    group: 'Storefront',
  },
  {
    slug: 'shop-home',
    name: 'Shop storefront (demo)',
    type: 'http',
    target: 'https://shop.example.com/en/store',
    every: 5,
    config: { expect_status: 200, degraded_ms: 900 },
    base: 420,
    group: 'Storefront',
  },
  {
    slug: 'pricing-api',
    name: 'Pricing API (demo)',
    type: 'http',
    target: 'https://api.pricing.example.com/v2/health',
    every: 5,
    config: {
      expect_status: 200,
      body_contains: 'ok',
      retries: 2,
      retry_delay_seconds: 5,
      degraded_ms: 500,
      assertions_text:
        'status = 200\ntime < 800\nheader content-type contains json\njson $.status = healthy',
      assertions: [
        { kind: 'status', op: '=', value: '200' },
        { kind: 'time', op: '<', value: '800' },
        { kind: 'header', name: 'content-type', op: 'contains', value: 'json' },
        { kind: 'json', name: '$.status', op: '=', value: 'healthy' },
      ],
    },
    base: 190,
    group: 'ERP',
  },
  {
    slug: 'sso-login',
    name: 'Employee SSO login page (demo)',
    type: 'http',
    target: 'https://login.example.com/',
    every: 10,
    config: { expect_status: 200 },
    base: 310,
  },
  {
    slug: 'shop-dns',
    name: 'DNS shop.example.com (demo)',
    type: 'dns',
    target: 'shop.example.com',
    every: 5,
    config: { record_type: 'A', servers: '8.8.8.8, 1.1.1.1, 9.9.9.9' },
    base: 24,
    group: 'Storefront',
  },
  {
    slug: 'erp-gateway',
    name: 'ERP gateway port (demo)',
    type: 'tcp',
    target: 'erp-gw.example.com:443',
    every: 5,
    config: {},
    base: 38,
    group: 'ERP',
  },
  {
    slug: 'cert-shop',
    name: 'TLS certificate shop.example.com (demo)',
    type: 'ssl',
    target: 'shop.example.com',
    every: 60,
    config: { warn_days: 21 },
    base: 85,
    group: 'Storefront',
  },
  {
    slug: 'bgp-shop',
    name: 'BGP prefix 203.0.113.0/24 (demo)',
    type: 'bgp',
    target: '203.0.113.0/24',
    every: 15,
    config: { expected_asn: '20940', min_visibility: 80 },
    base: 900,
    group: 'Network',
  },
  {
    slug: 'path-shop',
    name: 'Path to shop.example.com (demo)',
    type: 'traceroute',
    target: 'shop.example.com',
    every: 10,
    config: { protocol: 'tcp', port: 443, flows: 4, mtu: true, cycles: 10, loss_threshold: 20 },
    base: 22,
    group: 'Network',
  },
  {
    slug: 'path-saas',
    name: 'Path to the office suite (demo)',
    type: 'traceroute',
    target: '198.51.100.14',
    every: 10,
    config: { protocol: 'icmp', cycles: 10, loss_threshold: 20 },
    base: 18,
  },
];

export const ISP: Record<string, { asn: number; org: string; rdns: string }> = {
  att: { asn: 7018, org: 'ATT-INTERNET4, US', rdns: 'cr2.dlstx.ip.att.net' },
  lumen: { asn: 3356, org: 'LEVEL3, US', rdns: 'ae-2-3601.ear2.Dallas1.Level3.net' },
  msft: { asn: 8075, org: 'MICROSOFT-CORP-MSN-AS-BLOCK, US', rdns: '' },
  shop: { asn: 64510, org: 'EXAMPLE-RETAIL, US', rdns: 'edge1.chicago.example.net' },
  akamai: {
    asn: 20940,
    org: 'AKAMAI-ASN1, EU',
    rdns: 'a23-45-67-89.deploy.static.akamaitechnologies.com',
  },
  telia: { asn: 1299, org: 'TWELVE99, SE', rdns: 'sjo-b21-link.ip.twelve99.net' },
  cogent: { asn: 174, org: 'COGENT-174, US', rdns: 'be3045.ccr41.dfw03.atlas.cogentco.com' },
};
