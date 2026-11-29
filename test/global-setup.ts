import { execSync } from 'node:child_process';
import pg from 'pg';
import { runMigrations } from '../src/db/migrate.js';

const URL = process.env.TEST_DATABASE_URL ?? 'postgres://calltrack:calltrack@127.0.0.1:5434/calltrack_test';

async function canConnect(): Promise<boolean> {
  const client = new pg.Client({ connectionString: URL, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.query('select 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Real Postgres, never a mock: the state machine's guarantees (advisory locks, unique constraints,
 * transactional outbox) only exist in a real database. Boots docker-compose.test.yml if needed.
 */
export default async function setup(): Promise<void> {
  if (!(await canConnect())) {
    if (process.env.TEST_DATABASE_URL && !URL.includes(':5434/')) {
      throw new Error(`TEST_DATABASE_URL is set but unreachable: ${URL.replace(/\/\/[^@]+@/, '//***@')}`);
    }
    execSync('docker compose -f docker-compose.test.yml up -d --wait', { stdio: 'inherit' });
    for (let i = 0; i < 30 && !(await canConnect()); i++) await new Promise((r) => setTimeout(r, 1000));
  }
  const pool = new pg.Pool({ connectionString: URL });
  try {
    await pool.query('drop schema if exists pgboss cascade');
    await pool.query('drop schema if exists drizzle cascade');
    await pool.query('drop schema public cascade');
    await pool.query('create schema public');
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
