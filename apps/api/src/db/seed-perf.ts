import { createHash } from 'node:crypto';
import { loadDotEnvFile, loadEnv } from '@queueos/config';
import { sql } from 'drizzle-orm';
import { createDbClient } from './client.js';
import { customers, slotBuckets, tokens } from './schema/index.js';

function detId(key: string): string {
  const h = createHash('sha256').update(`queueos-perf:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

loadDotEnvFile();
const env = loadEnv();
const TOTAL_TOKENS = Number(process.env.PERF_SEED_TOKENS ?? 5_000);
const { pool, db } = createDbClient(env.DATABASE_URL);

try {
  if (env.NODE_ENV === 'production') {
    throw new Error('Perf seeder is forbidden in production.');
  }

  const branchRes = await db.execute(
    sql`SELECT b.id AS branch_id, b.organisation_id, s.id AS service_id, qs.id AS session_id
        FROM branches b
        JOIN services s ON s.organisation_id = b.organisation_id
        JOIN queue_sessions qs ON qs.branch_id = b.id AND qs.service_id = s.id
        WHERE b.slug = 'north-clinic'
        LIMIT 1`,
  );
  const seedMeta = branchRes.rows[0] as
    | { branch_id: string; organisation_id: string; service_id: string; session_id: string }
    | undefined;

  if (!seedMeta) {
    throw new Error('Seeded queue session not found; run pnpm db:seed first.');
  }

  const custId = detId('perf-cust-1');
  await db
    .insert(customers)
    .values({
      id: custId,
      organisationId: seedMeta.organisation_id,
      name: 'Synthetic Perf Customer',
      phoneOrEmail: '+1-555-0199',
    })
    .onConflictDoNothing();

  const statuses = ['waiting', 'called', 'serving', 'completed', 'no_show'] as const;
  const baseStart = new Date('2027-01-15T09:00:00Z').getTime();

  const batchSize = 500;
  let inserted = 0;
  while (inserted < TOTAL_TOKENS) {
    const count = Math.min(batchSize, TOTAL_TOKENS - inserted);
    const tokenRows = [];
    const bucketRows = [];

    for (let i = 0; i < count; i += 1) {
      const idx = inserted + i;
      const seqNum = 1000 + idx;
      const slotStart = new Date(baseStart + idx * 15 * 60_000);
      const slotEnd = new Date(slotStart.getTime() + 15 * 60_000);

      tokenRows.push({
        id: detId(`tok:${idx}`),
        organisationId: seedMeta.organisation_id,
        branchId: seedMeta.branch_id,
        serviceId: seedMeta.service_id,
        queueSessionId: seedMeta.session_id,
        customerId: custId,
        tokenNumber: seqNum,
        tokenPrefix: 'P',
        displayCode: `P-${String(seqNum).padStart(4, '0')}`,
        source: idx % 3 === 0 ? 'appointment_checkin' : 'walk_in',
        priority: idx % 10 === 0 ? 30 : 0,
        priorityReason: idx % 10 === 0 ? 'elderly_accessibility' : 'fifo',
        status: statuses[idx % statuses.length] ?? 'waiting',
      });

      bucketRows.push({
        id: detId(`bucket:${idx}`),
        organisationId: seedMeta.organisation_id,
        branchId: seedMeta.branch_id,
        serviceId: seedMeta.service_id,
        slotStart,
        slotEnd,
        capacity: 5,
        bookedCount: idx % 5,
      });
    }

    await db.insert(tokens).values(tokenRows).onConflictDoNothing();
    await db.insert(slotBuckets).values(bucketRows).onConflictDoNothing();
    inserted += count;
  }

  await db.execute(sql`ANALYZE tokens`);
  await db.execute(sql`ANALYZE slot_buckets`);
  console.log(`Seeded up to ${TOTAL_TOKENS} synthetic QueueOS tokens & slot buckets cleanly.`);
} finally {
  await pool.end();
}
