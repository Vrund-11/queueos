import { loadDotEnvFile, loadEnv } from '@queueos/config';
import { sql } from 'drizzle-orm';
import { createDbClient } from './client.js';

loadDotEnvFile();
const env = loadEnv();
const { pool, db } = createDbClient(env.DATABASE_URL);

async function runPlan(label: string, query: ReturnType<typeof sql>) {
  console.log(`\n=== EXPLAIN ANALYZE: ${label} ===`);
  const res = await db.execute(query);
  for (const row of res.rows as Array<{ 'QUERY PLAN'?: string }>) {
    console.log(row['QUERY PLAN'] ?? JSON.stringify(row));
  }
}

try {
  const rowRes = await db.execute(
    sql`SELECT b.id AS branch_id, qs.id AS session_id
        FROM branches b
        JOIN queue_sessions qs ON qs.branch_id = b.id
        WHERE b.slug = 'north-clinic'
        LIMIT 1`,
  );
  const meta = rowRes.rows[0] as { branch_id: string; session_id: string } | undefined;
  if (!meta) {
    throw new Error('No seeded branch found; run pnpm db:seed first.');
  }

  await runPlan(
    '1. Counter call-next ordered waiting queue scan',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT id, display_code, priority, created_at
      FROM tokens
      WHERE queue_session_id = ${meta.session_id} AND status = 'waiting'
      ORDER BY priority DESC, created_at ASC, id ASC
      LIMIT 10`,
  );

  await runPlan(
    '2. Public branch display active tokens scan',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT id, display_code, status, counter_id
      FROM tokens
      WHERE branch_id = ${meta.branch_id} AND status IN ('waiting', 'called', 'serving')
      ORDER BY created_at ASC
      LIMIT 25`,
  );

  await runPlan(
    '3. Slot bucket availability scan',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT id, slot_start, slot_end, capacity, booked_count
      FROM slot_buckets
      WHERE branch_id = ${meta.branch_id} AND slot_start >= now() - interval '1 day'
      ORDER BY slot_start ASC
      LIMIT 40`,
  );

  await runPlan(
    '4. Worker grace-period expiry scan',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT id, status, called_at
      FROM tokens
      WHERE status = 'called' AND called_at < now() - interval '180 seconds'
      LIMIT 50`,
  );
} finally {
  await pool.end();
}
