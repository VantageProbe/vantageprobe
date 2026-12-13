// Rough "who serves this request" labels for the waterfall breakdown.
const RULES: Array<[RegExp, string]> = [
  [/(akamai(hd|edge|zed|technologies)?|edgekey|edgesuite|akadns)\.net$/, 'Akamai'],
  [/cloudfront\.net$/, 'Amazon CloudFront'],
  [/amazonaws\.com$/, 'Amazon AWS'],
  [/(fastly(lb)?\.net|fastly\.com)$/, 'Fastly'],
  [/cloudflare\.(com|net)$/, 'Cloudflare'],
  [
    /(googleapis|gstatic|googletagmanager|google-analytics|googlesyndication|doubleclick|googleusercontent|ytimg|youtube)\.(com|net)$|(^|\.)google\.[a-z.]+$/,
    'Google',
  ],
  [
    /(azureedge|azurefd|msecnd|msftauth|microsoftonline|microsoft|office|live)\.(net|com)$/,
    'Microsoft',
  ],
  [/(facebook\.(com|net)|fbcdn\.net)$/, 'Meta'],
  [/(onetrust\.com|cookielaw\.org)$/, 'OneTrust'],
  [/(adobedtm\.com|omtrdc\.net|demdex\.net|adobe\.com)$/, 'Adobe'],
  [/(newrelic\.com|nr-data\.net)$/, 'New Relic'],
  [/(salesforce|force|sfdc)\.com$/, 'Salesforce'],
];

const registrable = (host: string) => host.split('.').slice(-2).join('.');

export function providerFor(domain: string, originHost: string | null): string {
  const d = domain.toLowerCase();
  for (const [re, name] of RULES) if (re.test(d)) return name;
  if (originHost && registrable(d) === registrable(originHost.toLowerCase())) return 'Origin';
  return 'Other third party';
}
