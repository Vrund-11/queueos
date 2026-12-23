import { createHash, createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { hash } from '@node-rs/argon2';
import { loadDotEnvFile, loadEnv, type AppEnv } from '@queueos/config';
import { and, eq } from 'drizzle-orm';
import {
  computeBusinessDate,
  computePublicTokenExpiry,
  generateDstSafeSlots,
} from '../lib/dst-slots.js';
import { createDbClient, type Database } from './client.js';
import {
  appointments,
  branches,
  counterServices,
  counters,
  customers,
  memberships,
  operatingHours,
  organisations,
  queueEvents,
  queuePolicies,
  queueSessions,
  services,
  slotBuckets,
  sseEvents,
  tokens,
  users,
} from './schema/index.js';

function deterministicUuid(key: string): string {
  const bytes = createHash('sha256').update(`queueos-seed:${key}`).digest();
  // Set RFC 4122 version 4 & variant bits for valid UUID format
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

interface OrgSeedSpec {
  slug: string;
  name: string;
  timezone: string;
  branches: Array<{ slug: string; name: string; address: string; timezone: string }>;
}

const ORG_SPECS: OrgSeedSpec[] = [
  {
    slug: 'sunrise-demo',
    name: 'Sunrise Demo Clinic',
    timezone: 'America/New_York',
    branches: [
      {
        slug: 'north-clinic',
        name: 'North Clinic',
        address: '100 Sunrise Ave, Suite 100',
        timezone: 'America/New_York',
      },
      {
        slug: 'south-annex',
        name: 'South Annex',
        address: '240 River Rd, Suite 200',
        timezone: 'America/New_York',
      },
    ],
  },
  {
    slug: 'crestview-demo',
    name: 'Crestview Demo Clinic',
    timezone: 'Europe/London',
    branches: [
      {
        slug: 'west-wing',
        name: 'West Wing',
        address: '14 Crestview Square',
        timezone: 'Europe/London',
      },
      {
        slug: 'east-annex',
        name: 'East Annex',
        address: '88 Market Lane',
        timezone: 'Europe/London',
      },
    ],
  },
];

const ORG_ROLES = [
  { key: 'admin', role: 'org_admin' as const, fullName: 'Org Admin', branchScoped: false },
  { key: 'manager', role: 'branch_manager' as const, fullName: 'Branch Manager', branchScoped: true },
  { key: 'agent1', role: 'service_agent' as const, fullName: 'Counter Agent 1', branchScoped: true },
  { key: 'agent2', role: 'service_agent' as const, fullName: 'Counter Agent 2', branchScoped: true },
  { key: 'reception', role: 'receptionist' as const, fullName: 'Front Desk Receptionist', branchScoped: true },
  { key: 'customer', role: 'customer' as const, fullName: 'Demo Customer', branchScoped: false },
];

async function upsertUser(
  db: Database,
  spec: { id: string; email: string; fullName: string; passwordHash: string; isPlatformAdmin?: boolean },
): Promise<string> {
  const emailLower = spec.email.toLowerCase();
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, emailLower))
    .limit(1);

  if (existing) {
    return existing.id;
  }

  await db
    .insert(users)
    .values({
      id: spec.id,
      email: emailLower,
      passwordHash: spec.passwordHash,
      fullName: spec.fullName,
      isPlatformAdmin: spec.isPlatformAdmin ?? false,
      status: 'active',
    })
    .onConflictDoNothing();

  return spec.id;
}

/**
 * Seeds deterministic fictional demo organisations, branches, services, counters,
 * policies, operating hours, 6 roles per org, platform admin, and sample queue records.
 * Refuses to run when `NODE_ENV === 'production'`.
 */
