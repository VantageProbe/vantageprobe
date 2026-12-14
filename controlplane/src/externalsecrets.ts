/**
 * Secrets kept outside VantageProbe. A secret names a provider and a reference; the agent fetches the
 * value when a run needs it, with credentials it holds itself. A reference names a secret, never a
 * server, so the checks here are about its shape only.
 */
export interface ProviderSpec {
  id: string;
  label: string;
  /** reference fields: required first, then optional */
  required: string[];
  optional: string[];
  /** a hint for the form */
  hint: string;
}

export const PROVIDERS: ProviderSpec[] = [
  {
    id: 'file',
    label: 'File on the agent',
    required: ['path'],
    optional: ['json_key'],
    hint: 'A file in the secrets directory of the agent (/run/secrets by default)',
  },
  {
    id: 'env',
    label: "Agent's environment",
    required: ['variable'],
    optional: ['json_key'],
    hint: 'Reads VANTAGEPROBE_EXT_<variable> on the agent',
  },
  {
    id: 'vault',
    label: 'HashiCorp Vault',
    required: ['path'],
    optional: ['mount', 'field', 'kv_version', 'version'],
    hint: 'Path in a KV engine, e.g. app/db with field password',
  },
  {
    id: 'conjur',
    label: 'CyberArk Conjur',
    required: ['variable_id'],
    optional: [],
    hint: 'The variable id, e.g. prod/db/password',
  },
  {
    id: 'cyberark_ccp',
    label: 'CyberArk Central Credential Provider',
    required: ['app_id', 'safe', 'object'],
    optional: ['folder', 'field'],
    hint: 'Application id, safe and account object name',
  },
  {
    id: 'aws',
    label: 'AWS Secrets Manager',
    required: ['secret_id'],
    optional: ['region', 'json_key', 'version_stage', 'version_id'],
    hint: 'Secret name or ARN',
  },
  {
    id: 'azure',
    label: 'Azure Key Vault',
    required: ['vault', 'name'],
    optional: ['version', 'json_key'],
    hint: 'Vault name (not a URL) and secret name',
  },
  {
    id: 'gcp',
    label: 'Google Secret Manager',
    required: ['project', 'secret'],
    optional: ['version', 'json_key'],
    hint: 'Project id and secret name; the version defaults to latest',
  },
];

export class SecretReferenceError extends Error {}

/** Checks a reference's shape for its provider and returns it cleaned. */
export function cleanReference(provider: string, input: unknown): Record<string, string | number> {
  const spec = PROVIDERS.find((p) => p.id === provider);
  if (!spec) throw new SecretReferenceError(`Unknown provider "${provider}".`);
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new SecretReferenceError('The reference must be an object.');
  const given = input as Record<string, unknown>;
  const allowed = new Set([...spec.required, ...spec.optional]);
  for (const k of Object.keys(given))
    if (!allowed.has(k) && given[k] !== '' && given[k] != null)
      throw new SecretReferenceError(`${spec.label} has no reference field "${k}".`);
  const out: Record<string, string | number> = {};
  for (const k of allowed) {
    const v = given[k];
    if (v === undefined || v === null || v === '') continue;
    if (k === 'kv_version') {
      if (Number(v) !== 1 && Number(v) !== 2)
        throw new SecretReferenceError('kv_version must be 1 or 2.');
      out[k] = Number(v);
      continue;
    }
    if (typeof v !== 'string') throw new SecretReferenceError(`${k} must be text.`);
    const t = v.trim();
    if (t.length > 512) throw new SecretReferenceError(`${k} is too long.`);
    if ([...t].some((ch) => ch.charCodeAt(0) < 32))
      throw new SecretReferenceError(`${k} has control characters.`);
    out[k] = t;
  }
  for (const k of spec.required)
    if (out[k] === undefined) throw new SecretReferenceError(`${spec.label} needs "${k}".`);
  if (provider === 'vault' || provider === 'file' || provider === 'conjur') {
    const p = String(out.path ?? out.variable_id);
    if (p.includes('..') || p.startsWith('/'))
      throw new SecretReferenceError('The path must be relative and must not contain "..".');
  }
  return out;
}

/** What a list shows for a reference: enough to recognise it, nothing that reads like a credential. */
export function describeReference(provider: string, ref: Record<string, unknown>): string {
  const r = (k: string) => (ref[k] === undefined ? '' : String(ref[k]));
  switch (provider) {
    case 'file':
      return r('path');
    case 'env':
      return `VANTAGEPROBE_EXT_${r('variable').toUpperCase()}`;
    case 'vault':
      return `${r('mount') || 'secret'}/${r('path')}${r('field') ? ` #${r('field')}` : ''}`;
    case 'conjur':
      return r('variable_id');
    case 'cyberark_ccp':
      return `${r('safe')} / ${r('object')}`;
    case 'aws':
      return r('secret_id');
    case 'azure':
      return `${r('vault')} / ${r('name')}`;
    case 'gcp':
      return `${r('project')} / ${r('secret')}`;
  }
  return '';
}
