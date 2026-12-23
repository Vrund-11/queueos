import {
  ERROR_CODES,
  MEMBERSHIP_STATUS_ENUM,
  ROLE_ENUM,
  createBranchSchema,
  createCounterSchema,
  createHolidaySchema,
  createServiceSchema,
  putOperatingHoursSchema,
  updateBranchSchema,
  updateCounterSchema,
  updateQueuePolicySchema,
  updateServiceSchema,
  uuidSchema,
} from '@queueos/contracts';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import {
  branches,
  counterServices,
  counters,
  holidays,
  memberships,
  operatingHours,
  queuePolicies,
  services,
  users,
} from '../../db/schema/index.js';
import {
  requireActiveTenantOrgId,
  resolveActorRoleForScope,
} from '../../lib/auth-helpers.js';
import { AppError } from '../../lib/errors.js';
import { getPgErrorCode } from '../../lib/queue-tx.js';
import { createAuthenticatePreHandler } from '../../plugins/auth.js';

const branchParamSchema = z.object({ branchId: uuidSchema });
const serviceParamSchema = z.object({ serviceId: uuidSchema });
const counterParamSchema = z.object({ counterId: uuidSchema });
const holidayParamSchema = z.object({ holidayId: uuidSchema });
const policyParamSchema = z.object({ policyId: uuidSchema });
const membershipParamSchema = z.object({ membershipId: uuidSchema });

const countersQuerySchema = z.object({ branchId: uuidSchema.optional() });
const holidaysQuerySchema = z.object({ branchId: uuidSchema.optional() });
const policiesQuerySchema = z.object({ branchId: uuidSchema.optional() });

const createQueuePolicySchema = updateQueuePolicySchema.extend({
  branchId: uuidSchema,
  serviceId: uuidSchema.nullable().optional(),
});

const createMembershipSchema = z
  .object({
    userId: uuidSchema,
    branchId: uuidSchema.nullable().optional(),
    role: z.enum(ROLE_ENUM),
  })
  .strict();

const updateMembershipSchema = z
  .object({
    branchId: uuidSchema.nullable().optional(),
    role: z.enum(ROLE_ENUM).optional(),
    status: z.enum(MEMBERSHIP_STATUS_ENUM).optional(),
  })
  .strict();

