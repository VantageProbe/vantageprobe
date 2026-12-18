import fs from 'node:fs';
import path from 'node:path';
import Ajv from 'ajv';

/**
 * The agent/control-plane contract for a result (result.schema.json). Checked in observe mode: a result that does not match is counted
 * and its first few distinct problems are logged, but it is still handled by the rules in ingest.ts. That shows drift between agent and
 * control plane in production without turning a harmless difference into lost data.
 */
const root = path.resolve(__dirname, '..', '..'); // dist/src -> controlplane/
const schema = JSON.parse(fs.readFileSync(path.join(root, 'result.schema.json'), 'utf8'));
const validate = new Ajv({ allErrors: false, strict: true }).compile(schema);

let violations = 0;
const seen = new Set<string>();

export function resultSchema(): unknown {
  return schema;
}

export function resultViolations(): number {
  return violations;
}

/** Returns what is wrong with a result body, or null. Counts it, and logs each distinct problem once. */
export function checkResultShape(
  body: unknown,
  log: (m: string) => void = console.warn,
): string | null {
  if (validate(body)) return null;
  violations++;
  const e = validate.errors?.[0];
  const what = e ? `${e.instancePath || '/'} ${e.message ?? 'is wrong'}` : 'does not match';
  if (seen.size < 50 && !seen.has(what)) {
    seen.add(what);
    log(
      `contract: a result from an agent does not match result.schema.json (${what}); it was still handled`,
    );
  }
  return what;
}
