import { createPool } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const pool = createPool(url, 2);
await runMigrations(pool);
await pool.end();
console.log('migrations applied');
