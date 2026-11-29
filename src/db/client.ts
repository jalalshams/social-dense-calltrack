import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Db as BossDb } from 'pg-boss';
import * as schema from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
}

export function createDb(client: pg.Pool | pg.PoolClient): Database {
  return drizzle({ client, schema });
}

export interface Tx {
  db: Database;
  client: pg.PoolClient;
  /** Pass as `{ db: tx.boss }` to pg-boss so job creation commits atomically with our writes (outbox). */
  boss: BossDb;
  /** Side effects (metrics, logs) that must only happen if the transaction commits. */
  afterCommit(fn: () => void): void;
}

/**
 * Run `fn` in one READ COMMITTED transaction on a dedicated connection.
 * Domain writes and pg-boss job inserts share that connection: a transactional outbox.
 */
export async function withTx<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  const callbacks: Array<() => void> = [];
  try {
    await client.query('BEGIN');
    const tx: Tx = {
      client,
      db: createDb(client),
      boss: { executeSql: (text, values) => client.query(text, values) },
      afterCommit: (cb) => callbacks.push(cb),
    };
    const result = await fn(tx);
    await client.query('COMMIT');
    for (const cb of callbacks) cb();
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Transaction-scoped advisory lock: serialises all work on one key (a call session, a caller). */
export async function advisoryLock(tx: Tx, key: string): Promise<void> {
  await tx.client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

export { schema };
