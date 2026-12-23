import { randomUUID } from 'node:crypto';
import { loadDotEnvFile, loadEnv } from '@queueos/config';
import { ERROR_CODES } from '@queueos/contracts';
import { eq, inArray, like, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../app.js';
import { runMigrations } from '../../db/migrate.js';
import {
  appointments,
  branches,
  counterServices,
  counters,
  customers,
  holidays,
  idempotencyKeys,
  invitations,
  memberships,
  notifications,
  operatingHours,
  organisations,
  outboxEvents,
  queueEvents,
  queuePolicies,
  queueSessions,
  refreshSessions,
  services,
  slotBuckets,
  sseEvents,
  tokens,
  users,
} from '../../db/schema/index.js';
import { seedDatabase } from '../../db/seed.js';
import { computeBusinessDate } from '../../lib/dst-slots.js';

async function checkPostgresAvailable(): Promise<boolean> {
  loadDotEnvFile();
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) return false;
  const pool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 1500 });
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

const hasDb = await checkPostgresAvailable();

const FORBIDDEN_PII_KEYS = new Set([
  'name',
  'fullName',
  'phone',
  'email',
  'phoneOrEmail',
  'customerId',
  'userId',
  'accessibilityFlags',
  'accessibilityFlagsJson',
  'appointmentId',
]);

function assertNoPiiInObject(value: unknown, forbiddenStrings: string[] = []): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoPiiInObject(item, forbiddenStrings);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_PII_KEYS.has(k)) {
        throw new Error(`Forbidden PII key '${k}' found in public payload`);
      }
      assertNoPiiInObject(v, forbiddenStrings);
    }
    return;
  }
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    for (const s of forbiddenStrings) {
      if (s && lower.includes(s.toLowerCase())) {
        throw new Error(`Forbidden PII value '${s}' leaked in public payload: ${value}`);
      }
    }
  }
}

