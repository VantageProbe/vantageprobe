/**
 * A short owner name for a path: registry names like "GOOGLE - Google LLC" or "AKAMAI-ASN1 - Akamai International B.V., NL" become
 * "Google" and "Akamai International". The full registry name belongs in a tooltip.
 */
const LEGAL =
  /[\s,]+(?:L\.?L\.?C\.?|Inc\.?|Incorporated|Ltd\.?|Limited|Corp\.?|Corporation|GmbH|B\.?V\.?|N\.?V\.?|S\.?A\.?|AG|AB|A\/S|Oy|PLC|Co\.?|Company)$/i;
const HANDLE = /^[A-Z0-9][A-Z0-9_.-]*$/;

export function shortOwner(org: string | null | undefined, max = 22): string {
  const whole = String(org ?? '').trim();
  if (!whole) return '';
  let name = whole.replace(/,\s*[A-Z]{2}$/, ''); // ", US"
  const dash = name.indexOf(' - ');
  // "HANDLE - Company": the handle is the registry's key, the company is what people know
  if (dash > 0 && HANDLE.test(name.slice(0, dash).trim())) name = name.slice(dash + 3).trim();
  for (let prev = ''; prev !== name; ) {
    prev = name;
    name = name.replace(LEGAL, '').trim();
  }
  name = name.replace(/[\s,.-]+$/, '').trim() || whole;
  return name.length > max ? name.slice(0, max - 1) + '…' : name;
}
