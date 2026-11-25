import { Pool, PoolClient, QueryResultRow, types } from 'pg';
import { config } from '../config';

// BIGINT -> number (kuruş values fit safely), NUMERIC stays string and is parsed where needed.
types.setTypeParser(20, (v) => Number(v));

const needsSsl = /render\.com|sslmode=require/.test(config.databaseUrl) || process.env.PGSSL === 'true';

export const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  max: 10,
});

export type Db = Pick<PoolClient, 'query'>;

export async function q<T extends QueryResultRow = any>(text: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  const res = await db.query<T>(text, params as any[]);
  return res.rows;
}

export async function one<T extends QueryResultRow = any>(text: string, params: unknown[] = [], db: Db = pool): Promise<T | undefined> {
  const rows = await q<T>(text, params, db);
  return rows[0];
}

export async function tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Runs fn only if this process wins the advisory lock, so jobs never double-run across instances. */
export async function withLock(key: number, fn: (client: PoolClient) => Promise<void>): Promise<boolean> {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [key]);
    if (!rows[0].ok) return false;
    try {
      await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [key]);
    }
    return true;
  } finally {
    client.release();
  }
}
