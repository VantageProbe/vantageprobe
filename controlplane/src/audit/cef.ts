import type { AuditLogRow } from '../dbtypes';

/**
 * An audit event as one line of ArcSight Common Event Format, which Splunk, QRadar, Sentinel, Elastic and most other SIEMs read:
 *   CEF:0|VantageProbe|VantageProbe|<version>|<action>|<what happened>|<severity 0-10>|<key=value extension>
 * In the header `\` and `|` are escaped; in the extension `\`, `=` and line breaks are.
 */
const head = (s: unknown) =>
  String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ');
const ext = (s: unknown) =>
  String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/=/g, '\\=')
    .replace(/\r?\n/g, '\\n')
    .replace(/\r/g, '\\n');

const SEVERITY: Record<string, number> = { success: 3, denied: 6, failed: 7 };

export function cefLine(x: AuditLogRow, version = '1'): string {
  const when = x.ts instanceof Date ? x.ts.getTime() : Date.parse(String(x.ts));
  const pairs: [string, unknown][] = [
    ['rt', Number.isFinite(when) ? when : ''],
    ['suser', x.actor],
    ['cs1Label', 'actorType'],
    ['cs1', x.actor_type],
    ['cs2Label', 'team'],
    ['cs2', x.org_name],
    ['cs3Label', 'resource'],
    ['cs3', [x.resource_type, x.resource_name ?? x.resource_id].filter(Boolean).join(': ')],
    ['outcome', x.outcome],
    ['src', x.ip],
    ['requestMethod', x.method],
    ['request', x.path],
    ['requestClientApplication', x.user_agent],
    ['externalId', x.id],
    ['cs4Label', 'requestId'],
    ['cs4', x.request_id],
  ];
  const extension = pairs
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${ext(v)}`)
    .join(' ');
  const name = `${x.action}${x.resource_name ? ' ' + x.resource_name : ''} (${x.outcome})`;
  return `CEF:0|VantageProbe|VantageProbe|${head(version)}|${head(x.action)}|${head(name)}|${SEVERITY[String(x.outcome)] ?? 3}|${extension}`;
}
