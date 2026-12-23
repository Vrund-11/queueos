import {
  ERROR_CODES,
  MEMBERSHIP_STATUS_ENUM,
  ROLE_ENUM,
  createBranchSchema,
  createCounterSchema,
  createHolidaySchema,
  createServiceSchema,
  isoDateSchema,
  overrideSlotBucketSchema,
  putOperatingHoursSchema,
  updateBranchSchema,
  updateCounterSchema,
  updateQueuePolicySchema,
  updateServiceSchema,
  uuidSchema,
} from '@queueos/contracts';
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import {
  appointments,
  branches,
  counterServices,
  counters,
  holidays,
  invitations,
  memberships,
  operatingHours,
  organisations,
  outboxEvents,
  queuePolicies,
  services,
  slotBuckets,
  tokens,
  users,
} from '../../db/schema/index.js';
import {
  requireActiveTenantOrgId,
  resolveActorRoleForScope,
} from '../../lib/auth-helpers.js';
import { computeBusinessDate } from '../../lib/dst-slots.js';
import { AppError } from '../../lib/errors.js';
import {
  getPgErrorCode,
  resolveQueuePolicy,
  validateAndResolveBookableSlot,
} from '../../lib/queue-tx.js';
import {
  createAuthenticatePreHandler,
  generateOpaqueToken,
  sha256Hex,
} from '../../plugins/auth.js';

const branchParamSchema = z.object({ branchId: uuidSchema });
const serviceParamSchema = z.object({ serviceId: uuidSchema });
const counterParamSchema = z.object({ counterId: uuidSchema });
const holidayParamSchema = z.object({ holidayId: uuidSchema });
const policyParamSchema = z.object({ policyId: uuidSchema });
const membershipParamSchema = z.object({ membershipId: uuidSchema });
const invitationParamSchema = z.object({ invitationId: uuidSchema });

const countersQuerySchema = z.object({ branchId: uuidSchema.optional() });
const holidaysQuerySchema = z.object({ branchId: uuidSchema.optional() });
const policiesQuerySchema = z.object({ branchId: uuidSchema.optional() });

const createQueuePolicySchema = updateQueuePolicySchema.extend({
  branchId: uuidSchema,
  serviceId: uuidSchema.nullable().optional(),
});

const createMembershipOrInviteSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    userId: uuidSchema.optional(),
    branchId: uuidSchema.nullable().optional(),
    role: z.enum(ROLE_ENUM),
  })
  .strict()
  .refine((v) => v.email !== undefined || v.userId !== undefined, {
    message: 'email is required',
  });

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

    const changingSlotDuration =
      body.slotDurationMinutes !== undefined &&
      body.slotDurationMinutes !== existing.slotDurationMinutes;
    const changingSlotCapacity =
      body.slotCapacity !== undefined && body.slotCapacity !== existing.slotCapacity;

    if (changingSlotDuration || changingSlotCapacity) {
      const [futureBooking] = await db
        .select({ id: appointments.id })
        .from(appointments)
        .where(
          and(
            eq(appointments.serviceId, existing.id),
            inArray(appointments.status, ['booked', 'checked_in']),
            gt(appointments.slotEnd, new Date()),
          ),
        )
        .limit(1);

      if (futureBooking) {
        throw new AppError(
          409,
          ERROR_CODES.INVALID_TRANSITION,
          'Cannot modify slotDurationMinutes or slotCapacity while active future bookings exist',
        );
      }
    }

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

    const orgServices = await db
      .select({ id: services.id, name: services.name, code: services.code })
      .from(services)
      .where(and(eq(services.organisationId, orgId), isNull(services.deletedAt)));
    const serviceMap = new Map(orgServices.map((s) => [s.id, s]));

    const activeTokenIds = rows
      .map((c) => c.activeTokenId)
      .filter((id): id is string => typeof id === 'string');

    const activeTokenRows =
      activeTokenIds.length > 0
        ? await db
            .select({
              id: tokens.id,
              displayCode: tokens.displayCode,
              serviceId: tokens.serviceId,
              serviceName: services.name,
              serviceCode: services.code,
              queueSessionId: tokens.queueSessionId,
              source: tokens.source,
              status: tokens.status,
              priority: tokens.priority,
              priorityReason: tokens.priorityReason,
              requeueCount: tokens.requeueCount,
              counterId: tokens.counterId,
              selectionExplanation: tokens.selectionExplanationJson,
              calledAt: tokens.calledAt,
              servingAt: tokens.servingAt,
              createdAt: tokens.createdAt,
              version: tokens.version,
            })
            .from(tokens)
            .innerJoin(services, eq(tokens.serviceId, services.id))
            .where(inArray(tokens.id, activeTokenIds))
        : [];
    const activeTokenMap = new Map(
      activeTokenRows.map((t) => [
        t.id,
        {
          ...t,
          calledAt: t.calledAt?.toISOString() ?? null,
          servingAt: t.servingAt?.toISOString() ?? null,
          createdAt: t.createdAt.toISOString(),
        },
      ]),
    );

    const branchIds = [...new Set(rows.map((c) => c.branchId))];
    const policyRows =
      branchIds.length > 0
        ? await db
            .select({
              branchId: queuePolicies.branchId,
              noShowGraceSeconds: queuePolicies.noShowGraceSeconds,
              allowRequeueOnNotReady: queuePolicies.allowRequeueOnNotReady,
              maxRequeueCount: queuePolicies.maxRequeueCount,
            })
            .from(queuePolicies)
            .where(
              and(
                inArray(queuePolicies.branchId, branchIds),
                isNull(queuePolicies.serviceId),
                eq(queuePolicies.active, true),
              ),
            )
        : [];
    const policyByBranch = new Map(policyRows.map((p) => [p.branchId, p]));

    const servicesByCounter = new Map<string, string[]>();
    for (const link of svcLinks) {
      const list = servicesByCounter.get(link.counterId) ?? [];
      list.push(link.serviceId);
      servicesByCounter.set(link.counterId, list);
    }

    return reply.status(200).send({
      data: rows.map((c) => {
        const sIds = servicesByCounter.get(c.id) ?? [];
        const boundServices = sIds
          .map((id) => serviceMap.get(id))
          .filter((s): s is { id: string; name: string; code: string } => Boolean(s));
        const bPolicy = policyByBranch.get(c.branchId);
        return {
          ...c,
          serviceIds: sIds,
          services: boundServices,
          activeToken: c.activeTokenId ? (activeTokenMap.get(c.activeTokenId) ?? null) : null,
          noShowGraceSeconds: bPolicy?.noShowGraceSeconds ?? 180,
          allowRequeueOnNotReady: bPolicy?.allowRequeueOnNotReady ?? true,
          maxRequeueCount: bPolicy?.maxRequeueCount ?? 1,
        };
      }),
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

    if (body.assignedUserId !== undefined && body.assignedUserId !== null) {
      const [memberRow] = await db
        .select({ id: memberships.id })
        .from(memberships)
        .innerJoin(users, eq(memberships.userId, users.id))
        .where(
          and(
            eq(memberships.userId, body.assignedUserId),
            eq(memberships.organisationId, existing.organisationId),
            eq(memberships.status, 'active'),
            eq(users.status, 'active'),
            isNull(users.deletedAt),
          ),
        )
        .limit(1);
      if (!memberRow) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Assigned user not found in organisation');
      }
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

      return reply.status(200).send({
        data: rows.map((r) => ({
          weekday: r.weekday,
          isClosed: r.isClosed,
          opensAt: r.opensAt ? r.opensAt.slice(0, 5) : null,
          closesAt: r.closesAt ? r.closesAt.slice(0, 5) : null,
          breakPeriods: r.breakPeriodsJson ?? [],
        })),
      });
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

      return reply.status(200).send({
        data: updated.map((r) => ({
          weekday: r.weekday,
          isClosed: r.isClosed,
          opensAt: r.opensAt ? r.opensAt.slice(0, 5) : null,
          closesAt: r.closesAt ? r.closesAt.slice(0, 5) : null,
          breakPeriods: r.breakPeriodsJson ?? [],
        })),
      });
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
      conds.push(or(eq(holidays.branchId, branchId), isNull(holidays.branchId))!);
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

  // Slot Bucket Capacity Overrides
  app.get('/api/v1/slot-buckets', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const query = z
      .object({
        branchId: uuidSchema,
        serviceId: uuidSchema,
        date: isoDateSchema,
      })
      .parse(request.query);

    const [branch] = await db
      .select()
      .from(branches)
      .where(and(eq(branches.id, query.branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!branch) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    resolveActorRoleForScope(auth, branch.organisationId, branch.id, [
      'branch_manager',
      'org_admin',
    ]);

    const centerMs = Date.parse(`${query.date}T12:00:00Z`);
    const minWindow = new Date(centerMs - 36 * 3_600_000);
    const maxWindow = new Date(centerMs + 36 * 3_600_000);

    const rows = await db
      .select()
      .from(slotBuckets)
      .where(
        and(
          eq(slotBuckets.branchId, branch.id),
          eq(slotBuckets.serviceId, query.serviceId),
          sql`${slotBuckets.slotStart} >= ${minWindow}`,
          sql`${slotBuckets.slotStart} <= ${maxWindow}`,
        ),
      )
      .orderBy(asc(slotBuckets.slotStart));

    const filtered = rows
      .filter((b) => computeBusinessDate(b.slotStart, branch.timezone) === query.date)
      .map((b) => ({
        id: b.id,
        branchId: b.branchId,
        serviceId: b.serviceId,
        slotStartUtc: b.slotStart.toISOString(),
        slotEndUtc: b.slotEnd.toISOString(),
        capacity: b.capacity,
        bookedCount: b.bookedCount,
      }));

    return reply.status(200).send({ data: filtered });
  });

  app.put(
    '/api/v1/slot-buckets/capacity',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const body = overrideSlotBucketSchema.parse(request.body);

      const [branch] = await db
        .select()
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

      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, body.serviceId),
            eq(services.organisationId, branch.organisationId),
            isNull(services.deletedAt),
          ),
        )
        .limit(1);

      if (!service) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
      }

      const policy = await resolveQueuePolicy(db, branch.id, service.id);
      const now = new Date();
      const slot = await validateAndResolveBookableSlot(db, {
        branchId: branch.id,
        organisationId: branch.organisationId,
        branchTimezone: branch.timezone,
        serviceId: service.id,
        slotDurationMinutes: service.slotDurationMinutes,
        slotCapacity: service.slotCapacity,
        capacityPerDay: null,
        slotStartIso: body.slotStartUtc,
        dstAmbiguousPolicy: policy.dstAmbiguousPolicy,
        now,
      });

      const updatedBucket = await db.transaction(async (tx) => {
        await tx
          .insert(slotBuckets)
          .values({
            organisationId: branch.organisationId,
            branchId: branch.id,
            serviceId: service.id,
            slotStart: slot.slotStart,
            slotEnd: slot.slotEnd,
            capacity: body.capacity,
            bookedCount: 0,
          })
          .onConflictDoNothing();

        const [locked] = await tx
          .select()
          .from(slotBuckets)
          .where(
            and(
              eq(slotBuckets.branchId, branch.id),
              eq(slotBuckets.serviceId, service.id),
              eq(slotBuckets.slotStart, slot.slotStart),
            ),
          )
          .for('update')
          .limit(1);

        if (!locked) {
          throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Failed to lock slot bucket');
        }

        if (body.capacity < locked.bookedCount) {
          throw new AppError(
            409,
            ERROR_CODES.INVALID_TRANSITION,
            `Cannot reduce slot capacity (${body.capacity}) below booked count (${locked.bookedCount})`,
            { bookedCount: locked.bookedCount, requestedCapacity: body.capacity },
          );
        }

        const [saved] = await tx
          .update(slotBuckets)
          .set({ capacity: body.capacity, updatedAt: now })
          .where(eq(slotBuckets.id, locked.id))
          .returning();

        return saved!;
      });

      return reply.status(200).send({
        slotBucket: {
          id: updatedBucket.id,
          branchId: updatedBucket.branchId,
          serviceId: updatedBucket.serviceId,
          slotStartUtc: updatedBucket.slotStart.toISOString(),
          slotEndUtc: updatedBucket.slotEnd.toISOString(),
          capacity: updatedBucket.capacity,
          bookedCount: updatedBucket.bookedCount,
        },
      });
    },
  );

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
        branchName: branches.name,
        role: memberships.role,
        status: memberships.status,
        email: users.email,
        fullName: users.fullName,
        createdAt: memberships.createdAt,
      })
      .from(memberships)
      .innerJoin(users, eq(memberships.userId, users.id))
      .leftJoin(branches, eq(memberships.branchId, branches.id))
      .where(eq(memberships.organisationId, orgId))
      .orderBy(asc(users.fullName));

    return reply.status(200).send({ data: rows });
  });

  app.post('/api/v1/memberships', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null, ['org_admin']);

    const body = createMembershipOrInviteSchema.parse(request.body);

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

    // Direct userId enrollment is restricted to platform_admin override; org_admin must invite by email
    if (body.userId && !body.email) {
      if (!auth.isPlatformAdmin) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Direct membership enrollment without user consent is forbidden; send an email invitation instead',
        );
      }

      const [targetUser] = await db
        .select({ id: users.id, isPlatformAdmin: users.isPlatformAdmin })
        .from(users)
        .where(and(eq(users.id, body.userId), isNull(users.deletedAt)))
        .limit(1);

      if (!targetUser || targetUser.isPlatformAdmin) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'User not found');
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
    }

    const emailLower = body.email!.toLowerCase();
    const [targetPlatform] = await db
      .select({ isPlatformAdmin: users.isPlatformAdmin })
      .from(users)
      .where(and(eq(users.email, emailLower), isNull(users.deletedAt)))
      .limit(1);
    if (targetPlatform?.isPlatformAdmin) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Platform administrators cannot be invited to tenant organisations',
      );
    }

    const rawToken = generateOpaqueToken(24);
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 86_400_000);
    const acceptUrl = `${env.WEB_ORIGIN.replace(/\/+$/, '')}/invitations/accept?token=${rawToken}`;
    const [orgRow] = await db
      .select({ name: organisations.name })
      .from(organisations)
      .where(eq(organisations.id, orgId))
      .limit(1);

    const createdInvite = await db.transaction(async (tx) => {
      const [invite] = await tx
        .insert(invitations)
        .values({
          organisationId: orgId,
          branchId: body.branchId ?? null,
          email: emailLower,
          role: body.role,
          tokenHash,
          invitedByUserId: auth.userId,
          expiresAt,
        })
        .returning({
          id: invitations.id,
          organisationId: invitations.organisationId,
          branchId: invitations.branchId,
          email: invitations.email,
          role: invitations.role,
          expiresAt: invitations.expiresAt,
          createdAt: invitations.createdAt,
        });

      await tx.insert(outboxEvents).values({
        organisationId: orgId,
        eventType: 'membership.invited',
        aggregateType: 'invitation',
        aggregateId: invite!.id,
        payloadJson: {
          invitationId: invite!.id,
          email: emailLower,
          role: body.role,
          branchId: body.branchId ?? null,
          organisationName: orgRow?.name ?? 'QueueOS',
          acceptUrl,
          ...(env.NODE_ENV !== 'production' ? { invitationToken: rawToken } : {}),
          publishSse: false,
        },
      });

      return invite!;
    });

    return reply.status(201).send({
      invitation: {
        ...createdInvite,
        expiresAt: createdInvite.expiresAt.toISOString(),
        createdAt: createdInvite.createdAt.toISOString(),
      },
      ...(env.NODE_ENV !== 'production' ? { invitationToken: rawToken, acceptUrl } : {}),
    });
  });

  app.get('/api/v1/invitations', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const orgId = requireActiveTenantOrgId(auth);
    resolveActorRoleForScope(auth, orgId, null, ['org_admin', 'branch_manager']);

    const rows = await db
      .select({
        id: invitations.id,
        organisationId: invitations.organisationId,
        branchId: invitations.branchId,
        branchName: branches.name,
        email: invitations.email,
        role: invitations.role,
        expiresAt: invitations.expiresAt,
        acceptedAt: invitations.acceptedAt,
        revokedAt: invitations.revokedAt,
        createdAt: invitations.createdAt,
      })
      .from(invitations)
      .leftJoin(branches, eq(invitations.branchId, branches.id))
      .where(
        and(
          eq(invitations.organisationId, orgId),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .orderBy(desc(invitations.createdAt));

    return reply.status(200).send({
      data: rows.map((r) => ({
        ...r,
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      })),
    });
  });

  app.post(
    '/api/v1/invitations/:invitationId/resend',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const orgId = requireActiveTenantOrgId(auth);
      resolveActorRoleForScope(auth, orgId, null, ['org_admin']);
      const { invitationId } = invitationParamSchema.parse(request.params);

      const [existing] = await db
        .select()
        .from(invitations)
        .where(
          and(
            eq(invitations.id, invitationId),
            eq(invitations.organisationId, orgId),
            isNull(invitations.acceptedAt),
            isNull(invitations.revokedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Invitation not found');
      }

      const rawToken = generateOpaqueToken(24);
      const tokenHash = sha256Hex(rawToken);
      const expiresAt = new Date(Date.now() + 7 * 86_400_000);
      const acceptUrl = `${env.WEB_ORIGIN.replace(/\/+$/, '')}/invitations/accept?token=${rawToken}`;
      const [orgRow] = await db
        .select({ name: organisations.name })
        .from(organisations)
        .where(eq(organisations.id, orgId))
        .limit(1);

      const updated = await db.transaction(async (tx) => {
        const [inv] = await tx
          .update(invitations)
          .set({ tokenHash, expiresAt })
          .where(eq(invitations.id, existing.id))
          .returning({
            id: invitations.id,
            organisationId: invitations.organisationId,
            branchId: invitations.branchId,
            email: invitations.email,
            role: invitations.role,
            expiresAt: invitations.expiresAt,
            createdAt: invitations.createdAt,
          });

        await tx.insert(outboxEvents).values({
          organisationId: orgId,
          eventType: 'membership.invited',
          aggregateType: 'invitation',
          aggregateId: inv!.id,
          payloadJson: {
            invitationId: inv!.id,
            email: inv!.email,
            role: inv!.role,
            branchId: inv!.branchId ?? null,
            organisationName: orgRow?.name ?? 'QueueOS',
            acceptUrl,
            ...(env.NODE_ENV !== 'production' ? { invitationToken: rawToken } : {}),
            publishSse: false,
          },
        });

        return inv!;
      });

      return reply.status(200).send({
        invitation: {
          ...updated,
          expiresAt: updated.expiresAt.toISOString(),
          createdAt: updated.createdAt.toISOString(),
        },
        ...(env.NODE_ENV !== 'production' ? { invitationToken: rawToken, acceptUrl } : {}),
      });
    },
  );

  app.delete(
    '/api/v1/invitations/:invitationId',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const orgId = requireActiveTenantOrgId(auth);
      resolveActorRoleForScope(auth, orgId, null, ['org_admin']);
      const { invitationId } = invitationParamSchema.parse(request.params);

      const [updated] = await db
        .update(invitations)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(invitations.id, invitationId),
            eq(invitations.organisationId, orgId),
            isNull(invitations.acceptedAt),
            isNull(invitations.revokedAt),
          ),
        )
        .returning({ id: invitations.id });

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Invitation not found');
      }

      return reply.status(200).send({ ok: true });
    },
  );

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
