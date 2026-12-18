import type { Config } from './config';

const HEX64 = /^[0-9a-fA-F]{64}$/;

/**
 * Unwrap the master secrets key with a HashiCorp Vault / OpenBao transit key, once at start-up.
 * The wrapped value is useless without the transit key, so a leaked environment or backup does not leak the key.
 * Fails closed: if Vault cannot be reached or returns something that is not a key, the process does not start.
 * The plaintext may be 32 raw bytes (base64) or the 64-character hex text.
 */
export async function resolveSecretsKey(
  cfg: Config,
  fetchImpl: typeof fetch = fetch,
): Promise<{ used: boolean }> {
  if (!cfg.secretsKeyWrapped) return { used: false };
  const base = cfg.kmsUrl.replace(/\/+$/, '');
  const url = `${base}/v1/${cfg.kmsMount.replace(/^\/+|\/+$/g, '')}/decrypt/${encodeURIComponent(cfg.kmsKey)}`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-vault-token': cfg.kmsToken,
  };
  if (cfg.kmsNamespace) headers['x-vault-namespace'] = cfg.kmsNamespace;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ciphertext: cfg.secretsKeyWrapped }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new Error(
      `could not reach the key service at ${base} to unwrap SECRETS_KEY_WRAPPED: ${(e as Error).message}`,
    );
  }
  if (!res.ok)
    throw new Error(
      `the key service refused to unwrap SECRETS_KEY_WRAPPED (HTTP ${res.status}); check the token, the key name and that the token may decrypt with it`,
    );
  let b64: unknown;
  try {
    b64 = ((await res.json()) as { data?: { plaintext?: unknown } }).data?.plaintext;
  } catch {
    b64 = undefined;
  }
  if (typeof b64 !== 'string') throw new Error('the key service answered without a plaintext');
  const raw = Buffer.from(b64, 'base64');
  const asText = raw.toString('utf8').trim();
  const hex =
    raw.length === 32 ? raw.toString('hex') : HEX64.test(asText) ? asText.toLowerCase() : '';
  if (!hex) throw new Error('the unwrapped secrets key is not 32 bytes (or 64 hex characters)');
  cfg.secretsKey = hex;
  return { used: true };
}
