import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { getConfig } from './config';
import { createLogger } from './logger';

const log = createLogger({ mod: 'db' });

export const pool = new Pool({
  connectionString: getConfig().dbDsn,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  log.error('idle client error', { err: String(err) });
});

export async function query<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const res = await pool.query<T>(sql, params);
  return res.rows;
}

export async function queryOne<T extends QueryResultRow = QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function getProjectIdByName(name: string): Promise<string> {
  const row = await queryOne<{ id: string }>('SELECT id FROM projects WHERE name = $1', [name]);
  if (!row) throw new Error(`project not found: ${name}`);
  return row.id;
}

export async function closePool(): Promise<void> {
  await pool.end();
}