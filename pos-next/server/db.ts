import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { PoolClient } from 'pg';

// This first build is intentionally bound to the already prepared local test instance.
export const pool = new pg.Pool({
  host: fileURLToPath(new URL('../.local/postgres/socket', import.meta.url)),
  port: 55432,
  user: 'pos_next_app',
  database: 'pos_next_test',
  max: 12,
});

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
