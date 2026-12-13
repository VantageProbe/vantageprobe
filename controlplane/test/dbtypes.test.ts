import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeApp, type TestCtx } from './helpers';

// src/dbtypes.ts is generated from the migrations (deploy/gen-dbtypes.mjs). When a migration adds, renames or drops a column and the file
// is not regenerated, the row types the pages are checked against would describe a table that no longer exists.
const pascal = (s: string) =>
  s
    .split('_')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
const singular = (s: string) =>
  s.endsWith('ies')
    ? `${s.slice(0, -3)}y`
    : s.endsWith('ses')
      ? s.slice(0, -2)
      : s.endsWith('s') && !s.endsWith('ss')
        ? s.slice(0, -1)
        : s;

describe('the generated row types', () => {
  let ctx: TestCtx;
  before(async () => {
    ctx = await makeApp();
  });
  after(async () => {
    await ctx.close();
  });

  it('describe every table and column the migrations create', async () => {
    const file = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'dbtypes.ts'), 'utf8');
    const { rows } = await ctx.db.query(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
         AND NOT EXISTS (SELECT 1 FROM pg_class pc WHERE pc.relname = c.table_name AND pc.relispartition) AND c.table_name NOT IN ('migrations', 'schema_migrations')
       ORDER BY c.table_name, c.ordinal_position`,
    );
    assert.ok(rows.length > 200, `only ${rows.length} columns found`);
    const missing: string[] = [];
    for (const r of rows) {
      const name = `${pascal(singular(r.table_name))}Row`;
      const block = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(file);
      if (!block) missing.push(`${r.table_name}: no ${name}`);
      else if (!new RegExp(`^ {2}"?${r.column_name}"?: `, 'm').test(block[1]))
        missing.push(`${r.table_name}.${r.column_name}`);
    }
    assert.deepEqual(missing, [], `run deploy/gen-dbtypes.mjs: ${missing.slice(0, 10).join(', ')}`);
  });
});