export function registerCatalogRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  // Branches
  app.get('/api/v1/branches', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null);

    const rows = await db
      .select()
      .from(branches)
      .where(and(eq(branches.organisationId, orgId), isNull(branches.deletedAt)))
      .orderBy(asc(branches.name));

    return reply.status(200).send({ data: rows });
  });

  app.post('/api/v1/branches', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null, ['org_admin']);

    const body = createBranchSchema.parse(request.body);
    try {
      const [created] = await db
        .insert(branches)
        .values({
          organisationId: orgId,
          name: body.name,
          slug: body.slug,
          address: body.address ?? null,
          timezone: body.timezone,
          status: 'active',
        })
        .returning();
      return reply.status(201).send({ branch: created });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Branch slug already exists in organisation');
      }
      throw err;
    }
  });

  app.patch('/api/v1/branches/:branchId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { branchId } = branchParamSchema.parse(request.params);
    const body = updateBranchSchema.parse(request.body);

    const [existing] = await db
      .select()
      .from(branches)
      .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, existing.id, ['org_admin']);

    const [updated] = await db
      .update(branches)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        updatedAt: new Date(),
      })
      .where(eq(branches.id, existing.id))
      .returning();

    return reply.status(200).send({ branch: updated });
  });

  app.delete('/api/v1/branches/:branchId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { branchId } = branchParamSchema.parse(request.params);

    const [existing] = await db
      .select()
      .from(branches)
      .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, existing.id, ['org_admin']);

    await db
      .update(branches)
      .set({ status: 'inactive', deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(branches.id, existing.id));

    return reply.status(200).send({ ok: true });
  });

  // Services
  app.get('/api/v1/services', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null);

    const rows = await db
      .select()
      .from(services)
      .where(and(eq(services.organisationId, orgId), isNull(services.deletedAt)))
      .orderBy(asc(services.name));

    return reply.status(200).send({ data: rows });
  });

  app.post('/api/v1/services', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null, ['org_admin']);

    const body = createServiceSchema.parse(request.body);
    try {
      const [created] = await db
        .insert(services)
        .values({
          organisationId: orgId,
          name: body.name,
          code: body.code,
          tokenPrefix: body.tokenPrefix,
          averageDurationMinutes: body.averageDurationMinutes,
          slotDurationMinutes: body.slotDurationMinutes,
          slotCapacity: body.slotCapacity,
          capacityPerDay: body.capacityPerDay ?? null,
          priorityConfigJson: body.priorityConfigJson,
          active: true,
        })
        .returning();
      return reply.status(201).send({ service: created });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Service code already exists in organisation');
      }
      throw err;
    }
  });

  app.patch('/api/v1/services/:serviceId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { serviceId } = serviceParamSchema.parse(request.params);
    const body = updateServiceSchema.parse(request.body);

    const [existing] = await db
      .select()
      .from(services)
      .where(and(eq(services.id, serviceId), isNull(services.deletedAt)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, null, ['org_admin']);

    try {
      const [updated] = await db
        .update(services)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.code !== undefined ? { code: body.code } : {}),
          ...(body.tokenPrefix !== undefined ? { tokenPrefix: body.tokenPrefix } : {}),
          ...(body.averageDurationMinutes !== undefined
            ? { averageDurationMinutes: body.averageDurationMinutes }
            : {}),
          ...(body.slotDurationMinutes !== undefined
            ? { slotDurationMinutes: body.slotDurationMinutes }
            : {}),
          ...(body.slotCapacity !== undefined ? { slotCapacity: body.slotCapacity } : {}),
          ...(body.capacityPerDay !== undefined ? { capacityPerDay: body.capacityPerDay } : {}),
          ...(body.priorityConfigJson !== undefined
            ? { priorityConfigJson: body.priorityConfigJson }
            : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
          updatedAt: new Date(),
        })
        .where(eq(services.id, existing.id))
        .returning();

      return reply.status(200).send({ service: updated });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Service code already exists in organisation');
      }
      throw err;
    }
  });

  app.delete('/api/v1/services/:serviceId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { serviceId } = serviceParamSchema.parse(request.params);

    const [existing] = await db
      .select()
      .from(services)
      .where(and(eq(services.id, serviceId), isNull(services.deletedAt)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, null, ['org_admin']);

    await db
      .update(services)
      .set({ active: false, deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(services.id, existing.id));

    return reply.status(200).send({ ok: true });
  });

  // Counters
  app.get('/api/v1/counters', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    const { branchId } = countersQuerySchema.parse(request.query);
    resolveActorRoleForScope(auth, orgId, branchId ?? null);

    const conditions = [eq(counters.organisationId, orgId), isNull(counters.deletedAt)];
    if (branchId) {
      conditions.push(eq(counters.branchId, branchId));
    }

    const rows = await db
      .select()
      .from(counters)
      .where(and(...conditions))
      .orderBy(asc(counters.counterNumber));

    const svcLinks = await db
      .select({ counterId: counterServices.counterId, serviceId: counterServices.serviceId })
      .from(counterServices)
      .where(eq(counterServices.organisationId, orgId));

    const servicesByCounter = new Map<string, string[]>();
    for (const link of svcLinks) {
      const list = servicesByCounter.get(link.counterId) ?? [];
      list.push(link.serviceId);
      servicesByCounter.set(link.counterId, list);
    }

    return reply.status(200).send({
      data: rows.map((c) => ({
        ...c,
        serviceIds: servicesByCounter.get(c.id) ?? [],
      })),
    });
  });

  app.post('/api/v1/counters', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const body = createCounterSchema.parse(request.body);

    const [branch] = await db
      .select()
      .from(branches)
      .where(and(eq(branches.id, body.branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!branch) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    resolveActorRoleForScope(auth, branch.organisationId, branch.id, ['branch_manager', 'org_admin']);

    if (body.serviceIds.length > 0) {
      const validServices = await db
        .select({ id: services.id })
        .from(services)
        .where(and(eq(services.organisationId, branch.organisationId), isNull(services.deletedAt)));
      const validSet = new Set(validServices.map((s) => s.id));
      for (const sId of body.serviceIds) {
        if (!validSet.has(sId)) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
        }
      }
    }

    try {
      const created = await db.transaction(async (tx) => {
        const [counter] = await tx
          .insert(counters)
          .values({
            organisationId: branch.organisationId,
            branchId: branch.id,
            name: body.name,
            counterNumber: body.counterNumber,
            status: 'closed',
            active: true,
          })
          .returning();

        if (body.serviceIds.length > 0) {
          await tx.insert(counterServices).values(
            body.serviceIds.map((serviceId) => ({
              counterId: counter!.id,
              serviceId,
              organisationId: branch.organisationId,
            })),
          );
        }

        return { ...counter!, serviceIds: body.serviceIds };
      });

      return reply.status(201).send({ counter: created });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Counter number already exists in branch');
      }
      throw err;
    }
  });

  app.patch('/api/v1/counters/:counterId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { counterId } = counterParamSchema.parse(request.params);
    const body = updateCounterSchema.parse(request.body);

    const [existing] = await db
      .select()
      .from(counters)
      .where(and(eq(counters.id, counterId), isNull(counters.deletedAt)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, existing.branchId, [
      'branch_manager',
      'org_admin',
    ]);

    if (body.status === 'closed' && existing.activeTokenId !== null) {
      throw new AppError(409, ERROR_CODES.COUNTER_BUSY, 'Cannot close counter while holding an active token');
    }

    if (body.serviceIds) {
      const validServices = await db
        .select({ id: services.id })
        .from(services)
        .where(and(eq(services.organisationId, existing.organisationId), isNull(services.deletedAt)));
      const validSet = new Set(validServices.map((s) => s.id));
      for (const sId of body.serviceIds) {
        if (!validSet.has(sId)) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
        }
      }
    }

    const updated = await db.transaction(async (tx) => {
      const [row] = await tx
        .update(counters)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
          ...(body.assignedUserId !== undefined ? { assignedUserId: body.assignedUserId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(counters.id, existing.id))
        .returning();

      if (body.serviceIds !== undefined) {
        await tx.delete(counterServices).where(eq(counterServices.counterId, existing.id));
        if (body.serviceIds.length > 0) {
          await tx.insert(counterServices).values(
            body.serviceIds.map((serviceId) => ({
              counterId: existing.id,
              serviceId,
              organisationId: existing.organisationId,
            })),
          );
        }
      }

      const links = await tx
        .select({ serviceId: counterServices.serviceId })
        .from(counterServices)
        .where(eq(counterServices.counterId, existing.id));

      return { ...row!, serviceIds: links.map((l) => l.serviceId) };
    });

    return reply.status(200).send({ counter: updated });
  });

  app.delete('/api/v1/counters/:counterId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { counterId } = counterParamSchema.parse(request.params);

    const [existing] = await db
      .select()
      .from(counters)
      .where(and(eq(counters.id, counterId), isNull(counters.deletedAt)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, existing.branchId, [
      'branch_manager',
      'org_admin',
    ]);

    if (existing.activeTokenId !== null) {
      throw new AppError(409, ERROR_CODES.COUNTER_BUSY, 'Cannot delete counter while holding an active token');
    }

    await db
      .update(counters)
      .set({ active: false, status: 'closed', deletedAt: new Date(), updatedAt: new Date() })
      .where(eq(counters.id, existing.id));

    return reply.status(200).send({ ok: true });
  });

  // Operating Hours
  app.get(
    '/api/v1/branches/:branchId/operating-hours',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { branchId } = branchParamSchema.parse(request.params);

      const [branch] = await db
        .select()
        .from(branches)
        .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      resolveActorRoleForScope(auth, branch.organisationId, branch.id);

      const rows = await db
        .select()
        .from(operatingHours)
        .where(eq(operatingHours.branchId, branch.id))
        .orderBy(asc(operatingHours.weekday));

      return reply.status(200).send({ data: rows });
    },
  );

  app.put(
    '/api/v1/branches/:branchId/operating-hours',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { branchId } = branchParamSchema.parse(request.params);
      const body = putOperatingHoursSchema.parse(request.body);

      const [branch] = await db
        .select()
        .from(branches)
        .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      resolveActorRoleForScope(auth, branch.organisationId, branch.id, [
        'branch_manager',
        'org_admin',
      ]);

      const now = new Date();
      await db.transaction(async (tx) => {
        for (const entry of body.hours) {
          await tx
            .insert(operatingHours)
            .values({
              organisationId: branch.organisationId,
              branchId: branch.id,
              weekday: entry.weekday,
              isClosed: entry.isClosed,
              opensAt: entry.isClosed ? null : (entry.opensAt ?? null),
              closesAt: entry.isClosed ? null : (entry.closesAt ?? null),
              breakPeriodsJson: entry.isClosed ? [] : entry.breakPeriods,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [operatingHours.branchId, operatingHours.weekday],
              set: {
                isClosed: entry.isClosed,
                opensAt: entry.isClosed ? null : (entry.opensAt ?? null),
                closesAt: entry.isClosed ? null : (entry.closesAt ?? null),
                breakPeriodsJson: entry.isClosed ? [] : entry.breakPeriods,
                updatedAt: now,
              },
            });
        }
      });

      const updated = await db
        .select()
        .from(operatingHours)
        .where(eq(operatingHours.branchId, branch.id))
        .orderBy(asc(operatingHours.weekday));

      return reply.status(200).send({ data: updated });
    },
  );

  // Holidays
  app.get('/api/v1/holidays', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    const { branchId } = holidaysQuerySchema.parse(request.query);
    resolveActorRoleForScope(auth, orgId, branchId ?? null);

    const conds = [eq(holidays.organisationId, orgId)];
    if (branchId) {
      conds.push(eq(holidays.branchId, branchId));
    }

    const rows = await db
      .select()
      .from(holidays)
      .where(and(...conds))
      .orderBy(asc(holidays.holidayDate));

    return reply.status(200).send({ data: rows });
  });

  app.post('/api/v1/holidays', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    const body = createHolidaySchema.parse(request.body);

    if (body.branchId) {
      const [branch] = await db
        .select({ id: branches.id, organisationId: branches.organisationId })
        .from(branches)
        .where(and(eq(branches.id, body.branchId), isNull(branches.deletedAt)))
        .limit(1);
      if (!branch || branch.organisationId !== orgId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }
      resolveActorRoleForScope(auth, orgId, branch.id, ['branch_manager', 'org_admin']);
    } else {
      resolveActorRoleForScope(auth, orgId, null, ['branch_manager', 'org_admin']);
    }

    try {
      const [created] = await db
        .insert(holidays)
        .values({
          organisationId: orgId,
          branchId: body.branchId ?? null,
          holidayDate: body.holidayDate,
          name: body.name,
          isFullDay: body.isFullDay,
          closedFrom: body.isFullDay ? null : (body.closedFrom ?? null),
          closedUntil: body.isFullDay ? null : (body.closedUntil ?? null),
        })
        .returning();

      return reply.status(201).send({ holiday: created });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Holiday already exists for this date and scope');
      }
      throw err;
    }
  });

  app.delete('/api/v1/holidays/:holidayId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { holidayId } = holidayParamSchema.parse(request.params);

    const [existing] = await db
      .select()
      .from(holidays)
      .where(eq(holidays.id, holidayId))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Holiday not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, existing.branchId, [
      'branch_manager',
      'org_admin',
    ]);

    await db.delete(holidays).where(eq(holidays.id, existing.id));
    return reply.status(200).send({ ok: true });
  });

  // Queue Policies
  app.get('/api/v1/queue-policies', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    const { branchId } = policiesQuerySchema.parse(request.query);
    resolveActorRoleForScope(auth, orgId, branchId ?? null);

    const conds = [eq(queuePolicies.organisationId, orgId), eq(queuePolicies.active, true)];
    if (branchId) {
      conds.push(eq(queuePolicies.branchId, branchId));
    }

    const rows = await db.select().from(queuePolicies).where(and(...conds));
    return reply.status(200).send({ data: rows });
  });

  app.post('/api/v1/queue-policies', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const body = createQueuePolicySchema.parse(request.body);

    const [branch] = await db
      .select({ id: branches.id, organisationId: branches.organisationId })
      .from(branches)
      .where(and(eq(branches.id, body.branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!branch) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    resolveActorRoleForScope(auth, branch.organisationId, branch.id, [
      'branch_manager',
      'org_admin',
    ]);

    if (body.serviceId) {
      const [svc] = await db
        .select({ id: services.id })
        .from(services)
        .where(
          and(
            eq(services.id, body.serviceId),
            eq(services.organisationId, branch.organisationId),
            isNull(services.deletedAt),
          ),
        )
        .limit(1);
      if (!svc) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
      }
    }

    try {
      const [created] = await db
        .insert(queuePolicies)
        .values({
          organisationId: branch.organisationId,
          branchId: branch.id,
          serviceId: body.serviceId ?? null,
          ...(body.orderingMode !== undefined ? { orderingMode: body.orderingMode } : {}),
          ...(body.appointmentPriorityBoost !== undefined
            ? { appointmentPriorityBoost: body.appointmentPriorityBoost }
            : {}),
          ...(body.accessibilityPriorityBoost !== undefined
            ? { accessibilityPriorityBoost: body.accessibilityPriorityBoost }
            : {}),
          ...(body.maxQueueCapacity !== undefined ? { maxQueueCapacity: body.maxQueueCapacity } : {}),
          ...(body.allowPublicWalkIn !== undefined ? { allowPublicWalkIn: body.allowPublicWalkIn } : {}),
          ...(body.allowRequeueOnNotReady !== undefined
            ? { allowRequeueOnNotReady: body.allowRequeueOnNotReady }
            : {}),
          ...(body.maxRequeueCount !== undefined ? { maxRequeueCount: body.maxRequeueCount } : {}),
          ...(body.noShowGraceSeconds !== undefined ? { noShowGraceSeconds: body.noShowGraceSeconds } : {}),
          ...(body.checkinEarlyMinutes !== undefined
            ? { checkinEarlyMinutes: body.checkinEarlyMinutes }
            : {}),
          ...(body.checkinLateGraceMinutes !== undefined
            ? { checkinLateGraceMinutes: body.checkinLateGraceMinutes }
            : {}),
          ...(body.cancelCutoffMinutes !== undefined
            ? { cancelCutoffMinutes: body.cancelCutoffMinutes }
            : {}),
          ...(body.rescheduleCutoffMinutes !== undefined
            ? { rescheduleCutoffMinutes: body.rescheduleCutoffMinutes }
            : {}),
          ...(body.dstAmbiguousPolicy !== undefined
            ? { dstAmbiguousPolicy: body.dstAmbiguousPolicy }
            : {}),
          ...(body.transferPolicyJson !== undefined
            ? { transferPolicyJson: body.transferPolicyJson }
            : {}),
          ...(body.slaTargetWaitMinutes !== undefined
            ? { slaTargetWaitMinutes: body.slaTargetWaitMinutes }
            : {}),
          ruleVersion: 1,
          active: true,
        })
        .returning();

      return reply.status(201).send({ policy: created });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Active queue policy already exists for scope');
      }
      throw err;
    }
  });

  app.put('/api/v1/queue-policies/:policyId', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { policyId } = policyParamSchema.parse(request.params);
    const body = updateQueuePolicySchema.parse(request.body);

    const [existing] = await db
      .select()
      .from(queuePolicies)
      .where(eq(queuePolicies.id, policyId))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Queue policy not found');
    }

    resolveActorRoleForScope(auth, existing.organisationId, existing.branchId, [
      'branch_manager',
      'org_admin',
    ]);

    const [updated] = await db
      .update(queuePolicies)
      .set({
        ...(body.orderingMode !== undefined ? { orderingMode: body.orderingMode } : {}),
        ...(body.appointmentPriorityBoost !== undefined
          ? { appointmentPriorityBoost: body.appointmentPriorityBoost }
          : {}),
        ...(body.accessibilityPriorityBoost !== undefined
          ? { accessibilityPriorityBoost: body.accessibilityPriorityBoost }
          : {}),
        ...(body.maxQueueCapacity !== undefined ? { maxQueueCapacity: body.maxQueueCapacity } : {}),
        ...(body.allowPublicWalkIn !== undefined ? { allowPublicWalkIn: body.allowPublicWalkIn } : {}),
        ...(body.allowRequeueOnNotReady !== undefined
          ? { allowRequeueOnNotReady: body.allowRequeueOnNotReady }
          : {}),
        ...(body.maxRequeueCount !== undefined ? { maxRequeueCount: body.maxRequeueCount } : {}),
        ...(body.noShowGraceSeconds !== undefined ? { noShowGraceSeconds: body.noShowGraceSeconds } : {}),
        ...(body.checkinEarlyMinutes !== undefined
          ? { checkinEarlyMinutes: body.checkinEarlyMinutes }
          : {}),
        ...(body.checkinLateGraceMinutes !== undefined
          ? { checkinLateGraceMinutes: body.checkinLateGraceMinutes }
          : {}),
        ...(body.cancelCutoffMinutes !== undefined
          ? { cancelCutoffMinutes: body.cancelCutoffMinutes }
          : {}),
        ...(body.rescheduleCutoffMinutes !== undefined
          ? { rescheduleCutoffMinutes: body.rescheduleCutoffMinutes }
          : {}),
        ...(body.dstAmbiguousPolicy !== undefined
          ? { dstAmbiguousPolicy: body.dstAmbiguousPolicy }
          : {}),
        ...(body.transferPolicyJson !== undefined
          ? { transferPolicyJson: body.transferPolicyJson }
          : {}),
        ...(body.slaTargetWaitMinutes !== undefined
          ? { slaTargetWaitMinutes: body.slaTargetWaitMinutes }
          : {}),
        ruleVersion: sql`${queuePolicies.ruleVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(queuePolicies.id, existing.id))
      .returning();

    return reply.status(200).send({ policy: updated });
  });

  // Memberships
  app.get('/api/v1/memberships', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null, ['org_admin', 'branch_manager']);

    const rows = await db
      .select({
        id: memberships.id,
        userId: memberships.userId,
        organisationId: memberships.organisationId,
        branchId: memberships.branchId,
        role: memberships.role,
        status: memberships.status,
        email: users.email,
        fullName: users.fullName,
        createdAt: memberships.createdAt,
      })
      .from(memberships)
      .innerJoin(users, eq(memberships.userId, users.id))
      .where(eq(memberships.organisationId, orgId))
      .orderBy(asc(users.fullName));

    return reply.status(200).send({ data: rows });
  });

  app.post('/api/v1/memberships', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null, ['org_admin']);

    const body = createMembershipSchema.parse(request.body);

    const [targetUser] = await db
      .select({ id: users.id, isPlatformAdmin: users.isPlatformAdmin })
      .from(users)
      .where(and(eq(users.id, body.userId), isNull(users.deletedAt)))
      .limit(1);

    if (!targetUser || targetUser.isPlatformAdmin) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
    }

    if (body.branchId) {
      const [branch] = await db
        .select({ id: branches.id })
        .from(branches)
        .where(
          and(
            eq(branches.id, body.branchId),
            eq(branches.organisationId, orgId),
            isNull(branches.deletedAt),
          ),
        )
        .limit(1);
      if (!branch) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }
    }

    try {
      const [created] = await db
        .insert(memberships)
        .values({
          userId: body.userId,
          organisationId: orgId,
          branchId: body.branchId ?? null,
          role: body.role,
          status: 'active',
        })
        .returning();

      return reply.status(201).send({ membership: created });
    } catch (err) {
      if (getPgErrorCode(err) === '23505') {
        throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Active membership already exists');
      }
      throw err;
    }
  });

  app.patch(
    '/api/v1/memberships/:membershipId',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { membershipId } = membershipParamSchema.parse(request.params);
      const body = updateMembershipSchema.parse(request.body);

      const [existing] = await db
        .select()
        .from(memberships)
        .where(eq(memberships.id, membershipId))
        .limit(1);

      if (!existing) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Membership not found');
      }

      resolveActorRoleForScope(auth, existing.organisationId, null, ['org_admin']);

      if (body.branchId) {
        const [branch] = await db
          .select({ id: branches.id })
          .from(branches)
          .where(
            and(
              eq(branches.id, body.branchId),
              eq(branches.organisationId, existing.organisationId),
              isNull(branches.deletedAt),
            ),
          )
          .limit(1);
        if (!branch) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
        }
      }

      const [updated] = await db
        .update(memberships)
        .set({
          ...(body.branchId !== undefined ? { branchId: body.branchId } : {}),
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          updatedAt: new Date(),
        })
        .where(eq(memberships.id, existing.id))
        .returning();

      return reply.status(200).send({ membership: updated });
    },
  );
}
