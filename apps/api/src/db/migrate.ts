import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadDotEnvFile, loadEnv } from '@queueos/config';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDbClient } from './client.js';

const MIGRATION_LOCK_KEY = 74839201;

/**
 * Runs Drizzle SQL migrations inside a PostgreSQL advisory lock so concurrent
 * startup tasks never race on DDL execution.
 */
export async function runMigrations(databaseUrl: string): Promise<void> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const migrationsFolder = path.resolve(__dirname, '../../drizzle');
  const { pool, db, close } = createDbClient(databaseUrl);

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await migrate(db, { migrationsFolder });
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
    await close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  loadDotEnvFile();
  const env = loadEnv();
  runMigrations(env.DATABASE_URL)
    .then(() => {
      console.log('QueueOS database migrations applied successfully.');
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