export async function seedDatabase(env: AppEnv): Promise<void> {
  if (env.NODE_ENV === 'production') {
    throw new Error('Refusing to run db:seed when NODE_ENV=production');
  }

  const { db, close } = createDbClient(env.DATABASE_URL);
  try {
    const passwordHash = await hash(env.SEED_DEMO_PASSWORD, {
      algorithm: 2, // Argon2id
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    // Platform Admin
    await upsertUser(db, {
      id: deterministicUuid('user:platform-admin'),
      email: 'platform@queueos.example',
      fullName: 'QueueOS Platform Admin',
      passwordHash,
      isPlatformAdmin: true,
    });

    const now = new Date();

    for (const orgSpec of ORG_SPECS) {
      const primaryTz = orgSpec.branches[0]?.timezone ?? orgSpec.timezone;
      const businessDate = computeBusinessDate(now, primaryTz);
      const tomorrowDate = computeBusinessDate(
        new Date(now.getTime() + 86_400_000),
        primaryTz,
      );
      const defaultHours = {
        isClosed: false,
        opensAt: '09:00:00',
        closesAt: '17:00:00',
        breakPeriods: [{ start: '13:00', end: '13:30' }],
      };
      const todaySlots = generateDstSafeSlots({
        date: businessDate,
        timeZone: primaryTz,
        slotDurationMinutes: 30,
        operatingHours: defaultHours,
        holidays: [],
        dstAmbiguousPolicy: 'first_occurrence_only',
        now,
        filterPast: true,
      });
      const tomorrowSlots = generateDstSafeSlots({
        date: tomorrowDate,
        timeZone: primaryTz,
        slotDurationMinutes: 30,
        operatingHours: defaultHours,
        holidays: [],
        dstAmbiguousPolicy: 'first_occurrence_only',
        now,
        filterPast: false,
      });
      const chosenSlot = todaySlots[0] ?? tomorrowSlots[0];
      const apptBusinessDate = todaySlots[0] ? businessDate : tomorrowDate;
      const slotStart = chosenSlot
        ? new Date(chosenSlot.slotStartUtc)
        : new Date(now.getTime() + 3_600_000);
      const slotEnd = chosenSlot
        ? new Date(chosenSlot.slotEndUtc)
        : new Date(slotStart.getTime() + 30 * 60_000);
      const slotUtcOffset =
        chosenSlot?.utcOffset ?? (orgSpec.timezone === 'America/New_York' ? '-05:00' : '+00:00');
      const orgId = deterministicUuid(`org:${orgSpec.slug}`);
      await db
        .insert(organisations)
        .values({
          id: orgId,
          name: orgSpec.name,
          slug: orgSpec.slug,
          timezone: orgSpec.timezone,
          status: 'active',
        })
        .onConflictDoNothing();

      const branchIds: string[] = [];
      for (const bSpec of orgSpec.branches) {
        const branchId = deterministicUuid(`branch:${orgSpec.slug}:${bSpec.slug}`);
        branchIds.push(branchId);
        await db
          .insert(branches)
          .values({
            id: branchId,
            organisationId: orgId,
            name: bSpec.name,
            slug: bSpec.slug,
            address: bSpec.address,
            timezone: bSpec.timezone,
            status: 'active',
          })
          .onConflictDoNothing();

        // Operating hours (0=Sun closed, 1..6 Mon..Sat 09:00-17:00)
        for (let weekday = 0; weekday <= 6; weekday += 1) {
          const isClosed = weekday === 0;
          await db
            .insert(operatingHours)
            .values({
              id: deterministicUuid(`hours:${branchId}:${weekday}`),
              organisationId: orgId,
              branchId,
              weekday,
              isClosed,
              opensAt: isClosed ? null : '09:00:00',
              closesAt: isClosed ? null : '17:00:00',
              breakPeriodsJson: isClosed ? [] : [{ start: '13:00', end: '13:30' }],
            })
            .onConflictDoNothing();
        }

        // Branch default queue policy
        await db
          .insert(queuePolicies)
          .values({
            id: deterministicUuid(`policy:${branchId}`),
            organisationId: orgId,
            branchId,
            serviceId: null,
            ruleVersion: 1,
            orderingMode: 'appointment_priority',
            appointmentPriorityBoost: 20,
            accessibilityPriorityBoost: 30,
            allowPublicWalkIn: true,
            active: true,
          })
          .onConflictDoNothing();
      }

      const primaryBranchId = branchIds[0]!;

      // 2 Services per org
      const genServiceId = deterministicUuid(`service:${orgSpec.slug}:GEN`);
      const labServiceId = deterministicUuid(`service:${orgSpec.slug}:LAB`);

      await db
        .insert(services)
        .values([
          {
            id: genServiceId,
            organisationId: orgId,
            name: 'General Intake',
            code: 'GEN',
            tokenPrefix: 'G',
            averageDurationMinutes: 15,
            slotDurationMinutes: 30,
            slotCapacity: 1,
            capacityPerDay: 80,
            active: true,
          },
          {
            id: labServiceId,
            organisationId: orgId,
            name: 'Lab Check-in',
            code: 'LAB',
            tokenPrefix: 'L',
            averageDurationMinutes: 10,
            slotDurationMinutes: 15,
            slotCapacity: 3,
            capacityPerDay: 120,
            active: true,
          },
        ])
        .onConflictDoNothing();

      // 6 roles per org
      let customerUserId = '';
      for (const roleSpec of ORG_ROLES) {
        const userId = await upsertUser(db, {
          id: deterministicUuid(`user:${orgSpec.slug}:${roleSpec.key}`),
          email: `${roleSpec.key}@${orgSpec.slug}.queueos.local`,
          fullName: `${orgSpec.name} ${roleSpec.fullName}`,
          passwordHash,
        });
        if (roleSpec.role === 'customer') {
          customerUserId = userId;
        }
        await db
          .insert(memberships)
          .values({
            id: deterministicUuid(`membership:${orgSpec.slug}:${roleSpec.key}`),
            userId,
            organisationId: orgId,
            branchId: roleSpec.branchScoped ? primaryBranchId : null,
            role: roleSpec.role,
            status: 'active',
          })
          .onConflictDoNothing();
      }

      // 3 Counters on primary branch
      const c1Id = deterministicUuid(`counter:${orgSpec.slug}:1`);
      const c2Id = deterministicUuid(`counter:${orgSpec.slug}:2`);
      const c3Id = deterministicUuid(`counter:${orgSpec.slug}:3`);
      await db
        .insert(counters)
        .values([
          {
            id: c1Id,
            organisationId: orgId,
            branchId: primaryBranchId,
            name: 'Counter 1',
            counterNumber: 1,
            status: 'open',
            active: true,
          },
          {
            id: c2Id,
            organisationId: orgId,
            branchId: primaryBranchId,
            name: 'Counter 2',
            counterNumber: 2,
            status: 'open',
            active: true,
          },
          {
            id: c3Id,
            organisationId: orgId,
            branchId: primaryBranchId,
            name: 'Counter 3',
            counterNumber: 3,
            status: 'closed',
            active: true,
          },
        ])
        .onConflictDoNothing();

      await db
        .insert(counterServices)
        .values([
          { counterId: c1Id, serviceId: genServiceId, organisationId: orgId, priorityWeight: 100 },
          { counterId: c2Id, serviceId: genServiceId, organisationId: orgId, priorityWeight: 100 },
          { counterId: c2Id, serviceId: labServiceId, organisationId: orgId, priorityWeight: 80 },
          { counterId: c3Id, serviceId: labServiceId, organisationId: orgId, priorityWeight: 100 },
        ])
        .onConflictDoNothing();

      // Sample Customer, SlotBucket, Appointment, QueueSession, Token, Events
      const customerId = deterministicUuid(`customer:${orgSpec.slug}:demo`);
      await db
        .insert(customers)
        .values({
          id: customerId,
          organisationId: orgId,
          userId: customerUserId,
          name: `${orgSpec.name} Sample Visitor`,
          phoneOrEmail: `customer@${orgSpec.slug}.queueos.local`,
          accessibilityFlagsJson: { elderly: false },
        })
        .onConflictDoNothing();

      const bucketId = deterministicUuid(`bucket:${orgSpec.slug}:${apptBusinessDate}:gen-1`);
      await db
        .insert(slotBuckets)
        .values({
          id: bucketId,
          organisationId: orgId,
          branchId: primaryBranchId,
          serviceId: genServiceId,
          slotStart,
          slotEnd,
          capacity: 1,
          bookedCount: 1,
        })
        .onConflictDoNothing();

      const [actualBucket] = await db
        .select({ id: slotBuckets.id })
        .from(slotBuckets)
        .where(
          and(
            eq(slotBuckets.branchId, primaryBranchId),
            eq(slotBuckets.serviceId, genServiceId),
            eq(slotBuckets.slotStart, slotStart),
          ),
        )
        .limit(1);

      const confirmationCode = `QS-${orgSpec.slug.slice(0, 3).toUpperCase()}01`;
      const [existingAppt] = await db
        .select({ id: appointments.id })
        .from(appointments)
        .where(
          and(
            eq(appointments.organisationId, orgId),
            eq(appointments.confirmationCode, confirmationCode),
          ),
        )
        .limit(1);

      if (!existingAppt && actualBucket) {
        const appointmentId = deterministicUuid(`appointment:${orgSpec.slug}:${apptBusinessDate}:1`);
        const manageTokenHash = createHmac('sha256', env.PUBLIC_TOKEN_HMAC_SECRET)
          .update(`seed-manage-${orgSpec.slug}`)
          .digest('hex');

        await db
          .insert(appointments)
          .values({
            id: appointmentId,
            organisationId: orgId,
            branchId: primaryBranchId,
            serviceId: genServiceId,
            customerId,
            slotBucketId: actualBucket.id,
            slotStart,
            slotEnd,
            slotUtcOffset,
            businessDate: apptBusinessDate,
            slotCapacitySnapshot: 1,
            status: 'booked',
            confirmationCode,
            publicManageTokenHash: manageTokenHash,
          })
          .onConflictDoNothing();
      }

      const sessionId = deterministicUuid(`session:${orgSpec.slug}:gen:${businessDate}`);
      await db
        .insert(queueSessions)
        .values({
          id: sessionId,
          organisationId: orgId,
          branchId: primaryBranchId,
          serviceId: genServiceId,
          businessDate,
          status: 'open',
          ruleVersion: 1,
          currentSequence: 1,
          lastEventSequence: 1,
        })
        .onConflictDoNothing();

      const [actualSession] = await db
        .select({ id: queueSessions.id })
        .from(queueSessions)
        .where(
          and(
            eq(queueSessions.branchId, primaryBranchId),
            eq(queueSessions.serviceId, genServiceId),
            eq(queueSessions.businessDate, businessDate),
          ),
        )
        .limit(1);

      if (actualSession) {
        const tokenId = deterministicUuid(`token:${orgSpec.slug}:${businessDate}:G-001`);
        const publicStatusHash = createHmac('sha256', env.PUBLIC_TOKEN_HMAC_SECRET)
          .update(`seed-status-${orgSpec.slug}`)
          .digest('hex');

        await db
          .insert(tokens)
          .values({
            id: tokenId,
            organisationId: orgId,
            branchId: primaryBranchId,
            serviceId: genServiceId,
            queueSessionId: actualSession.id,
            customerId,
            tokenNumber: 1,
            tokenPrefix: 'G',
            displayCode: 'G-001',
            source: 'walk_in',
            priority: 0,
            priorityReason: 'fifo',
            status: 'waiting',
            publicStatusTokenHash: publicStatusHash,
            publicTokenExpiresAt: computePublicTokenExpiry(businessDate, primaryTz),
          })
          .onConflictDoNothing();

        const [actualToken] = await db
          .select({ id: tokens.id })
          .from(tokens)
          .where(
            and(eq(tokens.queueSessionId, actualSession.id), eq(tokens.tokenNumber, 1)),
          )
          .limit(1);

        if (actualToken) {
          await db
            .insert(queueEvents)
            .values({
              id: deterministicUuid(`qevent:${orgSpec.slug}:${businessDate}:1`),
              organisationId: orgId,
              queueSessionId: actualSession.id,
              tokenId: actualToken.id,
              eventType: 'token.created',
              actorRole: 'receptionist',
              fromStatus: null,
              toStatus: 'waiting',
              reason: 'Initial demo seed walk-in',
              metadataJson: { displayCode: 'G-001' },
              sequence: 1,
            })
            .onConflictDoNothing();

          await db
            .insert(sseEvents)
            .values({
              organisationId: orgId,
              branchId: primaryBranchId,
              queueSessionId: actualSession.id,
              queueSequence: 1,
              eventType: 'queue.token_created',
              payloadJson: {
                eventType: 'queue.token_created',
                queueSessionId: actualSession.id,
                sequence: 1,
                displayCode: 'G-001',
                status: 'waiting',
                waitingCount: 1,
                isEstimate: true,
              },
            })
            .onConflictDoNothing();
        }
      }
    }
  } finally {
    await close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  loadDotEnvFile();
  const env = loadEnv();
  seedDatabase(env)
    .then(() => {
      console.log('QueueOS database seeded successfully.');
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}
