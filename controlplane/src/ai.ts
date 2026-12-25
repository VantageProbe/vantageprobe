import type { Db } from './db';
import type { Config } from './config';
import { checkDestination, outboundFetch, type FetchLike } from './destinations';
import { loadSecretValues, unavailableSecrets } from './secrets';
import type { WfFetch } from './workflows';

/**
 * The connection to a language model. It speaks the common chat-completions format, so any service or local server that offers it works:
 * the admin gives an address, a model name and the name of a team secret that holds the key. It is off until it is switched on, since what
 * goes to the model (the details of a failure, a question about the checks) leaves the installation.
 */
export interface AiSettings {
  enabled: boolean;
  endpoint: string;
  model: string;
  key_secret: string;
  assistant: boolean;
}

export class AiError extends Error {}

export interface AiDeps {
  db: Db;
  cfg: Config;
  fetch?: FetchLike;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export const LIMITS = { prompt: 12_000, answer: 4_000, perMinute: 30, timeoutMs: 60_000 };

export async function getSettings(db: Db, org: string): Promise<AiSettings> {
  const r = (
    await db.query(
      'SELECT enabled, endpoint, model, key_secret, assistant FROM ai_settings WHERE org_id = $1',
      [org],
    )
  ).rows[0];
  return r ?? { enabled: false, endpoint: '', model: '', key_secret: '', assistant: true };
}

/** What is wrong with these settings, or null. The address must be a plain http(s) address, the key a secret name. */
export function checkSettings(s: {
  endpoint: string;
  model: string;
  key_secret: string;
}): string | null {
  try {
    const u = new URL(s.endpoint);
    if (!/^https?:$/.test(u.protocol)) return 'The address must start with http:// or https://.';
    if (u.username || u.password || u.search || u.hash)
      return 'The address must not carry a password or a query; the key goes in a secret.';
  } catch {
    return 'The address is not a web address.';
  }
  if (!s.model.trim() || s.model.length > 120) return 'Name the model.';
  if (s.key_secret && !/^[A-Z][A-Z0-9_]{0,63}$/.test(s.key_secret))
    return 'The key is the name of a team secret: capital letters, digits and _.';
  return null;
}

/** Hides what looks like a credential before text is sent to a model: bearer tokens, API keys, JWTs, key=value pairs, long hex strings. */
export function redact(text: string): string {
  return text
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [hidden]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[hidden token]')
    .replace(/\b(sk|pk|rk|xox[abp]|ghp|gho|glpat|AKIA)[-_A-Za-z0-9]{12,}/g, '[hidden key]')
    .replace(
      /\b(password|passwd|secret|token|api[_-]?key|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]{3,}/gi,
      '$1$2[hidden]',
    )
    .replace(/\b[0-9a-f]{32,}\b/gi, '[hidden]');
}

const recent = new Map<string, number[]>();
const underLimit = (org: string): boolean => {
  const now = Date.now();
  const list = (recent.get(org) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= LIMITS.perMinute) {
    recent.set(org, list);
    return false;
  }
  list.push(now);
  recent.set(org, list);
  return true;
};
export const resetRateLimit = (): void => recent.clear();

/** One call to the model. Returns its message (text, or the tools it wants to use). */
export async function chat(
  deps: AiDeps,
  org: string,
  messages: ChatMessage[],
  tools?: ToolDef[],
): Promise<ChatMessage> {
  const s = await getSettings(deps.db, org);
  if (!s.enabled)
    throw new AiError(
      'The model connection is off. An admin can turn it on under Settings → Model connection.',
    );
  const bad = checkSettings(s);
  if (bad) throw new AiError(`The model connection is not set up: ${bad}`);
  if (!underLimit(org))
    throw new AiError(`Too many requests to the model: at most ${LIMITS.perMinute} a minute.`);
  const url = `${s.endpoint.replace(/\/+$/, '')}/chat/completions`;
  const dest = await checkDestination(url, deps.cfg.webhookBlockPrivate);
  if (!dest.ok) throw new AiError(dest.reason ?? 'that address is not allowed');
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (s.key_secret) {
    const { values, missing, external } = await loadSecretValues(deps.db, deps.cfg, org, [
      s.key_secret,
    ]);
    if (missing.length)
      throw new AiError(
        `The key cannot be read: ${unavailableSecrets(missing, external)} (the secret that holds the key).`,
      );
    headers.authorization = `Bearer ${values.get(s.key_secret)}`;
  }
  const body = JSON.stringify({
    model: s.model,
    messages: messages.map((m) =>
      typeof m.content === 'string' ? { ...m, content: redact(m.content) } : m,
    ),
    max_tokens: 1024,
    temperature: 0.2,
    ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), LIMITS.timeoutMs);
  try {
    const res = await ((deps.fetch ?? outboundFetch) as unknown as WfFetch)(url, {
      method: 'POST',
      headers,
      body,
      signal: ctl.signal,
    });
    const raw = await res.text();
    if (!res.ok)
      throw new AiError(
        `The model answered HTTP ${res.status}${raw ? `: ${raw.slice(0, 200)}` : ''}`,
      );
    let j: { choices?: { message?: ChatMessage }[] };
    try {
      j = JSON.parse(raw);
    } catch {
      throw new AiError(
        'The model answered with something that is not JSON. Is the address the one for chat completions (…/v1)?',
      );
    }
    const m = j.choices?.[0]?.message;
    if (!m) throw new AiError('The model sent no answer.');
    return m;
  } catch (e) {
    if (e instanceof AiError) throw e;
    throw new AiError(
      ctl.signal.aborted
        ? `The model did not answer in ${LIMITS.timeoutMs / 1000} s.`
        : `Could not reach the model: ${(e as Error).message}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

/** A single question and its answer as text. */
export async function ask(
  deps: AiDeps,
  org: string,
  prompt: string,
  system?: string,
): Promise<string> {
  const m = await chat(deps, org, [
    ...(system ? [{ role: 'system' as const, content: system.slice(0, LIMITS.prompt) }] : []),
    { role: 'user', content: prompt.slice(0, LIMITS.prompt) },
  ]);
  return (m.content ?? '').trim().slice(0, LIMITS.answer);
}