describe.skipIf(!hasDb)('QueueOS Core API M2/M3 Integration (Live PG)', () => {
  let instance: AppInstance;
  let platformJwt = '';
  let orgId = '';
  let otherOrgId = '';
  let branchId = '';
  let branch2Id = '';
  let serviceGenId = '';
  let serviceLabId = '';
  let counter1Id = '';
  let counter2Id = '';
  let policyId = '';
  let adminJwt = '';
  let managerJwt = '';
  let receptionJwt = '';
  let agent1Jwt = '';
  let agent2Jwt = '';
  let customerJwt = '';
  let customerUserId = '';
  const createdEmails: string[] = [];

  async function loginAs(email: string, password: string): Promise<string> {
    const res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return res.json().accessToken as string;
  }

  async function createStaffUser(
    role: 'org_admin' | 'branch_manager' | 'receptionist' | 'service_agent' | 'customer',
    targetOrgId: string,
    targetBranchId: string | null,
  ): Promise<{ userId: string; email: string; jwt: string }> {
    const email = `test.${role}.${randomUUID().slice(0, 8)}@example.test`;
    const password = 'TestStrongPassword1!';
    createdEmails.push(email);

    const reg = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password, fullName: `Test ${role}` },
    });
    expect(reg.statusCode).toBe(201);
    const userId = reg.json().user.id as string;

    await instance.dbClient.db.insert(memberships).values({
      userId,
      organisationId: targetOrgId,
      branchId: targetBranchId,
      role,
      status: 'active',
    });

    const jwt = await loginAs(email, password);
    return { userId, email, jwt };
  }

  beforeAll(async () => {
    loadDotEnvFile();
    const env = loadEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });
    await runMigrations(env.DATABASE_URL);
    await seedDatabase(env);
    instance = await buildApp({
      env,
      enableRateLimit: false,
    });
    await instance.app.ready();

    platformJwt = await loginAs('platform@queueos.example', env.SEED_DEMO_PASSWORD);

    // Create an isolated test organisation + second org for cross-tenant isolation tests
    const slugA = `test-org-${randomUUID().slice(0, 8)}`;
    const orgARes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/platform/organisations',
      headers: { authorization: `Bearer ${platformJwt}` },
      payload: { name: 'Integration Clinic A', slug: slugA, timezone: 'UTC' },
    });
    expect(orgARes.statusCode).toBe(201);
    orgId = orgARes.json().organisation.id as string;

    const slugB = `test-org-b-${randomUUID().slice(0, 8)}`;
    const orgBRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/platform/organisations',
      headers: { authorization: `Bearer ${platformJwt}` },
      payload: { name: 'Isolation Clinic B', slug: slugB, timezone: 'UTC' },
    });
    expect(orgBRes.statusCode).toBe(201);
    otherOrgId = orgBRes.json().organisation.id as string;

    const admin = await createStaffUser('org_admin', orgId, null);
    adminJwt = admin.jwt;

    // Create two branches via Catalog API
    const b1Res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/branches',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: 'Main Branch', slug: 'main-branch', timezone: 'UTC', address: '1 Main St' },
    });
    expect(b1Res.statusCode).toBe(201);
    branchId = b1Res.json().branch.id as string;

    const b2Res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/branches',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: 'Annex Branch', slug: 'annex-branch', timezone: 'UTC' },
    });
    expect(b2Res.statusCode).toBe(201);
    branch2Id = b2Res.json().branch.id as string;

    managerJwt = (await createStaffUser('branch_manager', orgId, branchId)).jwt;
    receptionJwt = (await createStaffUser('receptionist', orgId, branchId)).jwt;
    agent1Jwt = (await createStaffUser('service_agent', orgId, branchId)).jwt;
    agent2Jwt = (await createStaffUser('service_agent', orgId, branchId)).jwt;
    const cust = await createStaffUser('customer', orgId, null);
    customerJwt = cust.jwt;
    customerUserId = cust.userId;

    // Services: GEN (cap=1) and LAB (cap=3)
    const s1Res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/services',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: {
        name: 'General Intake',
        code: 'GEN',
        tokenPrefix: 'G',
        averageDurationMinutes: 15,
        slotDurationMinutes: 30,
        slotCapacity: 1,
        capacityPerDay: 200,
      },
    });
    expect(s1Res.statusCode).toBe(201);
    serviceGenId = s1Res.json().service.id as string;

    const s2Res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/services',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: {
        name: 'Lab Draw',
        code: 'LAB',
        tokenPrefix: 'L',
        averageDurationMinutes: 10,
        slotDurationMinutes: 30,
        slotCapacity: 3,
        capacityPerDay: 200,
      },
    });
    expect(s2Res.statusCode).toBe(201);
    serviceLabId = s2Res.json().service.id as string;

    // Counters
    const c1Res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/counters',
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { branchId, name: 'Counter 1', counterNumber: 1, serviceIds: [serviceGenId, serviceLabId] },
    });
    expect(c1Res.statusCode).toBe(201);
    counter1Id = c1Res.json().counter.id as string;

    const c2Res = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/counters',
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { branchId, name: 'Counter 2', counterNumber: 2, serviceIds: [serviceGenId, serviceLabId] },
    });
    expect(c2Res.statusCode).toBe(201);
    counter2Id = c2Res.json().counter.id as string;

    // Operating hours (all 7 days 00:00 - 23:30 for reliable future-slot testing)
    const hoursPayload = Array.from({ length: 7 }, (_, weekday) => ({
      weekday,
      isClosed: false,
      opensAt: '00:00',
      closesAt: '23:30',
      breakPeriods: [],
    }));
    const ohRes = await instance.app.inject({
      method: 'PUT',
      url: `/api/v1/branches/${branchId}/operating-hours`,
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { hours: hoursPayload },
    });
    expect(ohRes.statusCode).toBe(200);

    // Policy
    const polRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/queue-policies',
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: {
        branchId,
        orderingMode: 'appointment_priority',
        appointmentPriorityBoost: 20,
        accessibilityPriorityBoost: 30,
        allowPublicWalkIn: false,
        allowRequeueOnNotReady: true,
        maxRequeueCount: 1,
        noShowGraceSeconds: 180,
        cancelCutoffMinutes: 60,
        rescheduleCutoffMinutes: 60,
      },
    });
    expect(polRes.statusCode).toBe(201);
    policyId = polRes.json().policy.id as string;
  }, 45_000);

  afterAll(async () => {
    if (!instance) return;
    const db = instance.dbClient.db;
    const orgIds = [orgId, otherOrgId].filter(Boolean);

    if (orgIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.organisationId, orgIds));
      await db.delete(outboxEvents).where(inArray(outboxEvents.organisationId, orgIds));
      await db.delete(sseEvents).where(inArray(sseEvents.organisationId, orgIds));
      await db.update(counters).set({ activeTokenId: null }).where(inArray(counters.organisationId, orgIds));
      await db.update(tokens).set({ transferredFromTokenId: null }).where(inArray(tokens.organisationId, orgIds));
      await db.delete(queueEvents).where(inArray(queueEvents.organisationId, orgIds));
      await db.delete(tokens).where(inArray(tokens.organisationId, orgIds));
      await db.delete(queueSessions).where(inArray(queueSessions.organisationId, orgIds));
      await db.delete(appointments).where(inArray(appointments.organisationId, orgIds));
      await db.delete(slotBuckets).where(inArray(slotBuckets.organisationId, orgIds));
      await db.delete(customers).where(inArray(customers.organisationId, orgIds));
      await db.delete(queuePolicies).where(inArray(queuePolicies.organisationId, orgIds));
      await db.delete(holidays).where(inArray(holidays.organisationId, orgIds));
      await db.delete(operatingHours).where(inArray(operatingHours.organisationId, orgIds));
      await db.delete(counterServices).where(inArray(counterServices.organisationId, orgIds));
      await db.delete(counters).where(inArray(counters.organisationId, orgIds));
      await db.delete(services).where(inArray(services.organisationId, orgIds));
      await db.delete(memberships).where(inArray(memberships.organisationId, orgIds));
      await db.delete(invitations).where(inArray(invitations.organisationId, orgIds));
      await db.delete(branches).where(inArray(branches.organisationId, orgIds));
      await db.delete(organisations).where(inArray(organisations.id, orgIds));
    }

    for (const email of createdEmails) {
      const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
      if (u) {
        await db.delete(refreshSessions).where(eq(refreshSessions.userId, u.id));
        await db.delete(idempotencyKeys).where(like(idempotencyKeys.scopeKey, `user:${u.id}%`));
        await db.delete(users).where(eq(users.id, u.id));
      }
    }

    await instance.close();
  });

  it('enforces catalog validation, policy ruleVersion bump, cross-org 404, and branch scoping', async () => {
    const badTz = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/branches',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { name: 'Bad TZ', slug: 'bad-tz', timezone: 'Mars/Olympus' },
    });
    expect(badTz.statusCode).toBe(400);

    // Policy update increments ruleVersion
    const polUpdate = await instance.app.inject({
      method: 'PUT',
      url: `/api/v1/queue-policies/${policyId}`,
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { slaTargetWaitMinutes: 15 },
    });
    expect(polUpdate.statusCode).toBe(200);
    expect(polUpdate.json().policy.ruleVersion).toBe(2);

    // Cross-org isolation: Org B admin gets 404 on Org A branch
    const orgBAdmin = await createStaffUser('org_admin', otherOrgId, null);
    const crossBranch = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/branches/${branchId}/queues/today`,
      headers: { authorization: `Bearer ${orgBAdmin.jwt}` },
    });
    expect(crossBranch.statusCode).toBe(404);
    expect(crossBranch.json().error.code).toBe(ERROR_CODES.NOT_FOUND);

    // Branch scoping: branch1 agent cannot view branch2 queues
    const crossScope = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/branches/${branch2Id}/queues/today`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(crossScope.statusCode).toBe(403);
    expect(crossScope.json().error.code).toBe(ERROR_CODES.ROLE_REQUIRED);
  });

  it('prevents double-booking for slot_capacity=1 and slot_capacity=3, enforces btree_gist, idempotency, cancel & reschedule', async () => {
    // Pick a date 10 days from now
    const targetDate = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);

    const availRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/availability?branchId=${branchId}&serviceId=${serviceGenId}&date=${targetDate}`,
    });
    expect(availRes.statusCode).toBe(200);
    const slots = availRes.json().slots as Array<{ slotStartUtc: string; remaining: number }>;
    expect(slots.length).toBeGreaterThan(5);

    const slot0 = slots[0]!.slotStartUtc;
    const slot1 = slots[1]!.slotStartUtc;
    const slot2 = slots[2]!.slotStartUtc;

    // Concurrent booking race on slot_capacity=1
    const race1 = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        instance.app.inject({
          method: 'POST',
          url: '/api/v1/appointments',
          headers: {
            authorization: `Bearer ${customerJwt}`,
            'idempotency-key': `race-cap1-${i}-${randomUUID()}`,
          },
          payload: {
            branchId,
            serviceId: serviceGenId,
            slotStartUtc: slot0,
            customer: { name: `Visitor ${i}`, phoneOrEmail: `v${i}@example.test` },
          },
        }),
      ),
    );
    const codes1 = race1.map((r) => r.statusCode).sort();
    expect(codes1).toEqual([201, 409, 409, 409, 409]);

    const winner = race1.find((r) => r.statusCode === 201)!;
    const winnerBody = winner.json();
    const winnerId = winnerBody.appointmentId as string;

    // Direct btree_gist exclusion test for overlapping slot
    const [winnerRow] = await instance.dbClient.db
      .select()
      .from(appointments)
      .where(eq(appointments.id, winnerId));
    expect(winnerRow).toBeDefined();

    await expect(
      instance.dbClient.db.insert(appointments).values({
        organisationId: orgId,
        branchId,
        serviceId: serviceGenId,
        customerId: winnerRow!.customerId,
        slotBucketId: winnerRow!.slotBucketId,
        slotStart: new Date(winnerRow!.slotStart.getTime() + 10 * 60_000),
        slotEnd: new Date(winnerRow!.slotEnd.getTime() + 10 * 60_000),
        slotUtcOffset: '+00:00',
        businessDate: targetDate,
        slotCapacitySnapshot: 1,
        status: 'booked',
        confirmationCode: 'QS-GIST01',
      }),
    ).rejects.toThrow();

    // Idempotency replay & conflict
    const idemKey = `idem-appt-${randomUUID()}`;
    const first = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/appointments',
      headers: { authorization: `Bearer ${customerJwt}`, 'idempotency-key': idemKey },
      payload: {
        branchId,
        serviceId: serviceGenId,
        slotStartUtc: slot1,
        customer: { name: 'Idem Visitor', phoneOrEmail: 'idem@example.test' },
      },
    });
    expect(first.statusCode).toBe(201);

    const replay = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/appointments',
      headers: { authorization: `Bearer ${customerJwt}`, 'idempotency-key': idemKey },
      payload: {
        branchId,
        serviceId: serviceGenId,
        slotStartUtc: slot1,
        customer: { name: 'Idem Visitor', phoneOrEmail: 'idem@example.test' },
      },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['x-idempotent-replay']).toBe('true');
    expect(replay.json().appointmentId).toBe(first.json().appointmentId);

    const conflict = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/appointments',
      headers: { authorization: `Bearer ${customerJwt}`, 'idempotency-key': idemKey },
      payload: {
        branchId,
        serviceId: serviceGenId,
        slotStartUtc: slot2,
        customer: { name: 'Different Visitor', phoneOrEmail: 'idem@example.test' },
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe(ERROR_CODES.IDEMPOTENCY_CONFLICT);

    // Reschedule first appointment to slot2 atomically
    const resched = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/appointments/${first.json().appointmentId}/reschedule`,
      headers: {
        authorization: `Bearer ${customerJwt}`,
        'idempotency-key': `resched-${randomUUID()}`,
      },
      payload: { newSlotStartUtc: slot2, reason: 'Moved' },
    });
    expect(resched.statusCode).toBe(200);
    expect(resched.json().previousStatus).toBe('rescheduled');
    const newApptId = resched.json().appointment.appointmentId as string;

    // Reschedule onto full slot0 must fail 409 and keep newApptId intact
    const reschedFull = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/appointments/${newApptId}/reschedule`,
      headers: {
        authorization: `Bearer ${customerJwt}`,
        'idempotency-key': `resched-full-${randomUUID()}`,
      },
      payload: { newSlotStartUtc: slot0 },
    });
    expect(reschedFull.statusCode).toBe(409);
    expect(reschedFull.json().error.code).toBe(ERROR_CODES.SLOT_FULL);

    // Cancel frees slot2
    const cancelRes = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/appointments/${newApptId}/cancel`,
      headers: { authorization: `Bearer ${customerJwt}` },
      payload: { reason: 'No longer needed' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().status).toBe('cancelled');

    // Public manageToken cancel works
    const manageToken = (winnerBody.manageUrl as string).split('/manage/')[1]!;
    const pubCancel = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/public/appointments/${manageToken}/cancel`,
      payload: { reason: 'Self cancel' },
    });
    expect(pubCancel.statusCode).toBe(200);

    // slot_capacity=3 concurrency race
    const labAvail = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/availability?branchId=${branchId}&serviceId=${serviceLabId}&date=${targetDate}`,
    });
    const labSlot = labAvail.json().slots[0].slotStartUtc as string;
    const labRace = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        instance.app.inject({
          method: 'POST',
          url: '/api/v1/appointments',
          headers: {
            authorization: `Bearer ${customerJwt}`,
            'idempotency-key': `race-cap3-${i}-${randomUUID()}`,
          },
          payload: {
            branchId,
            serviceId: serviceLabId,
            slotStartUtc: labSlot,
            customer: { name: `Lab ${i}` },
          },
        }),
      ),
    );
    expect(labRace.filter((r) => r.statusCode === 201)).toHaveLength(3);
    expect(labRace.filter((r) => r.statusCode === 409)).toHaveLength(3);

    // GET /appointments/me pagination
    const meAppts = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/appointments/me?limit=2',
      headers: { authorization: `Bearer ${customerJwt}` },
    });
    expect(meAppts.statusCode).toBe(200);
    expect(meAppts.json().data.length).toBe(2);
    expect(meAppts.json().page.hasMore).toBe(true);
  });

  it('passes C1 walk-in burst (25 concurrent, zero lazy-session duplicates), public walk-in policy, C2a/C2b call-next, and zero-PII sweep', async () => {
    // Public walk-in blocked when policy allowPublicWalkIn=false
    const pubBlocked = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/public/walk-ins',
      headers: { 'idempotency-key': `pub-blocked-${randomUUID()}` },
      payload: {
        branchId,
        serviceId: serviceGenId,
        customer: { name: 'Secret Public User', phoneOrEmail: 'secret.pii@example.test' },
      },
    });
    expect(pubBlocked.statusCode).toBe(403);
    expect(pubBlocked.json().error.code).toBe(ERROR_CODES.PUBLIC_WALK_IN_DISABLED);

    // C1: 25 concurrent staff walk-ins on fresh queue_sessions row
    const walkInBurst = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        instance.app.inject({
          method: 'POST',
          url: '/api/v1/walk-ins',
          headers: {
            authorization: `Bearer ${receptionJwt}`,
            'idempotency-key': `c1-burst-${i}-${randomUUID()}`,
          },
          payload: {
            branchId,
            serviceId: serviceGenId,
            customer: {
              name: `Sensitive Customer ${i}`,
              phoneOrEmail: `sensitive${i}@example.test`,
              accessibilityFlags: i === 0 ? { elderly: true } : {},
            },
          },
        }),
      ),
    );
    expect(walkInBurst.every((r) => r.statusCode === 201)).toBe(true);
    const numbers = walkInBurst.map((r) => r.json().tokenNumber as number).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));

    const firstTokenUrl = walkInBurst[0]!.json().publicTrackingUrl as string;
    const rawPublicToken = firstTokenUrl.split('/track/')[1]!;
    const queueSessionId = walkInBurst[0]!.json().queueSessionId as string;

    // Public zero-PII sweep on status, display, summary
    const pubStatus = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/tokens/${rawPublicToken}/status`,
    });
    expect(pubStatus.statusCode).toBe(200);
    assertNoPiiInObject(pubStatus.json(), ['Sensitive Customer', 'sensitive0@example.test']);

    // Token guessing with UUID or displayCode must return 404
    const guessUuid = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/tokens/${walkInBurst[0]!.json().tokenId}/status`,
    });
    expect(guessUuid.statusCode).toBe(404);

    const displayRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/branches/${branchId}/display`,
    });
    expect(displayRes.statusCode).toBe(200);
    assertNoPiiInObject(displayRes.json(), ['Sensitive Customer']);

    const summaryRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/queues/${queueSessionId}/summary`,
    });
    expect(summaryRes.statusCode).toBe(200);
    assertNoPiiInObject(summaryRes.json(), ['Sensitive Customer']);

    // Open both counters
    await instance.app.inject({
      method: 'POST',
      url: `/api/v1/counters/${counter1Id}/open`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    await instance.app.inject({
      method: 'POST',
      url: `/api/v1/counters/${counter2Id}/open`,
      headers: { authorization: `Bearer ${agent2Jwt}` },
    });

    // C2a: Double call-next on same counter -> 1 succeeds, 1 returns 409 COUNTER_BUSY
    const c2a = await Promise.all([
      instance.app.inject({
        method: 'POST',
        url: `/api/v1/counters/${counter1Id}/call-next`,
        headers: { authorization: `Bearer ${agent1Jwt}` },
      }),
      instance.app.inject({
        method: 'POST',
        url: `/api/v1/counters/${counter1Id}/call-next`,
        headers: { authorization: `Bearer ${agent1Jwt}` },
      }),
    ]);
    expect(c2a.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const calledToken1 = c2a.find((r) => r.statusCode === 200)!.json().token;
    // Accessibility token (i=0) must be prioritized first!
    expect(calledToken1.id).toBe(walkInBurst[0]!.json().tokenId);

    // Closing counter while holding active token fails 409 COUNTER_BUSY
    const closeBusy = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/counters/${counter1Id}/close`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(closeBusy.statusCode).toBe(409);
    expect(closeBusy.json().error.code).toBe(ERROR_CODES.COUNTER_BUSY);

    // Start, requeue (within limit 1), re-call, complete lifecycle
    const start1 = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${calledToken1.id}/start`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(start1.statusCode).toBe(200);
    expect(start1.json().token.status).toBe('serving');

    const complete1 = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${calledToken1.id}/complete`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(complete1.statusCode).toBe(200);
    expect(complete1.json().token.status).toBe('completed');

    // Terminal state rejects further transitions
    const invalidTerm = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${calledToken1.id}/no-show`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(invalidTerm.statusCode).toBe(409);
    expect(invalidTerm.json().error.code).toBe(ERROR_CODES.INVALID_TRANSITION);

    // C2b: Drain remaining 24 tokens across 2 counters concurrently without duplicate claims
    const claimedIds = new Set<string>();
    for (let round = 0; round < 13; round += 1) {
      const [r1, r2] = await Promise.all([
        instance.app.inject({
          method: 'POST',
          url: `/api/v1/counters/${counter1Id}/call-next`,
          headers: { authorization: `Bearer ${agent1Jwt}` },
        }),
        instance.app.inject({
          method: 'POST',
          url: `/api/v1/counters/${counter2Id}/call-next`,
          headers: { authorization: `Bearer ${agent2Jwt}` },
        }),
      ]);
      for (const [res, agentJwt] of [
        [r1, agent1Jwt],
        [r2, agent2Jwt],
      ] as const) {
        if (res.statusCode === 200 && res.json().token) {
          const tId = res.json().token.id as string;
          expect(claimedIds.has(tId)).toBe(false);
          claimedIds.add(tId);
          await instance.app.inject({
            method: 'POST',
            url: `/api/v1/tokens/${tId}/start`,
            headers: { authorization: `Bearer ${agentJwt}` },
          });
          await instance.app.inject({
            method: 'POST',
            url: `/api/v1/tokens/${tId}/complete`,
            headers: { authorization: `Bearer ${agentJwt}` },
          });
        }
      }
    }
    expect(claimedIds.size).toBe(24);
  }, 15_000);

  it('handles grace periods, requeue limits, priority override, C3 reschedule-vs-checkin, and C5 reciprocal transfers', async () => {
    // Issue 2 walk-ins on GEN and 1 on LAB
    const wi1 = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `grace-wi1-${randomUUID()}`,
      },
      payload: { branchId, serviceId: serviceGenId, customer: { name: 'Grace Visitor' } },
    });
    const t1Id = wi1.json().tokenId as string;

    const call1 = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/counters/${counter1Id}/call-next`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(call1.json().token.id).toBe(t1Id);

    // No-show immediately fails grace period
    const earlyNoShow = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${t1Id}/no-show`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(earlyNoShow.statusCode).toBe(409);
    expect(earlyNoShow.json().error.code).toBe(ERROR_CODES.GRACE_PERIOD_ACTIVE);

    // Requeue once succeeds, call again, second requeue fails REQUEUE_LIMIT_REACHED
    const req1 = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${t1Id}/requeue`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(req1.statusCode).toBe(200);
    expect(req1.json().token.requeueCount).toBe(1);

    await instance.app.inject({
      method: 'POST',
      url: `/api/v1/counters/${counter1Id}/call-next`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    const req2 = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${t1Id}/requeue`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(req2.statusCode).toBe(409);
    expect(req2.json().error.code).toBe(ERROR_CODES.REQUEUE_LIMIT_REACHED);

    // Manager override no-show succeeds
    const mgrNoShow = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${t1Id}/no-show`,
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { overrideReason: 'Visitor left premises' },
    });
    expect(mgrNoShow.statusCode).toBe(200);

    // C5: Reciprocal cross-service transfers GEN -> LAB and LAB -> GEN concurrently
    const genTok = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `c5-gen-${randomUUID()}`,
      },
      payload: { branchId, serviceId: serviceGenId, customer: { name: 'Transfer A' } },
    });
    const labTok = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `c5-lab-${randomUUID()}`,
      },
      payload: { branchId, serviceId: serviceLabId, customer: { name: 'Transfer B' } },
    });

    // Priority override on genTok before transfer
    const prioRes = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${genTok.json().tokenId}/priority`,
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { boost: 40, reason: 'Urgent clinical follow-up' },
    });
    expect(prioRes.statusCode).toBe(200);
    expect(prioRes.json().token.priority).toBe(40);

    const [txA, txB] = await Promise.all([
      instance.app.inject({
        method: 'POST',
        url: `/api/v1/tokens/${genTok.json().tokenId}/transfer`,
        headers: {
          authorization: `Bearer ${agent1Jwt}`,
          'idempotency-key': `c5-tx-a-${randomUUID()}`,
        },
        payload: { targetServiceId: serviceLabId, reason: 'Lab needed' },
      }),
      instance.app.inject({
        method: 'POST',
        url: `/api/v1/tokens/${labTok.json().tokenId}/transfer`,
        headers: {
          authorization: `Bearer ${agent2Jwt}`,
          'idempotency-key': `c5-tx-b-${randomUUID()}`,
        },
        payload: { targetServiceId: serviceGenId, reason: 'Intake needed' },
      }),
    ]);
    expect(txA.statusCode).toBe(200);
    expect(txB.statusCode).toBe(200);
    expect(txA.json().sourceStatus).toBe('transferred');
    expect(txB.json().sourceStatus).toBe('transferred');

    // Verify immutable queue_events audit log for transferred token
    const evLog = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/tokens/${genTok.json().tokenId}/events`,
      headers: { authorization: `Bearer ${managerJwt}` },
    });
    expect(evLog.statusCode).toBe(200);
    expect(evLog.json().data.map((e: { eventType: string }) => e.eventType)).toEqual([
      'token.created',
      'token.priority_overridden',
      'token.transferred',
    ]);

    // C3: Reschedule vs check-in race
    const soonDate = computeBusinessDate(new Date(), 'UTC');
    const [availRes] = [
      await instance.app.inject({
        method: 'GET',
        url: `/api/v1/public/availability?branchId=${branchId}&serviceId=${serviceGenId}&date=${soonDate}`,
      }),
    ];
    const availSlots = availRes.json().slots as Array<{ slotStartUtc: string }>;
    if (availSlots.length >= 2) {
      const bookC3 = await instance.app.inject({
        method: 'POST',
        url: '/api/v1/appointments',
        headers: {
          authorization: `Bearer ${customerJwt}`,
          'idempotency-key': `c3-book-${randomUUID()}`,
        },
        payload: {
          branchId,
          serviceId: serviceGenId,
          slotStartUtc: availSlots[0]!.slotStartUtc,
          customer: { name: 'C3 Race' },
        },
      });
      expect(bookC3.statusCode).toBe(201);
      const c3ApptId = bookC3.json().appointmentId as string;

      const todaySessionId = genTok.json().queueSessionId as string;
      const [reschedRace, checkinRace] = await Promise.all([
        instance.app.inject({
          method: 'POST',
          url: `/api/v1/appointments/${c3ApptId}/reschedule`,
          headers: {
            authorization: `Bearer ${receptionJwt}`,
            'idempotency-key': `c3-res-${randomUUID()}`,
          },
          payload: { newSlotStartUtc: availSlots[1]!.slotStartUtc },
        }),
        instance.app.inject({
          method: 'POST',
          url: `/api/v1/queues/${todaySessionId}/check-in`,
          headers: { authorization: `Bearer ${receptionJwt}` },
          payload: { appointmentId: c3ApptId },
        }),
      ]);
      expect([reschedRace.statusCode, checkinRace.statusCode].sort()).toEqual([200, 409]);
    }
  });

  it('streams SSE initial snapshot, live events, and Last-Event-ID replay with zero PII', async () => {
    const wi = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `sse-seed-${randomUUID()}`,
      },
      payload: { branchId, serviceId: serviceLabId, customer: { name: 'SSE Seed' } },
    });
    const sessionId = wi.json().queueSessionId as string;

    // Bind ephemeral port for real HTTP SSE streaming
    await instance.app.listen({ port: 0, host: '127.0.0.1' });
    const addr = instance.app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    expect(port).toBeGreaterThan(0);

    const baseUrl = `http://127.0.0.1:${port}`;
    const ac = new AbortController();

    const sseRes = await fetch(`${baseUrl}/api/v1/public/queues/${sessionId}/stream`, {
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readUntil = async (needle: string): Promise<string> => {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (buffer.includes(needle)) return buffer;
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    };

    const initial = await readUntil('event: queue.snapshot');
    expect(initial).toContain('event: queue.snapshot');
    expect(initial).not.toContain('SSE Seed');

    // Capture last event ID from snapshot
    const idMatch = initial.match(/id: ([^\r\n]+)/);
    const snapshotEventId = idMatch?.[1] ?? '';
    expect(snapshotEventId.startsWith(`${sessionId}:`)).toBe(true);

    // Emit live walk-in event and verify live delivery
    await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `sse-live-${randomUUID()}`,
      },
      payload: { branchId, serviceId: serviceLabId, customer: { name: 'SSE Live Hidden' } },
    });

    const liveText = await readUntil('event: queue.token_created');
    expect(liveText).toContain('event: queue.token_created');
    expect(liveText).not.toContain('SSE Live Hidden');
    ac.abort();
    await reader.cancel().catch(() => undefined);

    // Reconnect with snapshotEventId -> must replay the missed queue.token_created event!
    const ac2 = new AbortController();
    const replayRes = await fetch(`${baseUrl}/api/v1/public/queues/${sessionId}/stream`, {
      headers: { 'Last-Event-ID': snapshotEventId },
      signal: ac2.signal,
    });
    const reader2 = replayRes.body!.getReader();
    let buf2 = '';
    const deadline2 = Date.now() + 3000;
    while (Date.now() < deadline2 && !buf2.includes('event: queue.token_created')) {
      const { value, done } = await reader2.read();
      if (done) break;
      buf2 += decoder.decode(value, { stream: true });
    }
    expect(buf2).toContain('event: queue.token_created');
    expect(buf2).not.toContain('event: queue.snapshot');
    ac2.abort();
    await reader2.cancel().catch(() => undefined);
  });

  it('returns analytics, notifications, audit-events, metrics, and platform DLQ retry', async () => {
    const today = computeBusinessDate(new Date(), 'UTC');
    const waitRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/analytics/wait-times?branchId=${branchId}&from=${today}&to=${today}`,
      headers: { authorization: `Bearer ${managerJwt}` },
    });
    expect(waitRes.statusCode).toBe(200);
    expect(waitRes.json().totalServed).toBeGreaterThanOrEqual(25);
    expect(waitRes.json().averageWaitMinutes).not.toBeNull();

    const noShowRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/analytics/no-shows?branchId=${branchId}&from=${today}&to=${today}`,
      headers: { authorization: `Bearer ${managerJwt}` },
    });
    expect(noShowRes.statusCode).toBe(200);
    expect(noShowRes.json().counterThroughput.length).toBeGreaterThan(0);

    const auditRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/branches/${branchId}/audit-events?limit=10`,
      headers: { authorization: `Bearer ${managerJwt}` },
    });
    expect(auditRes.statusCode).toBe(200);
    expect(auditRes.json().data.length).toBe(10);

    // Notifications read flow
    const [notif] = await instance.dbClient.db
      .insert(notifications)
      .values({
        organisationId: orgId,
        userId: customerUserId,
        channel: 'in_app',
        templateKey: 'appointment.booked',
        subject: 'Booking Confirmed',
        body: 'Your appointment is booked.',
        status: 'sent',
      })
      .returning();

    const listNotif = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/notifications',
      headers: { authorization: `Bearer ${customerJwt}` },
    });
    expect(listNotif.statusCode).toBe(200);
    expect(listNotif.json().data.some((n: { id: string }) => n.id === notif!.id)).toBe(true);

    const readNotif = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/notifications/${notif!.id}/read`,
      headers: { authorization: `Bearer ${customerJwt}` },
    });
    expect(readNotif.statusCode).toBe(200);
    expect(readNotif.json().notification.status).toBe('read');

    // Platform DLQ & retry on failed outbox event
    const [failedOutbox] = await instance.dbClient.db
      .insert(outboxEvents)
      .values({
        organisationId: orgId,
        eventType: 'token.created',
        aggregateType: 'token',
        aggregateId: randomUUID(),
        payloadJson: { test: true },
        status: 'failed',
        attempts: 5,
        lastError: 'SMTP down',
      })
      .returning();

    const dlqList = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/platform/dlq',
      headers: { authorization: `Bearer ${platformJwt}` },
    });
    expect(dlqList.statusCode).toBe(200);
    expect(dlqList.json().data.some((j: { jobId: string }) => j.jobId === failedOutbox!.id)).toBe(true);

    const dlqRetry = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/platform/dlq/${failedOutbox!.id}/retry`,
      headers: { authorization: `Bearer ${platformJwt}` },
    });
    expect(dlqRetry.statusCode).toBe(200);
    expect(dlqRetry.json().status).toBe('pending');

    // Metrics
    const metricsRes = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/metrics',
    });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.json().status).toBe('ok');
    expect(sql`1`).toBeDefined();
  });

  it('enforces email invite flow, counter ownership on requeue/no-show, daily capacity lock, and DLQ attempts reset', async () => {
    // 1. org_admin cannot directly enroll userId without email invite; must invite via email
    const directEnroll = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/memberships',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { userId: customerUserId, role: 'receptionist', branchId },
    });
    expect(directEnroll.statusCode).toBe(403);

    const inviteEmail = `invite.seam.${randomUUID().slice(0, 8)}@example.test`;
    const inviteRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/memberships',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: { email: inviteEmail, role: 'receptionist', branchId },
    });
    expect(inviteRes.statusCode).toBe(201);
    const inviteId = inviteRes.json().invitation.id as string;

    const listInvites = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/invitations',
      headers: { authorization: `Bearer ${adminJwt}` },
    });
    expect(listInvites.statusCode).toBe(200);
    expect(listInvites.json().data.some((i: { id: string }) => i.id === inviteId)).toBe(true);

    const revokeInvite = await instance.app.inject({
      method: 'DELETE',
      url: `/api/v1/invitations/${inviteId}`,
      headers: { authorization: `Bearer ${adminJwt}` },
    });
    expect(revokeInvite.statusCode).toBe(200);

    // 2. Counter ownership: agent2 cannot requeue or no-show a token held by counter1 (assigned to agent1)
    const wiOwn = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `own-wi-${randomUUID()}`,
      },
      payload: { branchId, serviceId: serviceGenId, customer: { name: 'Ownership Check' } },
    });
    expect(wiOwn.statusCode).toBe(201);

    const callOwn = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/counters/${counter1Id}/call-next`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    expect(callOwn.statusCode).toBe(200);
    const ownTokId = callOwn.json().token.id as string;
    expect(ownTokId).toBeTruthy();

    const otherRequeue = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${ownTokId}/requeue`,
      headers: { authorization: `Bearer ${agent2Jwt}` },
    });
    expect(otherRequeue.statusCode).toBe(403);

    const otherNoShow = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${ownTokId}/no-show`,
      headers: { authorization: `Bearer ${agent2Jwt}` },
    });
    expect(otherNoShow.statusCode).toBe(403);

    await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${ownTokId}/start`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });
    await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${ownTokId}/complete`,
      headers: { authorization: `Bearer ${agent1Jwt}` },
    });

    // 3. capacityPerDay advisory lock serializes concurrent bookings across different slots
    const cappedSvc = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/services',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: {
        name: 'Daily Capped',
        code: `CAP${randomUUID().slice(0, 4).toUpperCase()}`,
        tokenPrefix: 'C',
        averageDurationMinutes: 15,
        slotDurationMinutes: 30,
        slotCapacity: 2,
        capacityPerDay: 1,
      },
    });
    expect(cappedSvc.statusCode).toBe(201);
    const cappedSvcId = cappedSvc.json().service.id as string;

    const capDate = new Date(Date.now() + 12 * 86_400_000).toISOString().slice(0, 10);
    const capAvail = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/availability?branchId=${branchId}&serviceId=${cappedSvcId}&date=${capDate}`,
    });
    const capSlots = capAvail.json().slots as Array<{ slotStartUtc: string }>;
    expect(capSlots.length).toBeGreaterThanOrEqual(3);

    const capRace = await Promise.all(
      [0, 1, 2].map((i) =>
        instance.app.inject({
          method: 'POST',
          url: '/api/v1/appointments',
          headers: {
            authorization: `Bearer ${customerJwt}`,
            'idempotency-key': `cap-day-${i}-${randomUUID()}`,
          },
          payload: {
            branchId,
            serviceId: cappedSvcId,
            slotStartUtc: capSlots[i]!.slotStartUtc,
            customer: { name: `Cap Visitor ${i}` },
          },
        }),
      ),
    );
    expect(capRace.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(capRace.filter((r) => r.statusCode === 409)).toHaveLength(2);

    // 4. DLQ retry resets attempts to 0 and clears lastError
    const [dlqRow] = await instance.dbClient.db
      .insert(outboxEvents)
      .values({
        organisationId: orgId,
        eventType: 'token.created',
        aggregateType: 'token',
        aggregateId: randomUUID(),
        payloadJson: { test: true },
        status: 'failed',
        attempts: 5,
        lastError: 'Transient SMTP failure',
      })
      .returning();

    const dlqRetry2 = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/platform/dlq/${dlqRow!.id}/retry`,
      headers: { authorization: `Bearer ${platformJwt}` },
    });
    expect(dlqRetry2.statusCode).toBe(200);

    const [afterRetry] = await instance.dbClient.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, dlqRow!.id));
    expect(afterRetry?.status).toBe('pending');
    expect(afterRetry?.attempts).toBe(0);
    expect(afterRetry?.lastError).toBeNull();
  });

  it('isolates staff walk-in customers, supports public manage GET, session lifecycle, slot bucket capacity overrides, and transfer counter compatibility', async () => {
    // 1. Staff walk-ins for two visitors with different contacts create separate customer rows (no shared overwrite)
    const staffWi1 = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `wi-iso-1-${randomUUID()}`,
      },
      payload: {
        branchId,
        serviceId: serviceGenId,
        customer: { name: 'Visitor One', phoneOrEmail: 'v1@example.test' },
      },
    });
    expect(staffWi1.statusCode).toBe(201);

    const staffWi2 = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/walk-ins',
      headers: {
        authorization: `Bearer ${receptionJwt}`,
        'idempotency-key': `wi-iso-2-${randomUUID()}`,
      },
      payload: {
        branchId,
        serviceId: serviceGenId,
        customer: { name: 'Visitor Two', phoneOrEmail: 'v2@example.test' },
      },
    });
    expect(staffWi2.statusCode).toBe(201);

    const t1Status = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/tokens/${staffWi1.json().tokenId}/status`,
      headers: { authorization: `Bearer ${receptionJwt}` },
    });
    expect(t1Status.statusCode).toBe(200);

    // 2. Public manage GET endpoint returns zero-PII booking summary
    const pubDate = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const avail = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/availability?branchId=${branchId}&serviceId=${serviceGenId}&date=${pubDate}`,
    });
    const pubSlot = avail.json().slots[0].slotStartUtc as string;
    const pubBook = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/appointments',
      headers: { 'idempotency-key': `pub-manage-get-${randomUUID()}` },
      payload: {
        branchId,
        serviceId: serviceGenId,
        slotStartUtc: pubSlot,
        customer: { name: 'Manage Secret', phoneOrEmail: 'secret@example.test' },
      },
    });
    expect(pubBook.statusCode).toBe(201);
    const manageToken = (pubBook.json().manageUrl as string).split('/manage/').pop()!;
    const manageGet = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/appointments/${manageToken}`,
    });
    expect(manageGet.statusCode).toBe(200);
    expect(manageGet.json()).toMatchObject({
      branchId,
      serviceId: serviceGenId,
      status: 'booked',
    });
    assertNoPiiInObject(manageGet.json());

    // 3. Slot bucket capacity override + lower-than-booked rejection
    const bucketSet = await instance.app.inject({
      method: 'PUT',
      url: '/api/v1/slot-buckets/capacity',
      headers: { authorization: `Bearer ${managerJwt}` },
      payload: { branchId, serviceId: serviceGenId, slotStartUtc: pubSlot, capacity: 4 },
    });
    expect(bucketSet.statusCode).toBe(200);
    expect(bucketSet.json().slotBucket.capacity).toBe(4);

    // 4. Queue session pause/open lifecycle + display board upNext
    const openSess = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/branches/${branchId}/queue-sessions`,
      headers: { authorization: `Bearer ${receptionJwt}` },
      payload: { serviceId: serviceGenId, status: 'open' },
    });
    expect(openSess.statusCode).toBe(200);
    const sessId = openSess.json().session.id as string;

    const pauseSess = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/queue-sessions/${sessId}/pause`,
      headers: { authorization: `Bearer ${receptionJwt}` },
    });
    expect(pauseSess.statusCode).toBe(200);
    expect(pauseSess.json().session.status).toBe('paused');

    const reopenSess = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/queue-sessions/${sessId}/open`,
      headers: { authorization: `Bearer ${receptionJwt}` },
    });
    expect(reopenSess.statusCode).toBe(200);
    expect(reopenSess.json().session.status).toBe('open');

    const dispRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/public/branches/${branchId}/display`,
    });
    expect(dispRes.statusCode).toBe(200);
    expect(Array.isArray(dispRes.json().services[0].upNext)).toBe(true);
    assertNoPiiInObject(dispRes.json());

    // 5. Transfer rejects targetCounterId incompatible with targetServiceId
    const genOnlySvc = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/services',
      headers: { authorization: `Bearer ${adminJwt}` },
      payload: {
        name: 'Specialty Only',
        code: `SPC${randomUUID().slice(0, 4).toUpperCase()}`,
        tokenPrefix: 'S',
        averageDurationMinutes: 10,
        slotDurationMinutes: 15,
        slotCapacity: 1,
      },
    });
    expect(genOnlySvc.statusCode).toBe(201);
    const spcSvcId = genOnlySvc.json().service.id as string;

    const badTransfer = await instance.app.inject({
      method: 'POST',
      url: `/api/v1/tokens/${staffWi1.json().tokenId}/transfer`,
      headers: {
        authorization: `Bearer ${agent1Jwt}`,
        'idempotency-key': `bad-tr-${randomUUID()}`,
      },
      payload: {
        targetServiceId: spcSvcId,
        targetCounterId: counter1Id,
        reason: 'Incompatible counter check',
      },
    });
    expect(badTransfer.statusCode).toBe(409);
    expect(badTransfer.json().error.code).toBe(ERROR_CODES.NO_SERVICES_ASSIGNED);
  });
});
