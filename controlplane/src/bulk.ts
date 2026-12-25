/** The column types rows are written with in bulk. */
export type ColumnType =
  | 'text'
  | 'int2'
  | 'int4'
  | 'int8'
  | 'float4'
  | 'float8'
  | 'numeric'
  | 'bool'
  | 'uuid'
  | 'timestamptz'
  | 'jsonb';

/** A table's columns and their types, in any order. */
export type Columns = Record<string, ColumnType>;
/** One row for them: every column has to be given, null included. */
export type RowOf<C extends Columns> = Record<keyof C, unknown>;

/** The first n characters of a text, never half of a character that takes two (an emoji). */
export function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}

/**
 * JSON as jsonb can keep it. It has no NUL character and no half of a surrogate pair, both of which JSON.stringify writes as an escape:
 * they become the replacement character, as they do in a text column.
 */
export function jsonText(v: unknown): string {
  const s = JSON.stringify(v);
  return /\\u(?:0000|d[89a-f])/.test(s)
    ? s.replace(/\\\\|\\u(?:0000|d[89a-f][0-9a-f]{2})/g, (m) => (m === '\\\\' ? m : '\\ufffd'))
    : s;
}

const whole =
  (lo: number, hi: number) =>
  (v: unknown): unknown =>
    typeof v !== 'number' ? v : Number.isNaN(v) ? null : Math.min(hi, Math.max(lo, Math.round(v)));

/**
 * Makes a value one its column can hold. Rows of many senders are written by one statement, so a number too large for its column or a
 * character Postgres cannot store must not fail it for everyone: numbers are held at the limits, what is no number becomes null.
 */
const FIT: Partial<Record<ColumnType, (v: unknown) => unknown>> = {
  text: (v) => (typeof v === 'string' && v.includes('\0') ? v.replaceAll('\0', '\ufffd') : v),
  int2: whole(-32_768, 32_767),
  int4: whole(-2_147_483_648, 2_147_483_647),
  float4: (v) => {
    if (typeof v !== 'number') return v;
    const f = Math.fround(v);
    if (Number.isNaN(f)) return null;
    // past the largest or below the smallest number a float4 has, Postgres refuses the text of it
    if (!Number.isFinite(f)) return Math.sign(f) * 3.4e38;
    return f === 0 ? 0 : v;
  },
  float8: (v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v),
  numeric: (v) => (typeof v === 'number' && !Number.isFinite(v) ? null : v),
  jsonb: (v) => (v === null || v === undefined || typeof v === 'string' ? v : jsonText(v)),
};

/** The rows column by column, every value made to fit: one array parameter for each column, which unnest() turns back into rows. */
export const inColumns = <C extends Columns>(columns: C, rows: RowOf<C>[]): unknown[][] =>
  Object.keys(columns).map((c) => {
    const fit = FIT[columns[c]];
    return rows.map((r) => (fit ? fit(r[c]) : r[c]) ?? null);
  });

/**
 * Inserts many rows with one statement: each column goes as one array parameter and unnest() turns them back into rows, so the cost is one
 * round trip however many rows there are (and the parameter count never reaches Postgres' limit). A jsonb column takes a value or its text.
 */
export async function bulkInsert<C extends Columns>(
  client: { query(sql: string, params: unknown[]): Promise<unknown> },
  table: string,
  columns: C,
  rows: RowOf<C>[],
): Promise<void> {
  if (!rows.length) return;
  const names = Object.keys(columns);
  await client.query(
    `INSERT INTO ${table} (${names.join(', ')}) SELECT * FROM unnest(${names.map((c, i) => `$${i + 1}::${columns[c]}[]`).join(', ')})`,
    inColumns(columns, rows),
  );
}
