import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** RFC 6238 time-based one-time passwords (SHA-1, 6 digits, 30 s), as every authenticator app expects. */
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const newSecret = (): string => base32(randomBytes(20));

export function base32(buf: Buffer): string {
  let bits = 0,
    value = 0,
    out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function unbase32(s: string): Buffer {
  let bits = 0,
    value = 0;
  const out: number[] = [];
  for (const c of s.replace(/[\s=-]/g, '').toUpperCase()) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error('bad base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const stepOf = (ms = Date.now()): number => Math.floor(ms / 30000);

export function codeAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', unbase32(secret)).update(msg).digest();
  const o = h[19] & 15;
  return String(
    (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000,
  ).padStart(6, '0');
}

/** The step a code matches within one step either side of now (clock drift), or null. */
export function matchStep(secret: string, code: string, now = Date.now()): number | null {
  const c = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const s = stepOf(now);
  for (const step of [s, s - 1, s + 1]) {
    const want = codeAt(secret, step);
    if (timingSafeEqual(Buffer.from(want), Buffer.from(c))) return step;
  }
  return null;
}

export const otpauthUri = (secret: string, account: string, issuer: string): string =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

/** Eight single-use codes like "k3f9-x2mq", shown once. */
export const recoveryCodes = (): string[] =>
  Array.from({ length: 8 }, () => {
    const s = randomBytes(8).toString('hex').slice(0, 8);
    return `${s.slice(0, 4)}-${s.slice(4)}`;
  });
export const normaliseRecovery = (s: string): string => s.trim().toLowerCase().replace(/\s/g, '');
