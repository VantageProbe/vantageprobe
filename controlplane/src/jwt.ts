import { createPublicKey, verify, type KeyObject } from 'node:crypto';

type JsonWebKey = Record<string, unknown> & { kty?: string };

/** Verifies an ID token's signature against the provider's published keys (JWKS). Only asymmetric algorithms are accepted: never "none", never HMAC. */
const ALGS: Record<string, { hash: string; ec?: boolean }> = {
  RS256: { hash: 'sha256' },
  RS384: { hash: 'sha384' },
  RS512: { hash: 'sha512' },
  ES256: { hash: 'sha256', ec: true },
  ES384: { hash: 'sha384', ec: true },
};

export interface Jwks {
  keys: (JsonWebKey & { kid?: string; use?: string; alg?: string })[];
}
const b64 = (s: string) => Buffer.from(s, 'base64url');

export function parseJwt(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signed: string;
  sig: Buffer;
} {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  try {
    return {
      header: JSON.parse(b64(parts[0]).toString('utf8')),
      payload: JSON.parse(b64(parts[1]).toString('utf8')),
      signed: `${parts[0]}.${parts[1]}`,
      sig: b64(parts[2]),
    };
  } catch {
    throw new Error('malformed JWT');
  }
}

export function verifyJwt(
  token: string,
  jwks: Jwks,
): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const { header, payload, signed, sig } = parseJwt(token);
  const alg = String(header.alg ?? '');
  const spec = ALGS[alg];
  if (!spec) throw new Error(`unsupported signing algorithm "${alg}"`);
  const kid = header.kid === undefined ? undefined : String(header.kid);
  const candidates = jwks.keys.filter(
    (k) =>
      (k.use === undefined || k.use === 'sig') &&
      (kid === undefined || k.kid === kid) &&
      (k.alg === undefined || k.alg === alg) &&
      (spec.ec ? k.kty === 'EC' : k.kty === 'RSA'),
  );
  if (!candidates.length) throw new Error('no matching signing key');
  for (const k of candidates) {
    let key: KeyObject;
    try {
      key = createPublicKey({ key: k as never, format: 'jwk' });
    } catch {
      continue;
    }
    if (
      verify(
        spec.hash,
        Buffer.from(signed),
        spec.ec ? { key, dsaEncoding: 'ieee-p1363' } : key,
        sig,
      )
    )
      return { header, payload };
  }
  throw new Error('bad signature');
}
