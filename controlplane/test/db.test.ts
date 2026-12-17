import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { connect, migrate } from '../src/db';
import { TEST_DB } from './helpers';

describe('database pool', () => {
  it('survives Postgres dropping an idle connection', async () => {
    const pool = connect(TEST_DB);
    const admin = new Pool({ connectionString: TEST_DB, max: 1 });
    const errors = console.error;
    const logged: string[] = [];
    console.error = (...a: unknown[]) => {
      logged.push(a.join(' '));
    };
    try {
      const pid = (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid; // that client is now idle in the pool
      await admin.query('SELECT pg_terminate_backend($1)', [pid]); // what a Postgres restart does to it
      for (let i = 0; i < 50 && !logged.length; i++) await new Promise((r) => setTimeout(r, 20));
      assert.match(logged.join('\n'), /database connection lost/);
      // Still here (an unhandled 'error' would have killed the test process) and the pool reconnects.
      assert.equal((await pool.query('SELECT 1 AS one')).rows[0].one, 1);
    } finally {
      console.error = errors;
      await pool.end();
      await admin.end();
    }
  });

  it('migrate does not leave lock_timeout on a pooled connection', async () => {
    // One connection: migrate borrows it, then the SHOW below reuses the same client from the pool.
    const pool = connect(TEST_DB, 1);
    try {
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
      await migrate(pool);
      const { rows } = await pool.query<{ lock_timeout: string }>('SHOW lock_timeout');
      assert.equal(
        rows[0].lock_timeout,
        '0',
        'session lock_timeout must stay at the default after migrate',
      );
    } finally {
      await pool.end();
    }
  });
});
