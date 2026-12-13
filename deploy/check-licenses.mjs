#!/usr/bin/env node
// Fails when a production dependency of the control plane is under a licence that is not on the allowlist. It reads package-lock.json
// and each installed package's own package.json, so it needs `npm ci` first and nothing else. An SPDX expression such as
// "(MIT OR Apache-2.0)" passes when any one alternative is allowed, and "A AND B" only when both are.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "Unlicense",
]);

/** True when an SPDX expression is satisfied by the allowlist. */
export function allowed(expression, allow = ALLOWED) {
  const text = String(expression).replace(/[()]/g, " ").trim();
  return text
    .split(/\s+OR\s+/i)
    .some((alt) => alt.split(/\s+AND\s+/i).every((id) => allow.has(id.trim())));
}

function licenceOf(pkg) {
  const l = pkg.license ?? pkg.licenses;
  if (Array.isArray(l)) return l.map((x) => x.type ?? x).join(" OR ");
  return typeof l === "object" && l ? l.type : (l ?? "UNKNOWN");
}

export function check(dir, allow = ALLOWED) {
  const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
  const found = {};
  const refused = [];
  for (const [path, info] of Object.entries(lock.packages)) {
    if (!path || info.dev) continue;
    const manifest = join(dir, path, "package.json");
    if (!existsSync(manifest)) continue; // an optional dependency for another platform
    const licence = licenceOf(JSON.parse(readFileSync(manifest, "utf8")));
    found[licence] = (found[licence] ?? 0) + 1;
    if (!allowed(licence, allow))
      refused.push(`${path.replace(/^node_modules\//, "")}: ${licence}`);
  }
  return { found, refused };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { found, refused } = check(process.argv[2] ?? "controlplane");
  console.log("production dependency licences:", found);
  if (refused.length) {
    console.error(`not on the allowlist:\n  ${refused.join("\n  ")}`);
    process.exit(1);
  }
}
