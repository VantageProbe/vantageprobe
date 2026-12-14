/** Sign-in pages of identity providers: an address that redirects to one of them is answered by the provider, not by the site. */
const PROVIDERS: [RegExp, string][] = [
  [/^login\.(microsoftonline|windows|live)\.(com|net)$/, 'Microsoft'],
  [/^accounts\.google\.com$/, 'Google'],
  [/(^|\.)okta(preview)?\.com$/, 'Okta'],
  [/(^|\.)auth0\.com$/, 'Auth0'],
  [/(^|\.)onelogin\.com$/, 'OneLogin'],
  [/^auth\.pingone\.(com|eu|asia)$/, 'PingOne'],
  [/^signin\.aws\.amazon\.com$/, 'AWS'],
];

export interface SignInRedirect {
  provider: string;
  host: string;
  /** The very first redirect went there: the site sends everyone to sign in at once. */
  immediately: boolean;
}

const hostOf = (u: unknown): string => {
  try {
    return new URL(String(u)).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/** Whether a run was sent to an identity provider's sign-in page, from the redirects it followed and the address it ended on. */
export function signInRedirect(
  hops: { to?: unknown }[] | undefined,
  finalUrl?: unknown,
): SignInRedirect | null {
  const targets = [
    ...(Array.isArray(hops) ? hops.map((h) => hostOf(h?.to)) : []),
    hostOf(finalUrl),
  ];
  for (const [i, host] of targets.entries()) {
    const hit = PROVIDERS.find(([re]) => re.test(host));
    if (hit) return { provider: hit[1], host, immediately: i === 0 };
  }
  return null;
}
