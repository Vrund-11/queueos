import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema/index.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DbClient {
  pool: Pool;
  db: Database;
  close: () => Promise<void>;
}

/**
 * Creates a PostgreSQL connection pool and Drizzle ORM instance bound to QueueOS schema.
 */
export function createDbClient(
  databaseUrl: string,
  options?: { ssl?: boolean },
): DbClient {
  const pool = new Pool({
    connectionString: databaseUrl,
    ...(options?.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });

  const db = drizzle(pool, { schema });

  return {
    pool,
    db,
    async close() {
      await pool.end();
    },
  };
}
