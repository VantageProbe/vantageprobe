import fs from 'node:fs';
import path from 'node:path';
import Ajv, { type ValidateFunction } from 'ajv';

/**
 * The agent/control-plane contract for a result and what may be added to it later (result.schema.json). Checked in observe mode: one that does
 * not match is counted and its first few distinct problems are logged, but it is still handled by the rules in ingest.ts. That shows drift
 * between agent and control plane in production without turning a harmless difference into lost data.
 */
const root = path.resolve(__dirname, '..', '..'); // dist/src -> controlplane/
const schema = JSON.parse(fs.readFileSync(path.join(root, 'result.schema.json'), 'utf8'));
const ajv = new Ajv({ allErrors: false, strict: true });
const isResult = ajv.compile(schema);
const isAddition = ajv.compile({ $ref: `${schema.$id}#/definitions/addition` });

let violations = 0;
const seen = new Set<string>();

export function resultSchema(): unknown {
  return schema;
}

export function resultViolations(): number {
  return violations;
}

/** Returns what is wrong with a body, or null. Counts it, and logs each distinct problem once. */
function check(
  matches: ValidateFunction,
  thing: string,
  body: unknown,
  log: (m: string) => void,
): string | null {
  if (matches(body)) return null;
  violations++;
  const e = matches.errors?.[0];
  const what = e ? `${e.instancePath || '/'} ${e.message ?? 'is wrong'}` : 'does not match';
  if (seen.size < 50 && !seen.has(what)) {
    seen.add(what);
    log(
      `contract: ${thing} from an agent does not match result.schema.json (${what}); it was still handled`,
    );
  }
  return what;
}

export const checkResultShape = (
  body: unknown,
  log: (m: string) => void = console.warn,
): string | null => check(isResult, 'a result', body, log);

export const checkAdditionShape = (
  body: unknown,
  log: (m: string) => void = console.warn,
): string | null => check(isAddition, 'an addition to a result', body, log);
