// The network paths and the page-load waterfall the demo checks report.
import type { Hop } from '../netpath';
import { jitter, rnd } from './random';
import { ISP, SITES } from './world';

export function pathFor(
  agent: string,
  target: string,
  variant: 'normal' | 'alt',
  lossAt?: { hop: number; pct: number; destLoss?: number; persist?: boolean },
): Hop[] {
  const lat = SITES.find((s) => s.name === agent)!.lat;
  const mk = (n: number, ip: string | null, isp: string | null, ms: number, loss = 0): Hop => {
    const info = isp ? ISP[isp] : null;
    return {
      hop: n,
      ip,
      loss_pct: loss,
      sent: 10,
      last_ms: ms,
      avg_ms: ms * (1 + rnd() * 0.08),
      best_ms: ms * 0.9,
      worst_ms: ms * (1.2 + rnd() * 0.4),
      stdev_ms: ms * 0.06,
      asn: info?.asn ?? null,
      org: info ? info.org : ip && /^(10|192\.168)\./.test(ip) ? 'private' : null,
      rdns: info?.rdns || null,
    };
  };
  const base = (k: number) => Math.round(k * lat * 10) / 10;
  const hops: Hop[] = [mk(1, '10.20.0.1', null, 0.8), mk(2, '10.20.255.2', null, 1.2)];
  const first = variant === 'alt' ? 'cogent' : 'att';
  const ips: Record<string, string> = {
    att: '12.122.28.5',
    cogent: '38.104.84.1',
    lumen: '4.69.200.14',
    akamai: '203.0.113.89',
    msft: '198.51.100.14',
    telia: '62.115.140.6',
  };
  hops.push(mk(3, '68.87.100.1', first, base(9)));
  const L = (n: number) =>
    lossAt && (lossAt.hop === n || (lossAt.persist && n > lossAt.hop))
      ? Math.round(lossAt.pct * (0.85 + rnd() * 0.3))
      : 0;
  hops.push(mk(4, ips[first], first, base(11), L(4)));
  if (target === '198.51.100.14') {
    hops.push(mk(5, null, null, 0, 100));
    hops.push(mk(6, '104.44.20.1', 'msft', base(17), L(6)));
    hops.push(mk(7, '198.51.100.14', 'msft', base(18), lossAt?.destLoss ?? 0));
  } else {
    hops.push(mk(5, '4.69.200.14', 'lumen', base(14), L(5)));
    hops.push(mk(6, '203.0.113.89', 'akamai', base(19), lossAt?.destLoss ?? 0));
  }
  return hops;
}

// Requests for one checkout run, shaped like a real storefront: origin, CDN, tag managers, consent,
// analytics.
export function waterfall(slow: number): any[] {
  const hosts: Array<[string, string, string, number, number]> = [
    ['shop.example.com', '/product/sku-1042', 'document', 380, 61000],
    ['shop.example.com', '/_next/static/chunks/main.js', 'script', 260, 210000],
    ['shop.example.com', '/_next/static/css/app.css', 'stylesheet', 140, 48000],
    ['cdn.shop.example.com', '/img/sku-1042.jpg', 'image', 220, 96000],
    ['cdn.shop.example.com', '/img/brand-hero.webp', 'image', 310, 140000],
    ['shop.example.com', '/api/pricing/sku-1042', 'fetch', 640, 3200],
    ['shop.example.com', '/api/availability/sku-1042', 'fetch', 520, 2100],
    ['cdn.cookielaw.org', '/scripttemplates/otSDKStub.js', 'script', 120, 18000],
    ['www.googletagmanager.com', '/gtm.js', 'script', 160, 112000],
    ['assets.adobedtm.com', '/launch-EN1.min.js', 'script', 230, 79000],
    ['dpm.demdex.net', '/id', 'xhr', 190, 900],
    ['js-agent.newrelic.com', '/nr-spa.min.js', 'script', 110, 61000],
    ['shop.example.com', '/api/cart/items', 'fetch', 480, 1500],
    ['shop.example.com', '/cart', 'document', 410, 54000],
    ['shop.example.com', '/api/cart/summary', 'fetch', Math.round(900 * slow), 2600],
    ['fonts.gstatic.com', '/s/inter/v13/inter.woff2', 'font', 90, 24000],
  ];
  let t = 0;
  return hosts.map(([h, p, type, total, bytes], i) => {
    const start = t + (i % 4 === 0 ? 40 : 10);
    t = start + (i % 3 === 0 ? 120 : 30);
    const dns = i < 12 && type !== 'fetch' ? jitter(18, 0.5) : 0;
    const conn = dns ? jitter(22, 0.4) : 0;
    const ssl = conn ? jitter(28, 0.4) : 0;
    const recv = Math.min(total, Math.round(bytes / 1800));
    const wait = Math.max(5, total - dns - conn - ssl - recv);
    return {
      step: i < 8 ? '0030 Open product page' : i < 13 ? '0050 Add to cart' : '0080 Review cart',
      url: `https://${h}${p}`,
      method: 'GET',
      status: 200,
      resourceType: type,
      startMs: start,
      dnsMs: dns,
      connectMs: conn,
      sslMs: ssl,
      waitMs: wait,
      receiveMs: recv,
      totalMs: total,
      bytes,
    };
  });
}
