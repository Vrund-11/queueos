import {
  ERROR_CODES,
  QUEUE_SESSION_STATUS_ENUM,
  createWalkInSchema,
  paginationQuerySchema,
  transferTokenSchema,
  uuidSchema,
  type TokenStatus,
} from '@queueos/contracts';
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import {
  appointments,
  branches,
  counterServices,
  counters,
  customers,
  queueEvents,
  queueSessions,
  services,
  tokens,
} from '../../db/schema/index.js';
import {
  decodeCursor,
  encodeCursor,
  resolveActorRoleForScope,
} from '../../lib/auth-helpers.js';
import { computeBusinessDate } from '../../lib/dst-slots.js';
import { AppError } from '../../lib/errors.js';
import {
  deriveIdempotencyScopeKey,
  extractIdempotencyKey,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  callNextTx,
  checkInAppointmentTx,
  computeEstimatedWait,
  countTokensAhead,
  createWalkInTx,
  overrideTokenPriorityTx,
  resolveQueuePolicy,
  transferTokenTx,
  transitionTokenTx,
  updateCounterStatusTx,
} from '../../lib/queue-tx.js';
import { invalidateBranchAnalyticsCache, publishSseEvents } from '../../lib/sse-publish.js';
import { createAuthenticatePreHandler } from '../../plugins/auth.js';

const branchParamSchema = z.object({ branchId: uuidSchema });
const tokenParamSchema = z.object({ tokenId: uuidSchema });
const counterParamSchema = z.object({ counterId: uuidSchema });
const queueSessionParamSchema = z.object({ queueSessionId: uuidSchema });

const openQueueSessionBodySchema = z
  .object({
    serviceId: uuidSchema,
    status: z.enum(QUEUE_SESSION_STATUS_ENUM).default('open'),
  })
  .strict();

const optionalReasonBodySchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
    overrideReason: z.string().trim().max(300).optional(),
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict()
  .optional();

const priorityOverrideBodySchema = z
  .object({
    boost: z.number().int().min(-500).max(500),
    reason: z.string().trim().min(2).max(300),
  })
  .strict();

export function registerQueueRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  app.post(
    '/api/v1/walk-ins',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const idempotencyKey = extractIdempotencyKey(request, true)!;
      const body = createWalkInSchema.parse(request.body);

      const [branch] = await db
        .select({ id: branches.id, organisationId: branches.organisationId })
        .from(branches)
        .where(and(eq(branches.id, body.branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      const actorRole = resolveActorRoleForScope(auth, branch.organisationId, branch.id, [
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const { result, emittedEvents } = await createWalkInTx(db, {
        scopeKey: deriveIdempotencyScopeKey(request, env.PUBLIC_TOKEN_HMAC_SECRET),
        method: request.method,
        path: request.routeOptions.url ?? '/api/v1/walk-ins',
        idempotencyKey,
        rawBody: body,
        organisationScopeId: auth.isPlatformAdmin ? null : branch.organisationId,
        actorRole,
        actorUserId: auth.userId,
        customerUserId: null,
        branchId: body.branchId,
        serviceId: body.serviceId,
        customer: body.customer,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      await publishSseEvents(redis, emittedEvents);
      return sendIdempotentReply(reply, result);
    },
  );

  app.get(
    '/api/v1/branches/:branchId/queues/today',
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

      resolveActorRoleForScope(auth, branch.organisationId, branch.id, [
        'receptionist',
        'service_agent',
        'branch_manager',
        'org_admin',
      ]);

      const businessDate = computeBusinessDate(new Date(), branch.timezone);
      const sessions = await db
        .select({
          id: queueSessions.id,
          serviceId: queueSessions.serviceId,
          businessDate: queueSessions.businessDate,
          status: queueSessions.status,
          ruleVersion: queueSessions.ruleVersion,
          currentSequence: queueSessions.currentSequence,
          lastEventSequence: queueSessions.lastEventSequence,
          serviceName: services.name,
          serviceCode: services.code,
          tokenPrefix: services.tokenPrefix,
          averageDurationMinutes: services.averageDurationMinutes,
        })
        .from(queueSessions)
        .innerJoin(services, eq(queueSessions.serviceId, services.id))
        .where(
          and(
            eq(queueSessions.branchId, branch.id),
            eq(queueSessions.organisationId, branch.organisationId),
            eq(queueSessions.businessDate, businessDate),
          ),
        )
        .orderBy(asc(services.name));

      const sessionIds = sessions.map((s) => s.id);
      const tokenRows =
        sessionIds.length > 0
          ? await db
              .select({
                id: tokens.id,
                queueSessionId: tokens.queueSessionId,
                serviceId: tokens.serviceId,
                serviceName: services.name,
                serviceCode: services.code,
                displayCode: tokens.displayCode,
                tokenNumber: tokens.tokenNumber,
                source: tokens.source,
                priority: tokens.priority,
                priorityReason: tokens.priorityReason,
                requeueCount: tokens.requeueCount,
                status: tokens.status,
                counterId: tokens.counterId,
                counterName: counters.name,
                calledAt: tokens.calledAt,
                servingAt: tokens.servingAt,
                version: tokens.version,
                createdAt: tokens.createdAt,
                customerName: customers.name,
                confirmationCode: appointments.confirmationCode,
              })
              .from(tokens)
              .innerJoin(services, eq(tokens.serviceId, services.id))
              .leftJoin(counters, eq(tokens.counterId, counters.id))
              .leftJoin(customers, eq(tokens.customerId, customers.id))
              .leftJoin(appointments, eq(tokens.appointmentId, appointments.id))
              .where(
                and(
                  inArray(tokens.queueSessionId, sessionIds),
                  inArray(tokens.status, ['booked', 'checked_in', 'waiting', 'called', 'serving']),
                ),
              )
              .orderBy(desc(tokens.priority), asc(tokens.createdAt), asc(tokens.id))
          : [];

      const counterRows = await db
        .select({
          id: counters.id,
          name: counters.name,
          counterNumber: counters.counterNumber,
          status: counters.status,
          active: counters.active,
          activeTokenId: counters.activeTokenId,
          assignedUserId: counters.assignedUserId,
        })
        .from(counters)
        .where(and(eq(counters.branchId, branch.id), isNull(counters.deletedAt)))
        .orderBy(asc(counters.counterNumber));

      const svcCounters = await db
        .select({ serviceId: counterServices.serviceId, counterId: counterServices.counterId })
        .from(counterServices)
        .where(eq(counterServices.organisationId, branch.organisationId));

      const openCounterIds = new Set(
        counterRows.filter((c) => c.status === 'open' && c.active).map((c) => c.id),
      );

      const formattedTokens = tokenRows.map((t) => ({
        ...t,
        calledAt: t.calledAt?.toISOString() ?? null,
        servingAt: t.servingAt?.toISOString() ?? null,
        createdAt: t.createdAt.toISOString(),
      }));

      const enrichedSessions = sessions.map((s) => {
        const sTokens = formattedTokens.filter((t) => t.queueSessionId === s.id);
        const waitingCount = sTokens.filter((t) => t.status === 'waiting').length;
        const calledCount = sTokens.filter((t) => t.status === 'called').length;
        const servingCount = sTokens.filter((t) => t.status === 'serving').length;
        const activeCounters = svcCounters.filter(
          (m) => m.serviceId === s.serviceId && openCounterIds.has(m.counterId),
        ).length;
        const est = computeEstimatedWait({
          eligibleAhead: waitingCount,
          avgDurationMinutes: s.averageDurationMinutes,
          activeCounters,
        });
        return {
          ...s,
          queueSessionId: s.id,
          waitingCount,
          calledCount,
          servingCount,
          activeCounters,
          openCounters: activeCounters,
          estimatedWaitMinutes: est.estimatedWaitMinutes,
          isEstimate: true,
          estimateReason: est.estimateReason,
          tokens: sTokens,
        };
      });

      const todayAppointments = await db
        .select({
          id: appointments.id,
          confirmationCode: appointments.confirmationCode,
          serviceId: appointments.serviceId,
          serviceName: services.name,
          serviceCode: services.code,
          slotStart: appointments.slotStart,
          slotEnd: appointments.slotEnd,
          slotUtcOffset: appointments.slotUtcOffset,
          status: appointments.status,
          customerName: customers.name,
        })
        .from(appointments)
        .innerJoin(services, eq(appointments.serviceId, services.id))
        .innerJoin(customers, eq(appointments.customerId, customers.id))
        .where(
          and(
            eq(appointments.branchId, branch.id),
            eq(appointments.organisationId, branch.organisationId),
            eq(appointments.businessDate, businessDate),
            inArray(appointments.status, ['booked', 'checked_in']),
          ),
        )
        .orderBy(asc(appointments.slotStart));

      return reply.status(200).send({
        branchId: branch.id,
        branchName: branch.name,
        timezone: branch.timezone,
        businessDate,
        counters: counterRows,
        sessions: enrichedSessions,
        tokens: formattedTokens,
        appointments: todayAppointments.map((a) => ({
          ...a,
          slotStartUtc: a.slotStart.toISOString(),
          slotEndUtc: a.slotEnd.toISOString(),
        })),
      });
    },
  );

  app.post(
    '/api/v1/branches/:branchId/queue-sessions',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { branchId } = branchParamSchema.parse(request.params);
      const body = openQueueSessionBodySchema.parse(request.body);

      const [branch] = await db
        .select()
        .from(branches)
        .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      resolveActorRoleForScope(auth, branch.organisationId, branch.id, [
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const [service] = await db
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

      if (!service) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
      }

      const policy = await resolveQueuePolicy(db, branch.id, service.id);
      const businessDate = computeBusinessDate(new Date(), branch.timezone);
      const now = new Date();

      await db
        .insert(queueSessions)
        .values({
          organisationId: branch.organisationId,
          branchId: branch.id,
          serviceId: service.id,
          businessDate,
          status: body.status,
          ruleVersion: policy.ruleVersion,
          closedAt: body.status === 'closed' ? now : null,
        })
        .onConflictDoUpdate({
          target: [queueSessions.branchId, queueSessions.serviceId, queueSessions.businessDate],
          set: {
            status: body.status,
            closedAt: body.status === 'closed' ? now : null,
            updatedAt: now,
          },
        });

      const [session] = await db
        .select()
        .from(queueSessions)
        .where(
          and(
            eq(queueSessions.branchId, branch.id),
            eq(queueSessions.serviceId, service.id),
            eq(queueSessions.businessDate, businessDate),
          ),
        )
        .limit(1);

      return reply.status(200).send({ session });
    },
  );

  const sessionActions: Array<{ path: string; status: 'open' | 'paused' | 'closed' }> = [
    { path: '/api/v1/queue-sessions/:queueSessionId/open', status: 'open' },
    { path: '/api/v1/queue-sessions/:queueSessionId/pause', status: 'paused' },
    { path: '/api/v1/queue-sessions/:queueSessionId/close', status: 'closed' },
  ];

  for (const spec of sessionActions) {
    app.post(spec.path, { preHandler: [authenticate] }, async (request, reply) => {
      const auth = request.auth!;
      const { queueSessionId } = queueSessionParamSchema.parse(request.params);

      const [existing] = await db
        .select()
        .from(queueSessions)
        .where(eq(queueSessions.id, queueSessionId))
        .limit(1);

      if (!existing) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Queue session not found');
      }

      resolveActorRoleForScope(auth, existing.organisationId, existing.branchId, [
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const now = new Date();
      const [updated] = await db
        .update(queueSessions)
        .set({
          status: spec.status,
          closedAt: spec.status === 'closed' ? now : null,
          updatedAt: now,
        })
        .where(eq(queueSessions.id, existing.id))
        .returning();

      return reply.status(200).send({ session: updated });
    });
  }

  app.get(
    '/api/v1/tokens/me',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const custRows = await db
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.userId, auth.userId), isNull(customers.deletedAt)));

      if (custRows.length === 0) {
        return reply.status(200).send({ data: [] });
      }

      const customerIds = custRows.map((c) => c.id);
      const rows = await db
        .select({
          id: tokens.id,
          queueSessionId: tokens.queueSessionId,
          displayCode: tokens.displayCode,
          source: tokens.source,
          status: tokens.status,
          priority: tokens.priority,
          branchId: tokens.branchId,
          branchName: branches.name,
          branchTimezone: branches.timezone,
          serviceId: tokens.serviceId,
          serviceName: services.name,
          averageDurationMinutes: services.averageDurationMinutes,
          counterName: counters.name,
          createdAt: tokens.createdAt,
          updatedAt: tokens.updatedAt,
        })
        .from(tokens)
        .innerJoin(branches, eq(tokens.branchId, branches.id))
        .innerJoin(services, eq(tokens.serviceId, services.id))
        .leftJoin(counters, eq(tokens.counterId, counters.id))
        .where(inArray(tokens.customerId, customerIds))
        .orderBy(desc(tokens.createdAt))
        .limit(50);

      const enriched = await Promise.all(
        rows.map(async (r) => {
          const status = r.status as TokenStatus;
          let positionAhead = 0;
          let activeCounters = 0;
          let estimatedWaitMinutes: number | null = null;
          let estimateReason: 'configured_average' | 'rolling_average' | 'no_active_counters' =
            'configured_average';

          if (status === 'waiting') {
            const policy = await resolveQueuePolicy(db, r.branchId, r.serviceId);
            positionAhead = await countTokensAhead(db, {
              queueSessionId: r.queueSessionId,
              priority: r.priority,
              createdAt: r.createdAt,
              tokenId: r.id,
              orderingMode: policy.orderingMode,
            });
            const [acRow] = await db
              .select({ count: sql<number>`count(*)::int` })
              .from(counters)
              .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
              .where(
                and(
                  eq(counters.branchId, r.branchId),
                  eq(counters.status, 'open'),
                  eq(counters.active, true),
                  isNull(counters.deletedAt),
                  eq(counterServices.serviceId, r.serviceId),
                ),
              );
            activeCounters = acRow?.count ?? 0;
            const est = computeEstimatedWait({
              eligibleAhead: positionAhead,
              avgDurationMinutes: r.averageDurationMinutes,
              activeCounters,
              status,
            });
            estimatedWaitMinutes = est.estimatedWaitMinutes;
            estimateReason = est.estimateReason;
          }

          return {
            id: r.id,
            queueSessionId: r.queueSessionId,
            displayCode: r.displayCode,
            source: r.source,
            status,
            branchId: r.branchId,
            branchName: r.branchName,
            branchTimezone: r.branchTimezone,
            serviceId: r.serviceId,
            serviceName: r.serviceName,
            counterName: r.counterName,
            positionAhead,
            activeCounters,
            estimatedWaitMinutes,
            estimateReason,
            createdAt: r.createdAt.toISOString(),
            updatedAt: r.updatedAt.toISOString(),
          };
        }),
      );

      return reply.status(200).send({ data: enriched });
    },
  );

  app.get(
    '/api/v1/tokens/:tokenId/status',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { tokenId } = tokenParamSchema.parse(request.params);

      const [tok] = await db
        .select({
          id: tokens.id,
          organisationId: tokens.organisationId,
          branchId: tokens.branchId,
          serviceId: tokens.serviceId,
          queueSessionId: tokens.queueSessionId,
          customerId: tokens.customerId,
          appointmentId: tokens.appointmentId,
          displayCode: tokens.displayCode,
          tokenNumber: tokens.tokenNumber,
          source: tokens.source,
          priority: tokens.priority,
          priorityReason: tokens.priorityReason,
          status: tokens.status,
          requeueCount: tokens.requeueCount,
          counterId: tokens.counterId,
          selectionExplanationJson: tokens.selectionExplanationJson,
          version: tokens.version,
          checkedInAt: tokens.checkedInAt,
          calledAt: tokens.calledAt,
          servingAt: tokens.servingAt,
          completedAt: tokens.completedAt,
          createdAt: tokens.createdAt,
          updatedAt: tokens.updatedAt,
          serviceName: services.name,
          averageDurationMinutes: services.averageDurationMinutes,
          branchName: branches.name,
          counterName: counters.name,
          lastEventSequence: queueSessions.lastEventSequence,
        })
        .from(tokens)
        .innerJoin(services, eq(tokens.serviceId, services.id))
        .innerJoin(branches, eq(tokens.branchId, branches.id))
        .innerJoin(queueSessions, eq(tokens.queueSessionId, queueSessions.id))
        .leftJoin(counters, eq(tokens.counterId, counters.id))
        .where(eq(tokens.id, tokenId))
        .limit(1);

      if (!tok) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const role = resolveActorRoleForScope(auth, tok.organisationId, tok.branchId);
      if (role === 'customer') {
        if (!tok.customerId) {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Cannot view this token');
        }
        const [cust] = await db
          .select({ userId: customers.userId })
          .from(customers)
          .where(eq(customers.id, tok.customerId))
          .limit(1);
        if (cust?.userId !== auth.userId) {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Cannot view another customer token');
        }
      }

      const status = tok.status as TokenStatus;
      const policy =
        status === 'waiting' ? await resolveQueuePolicy(db, tok.branchId, tok.serviceId) : null;
      const positionAhead =
        status === 'waiting'
          ? await countTokensAhead(db, {
              queueSessionId: tok.queueSessionId,
              priority: tok.priority,
              createdAt: tok.createdAt,
              tokenId: tok.id,
              orderingMode: policy?.orderingMode,
            })
          : 0;

      const [activeCountersRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(counters)
        .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
        .where(
          and(
            eq(counters.branchId, tok.branchId),
            eq(counters.status, 'open'),
            eq(counters.active, true),
            isNull(counters.deletedAt),
            eq(counterServices.serviceId, tok.serviceId),
          ),
        );
      const activeCounters = activeCountersRow?.count ?? 0;
      const est = computeEstimatedWait({
        eligibleAhead: positionAhead,
        avgDurationMinutes: tok.averageDurationMinutes,
        activeCounters,
        status,
      });

      return reply.status(200).send({
        id: tok.id,
        queueSessionId: tok.queueSessionId,
        appointmentId: tok.appointmentId,
        displayCode: tok.displayCode,
        tokenNumber: tok.tokenNumber,
        source: tok.source,
        status,
        priority: tok.priority,
        priorityReason: tok.priorityReason,
        requeueCount: tok.requeueCount,
        serviceId: tok.serviceId,
        serviceName: tok.serviceName,
        branchId: tok.branchId,
        branchName: tok.branchName,
        counterId: tok.counterId,
        counterName: tok.counterName,
        positionAhead,
        estimatedWaitMinutes: est.estimatedWaitMinutes,
        isEstimate: true,
        estimateReason: est.estimateReason,
        activeCounters,
        selectionExplanation: tok.selectionExplanationJson,
        version: tok.version,
        lastEventId: `${tok.queueSessionId}:${tok.lastEventSequence}`,
        checkedInAt: tok.checkedInAt?.toISOString() ?? null,
        calledAt: tok.calledAt?.toISOString() ?? null,
        servingAt: tok.servingAt?.toISOString() ?? null,
        completedAt: tok.completedAt?.toISOString() ?? null,
        updatedAt: tok.updatedAt.toISOString(),
      });
    },
  );

  app.get(
    '/api/v1/tokens/:tokenId/events',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { tokenId } = tokenParamSchema.parse(request.params);

      const [tok] = await db
        .select({
          id: tokens.id,
          organisationId: tokens.organisationId,
          branchId: tokens.branchId,
          customerId: tokens.customerId,
        })
        .from(tokens)
        .where(eq(tokens.id, tokenId))
        .limit(1);

      if (!tok) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const role = resolveActorRoleForScope(auth, tok.organisationId, tok.branchId);
      if (role === 'customer') {
        const [cust] = tok.customerId
          ? await db
              .select({ userId: customers.userId })
              .from(customers)
              .where(eq(customers.id, tok.customerId))
              .limit(1)
          : [];
        if (cust?.userId !== auth.userId) {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Cannot view events for another token');
        }
      }

      const events = await db
        .select()
        .from(queueEvents)
        .where(eq(queueEvents.tokenId, tok.id))
        .orderBy(asc(queueEvents.sequence));

      return reply.status(200).send({
        data: events.map((e) => ({
          id: e.id,
          eventType: e.eventType,
          ...(role === 'customer' ? {} : { actorId: e.actorId, metadata: e.metadataJson }),
          actorRole:
            role === 'customer' && e.actorRole !== 'customer' && e.actorRole !== 'system'
              ? 'staff'
              : e.actorRole,
          counterId: e.counterId,
          fromStatus: e.fromStatus,
          toStatus: e.toStatus,
          reason: e.reason,
          sequence: e.sequence,
          createdAt: e.createdAt.toISOString(),
        })),
      });
    },
  );

  app.get(
    '/api/v1/branches/:branchId/audit-events',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { branchId } = branchParamSchema.parse(request.params);
      const { cursor, limit } = paginationQuerySchema.parse(request.query);

      const [branch] = await db
        .select({ id: branches.id, organisationId: branches.organisationId })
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

      const conditions = [
        eq(queueSessions.branchId, branch.id),
        eq(queueEvents.organisationId, branch.organisationId),
      ];

      if (cursor) {
        const decoded = decodeCursor<{ createdAt: string; id: string }>(cursor);
        const dt = new Date(decoded.createdAt);
        if (Number.isNaN(dt.getTime()) || !uuidSchema.safeParse(decoded.id).success) {
          throw new AppError(400, ERROR_CODES.INVALID_CURSOR, 'Invalid audit cursor');
        }
        conditions.push(
          or(
            lt(queueEvents.createdAt, dt),
            and(eq(queueEvents.createdAt, dt), lt(queueEvents.id, decoded.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: queueEvents.id,
          queueSessionId: queueEvents.queueSessionId,
          tokenId: queueEvents.tokenId,
          eventType: queueEvents.eventType,
          actorId: queueEvents.actorId,
          actorRole: queueEvents.actorRole,
          counterId: queueEvents.counterId,
          fromStatus: queueEvents.fromStatus,
          toStatus: queueEvents.toStatus,
          reason: queueEvents.reason,
          metadata: queueEvents.metadataJson,
          sequence: queueEvents.sequence,
          createdAt: queueEvents.createdAt,
        })
        .from(queueEvents)
        .innerJoin(queueSessions, eq(queueEvents.queueSessionId, queueSessions.id))
        .where(and(...conditions))
        .orderBy(desc(queueEvents.createdAt), desc(queueEvents.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      const nextCursor =
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
          : null;

      return reply.status(200).send({
        data: items.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
        page: { nextCursor, hasMore },
      });
    },
  );

  app.post(
    '/api/v1/tokens/:tokenId/check-in',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { tokenId } = tokenParamSchema.parse(request.params);
      const body = optionalReasonBodySchema.parse(request.body);

      const [tok] = await db
        .select({ organisationId: tokens.organisationId, branchId: tokens.branchId })
        .from(tokens)
        .where(eq(tokens.id, tokenId))
        .limit(1);

      if (!tok) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const actorRole = resolveActorRoleForScope(auth, tok.organisationId, tok.branchId, [
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await checkInAppointmentTx(db, {
        organisationScopeId: auth.isPlatformAdmin ? null : tok.organisationId,
        tokenIdScope: tokenId,
        actorRole,
        actorUserId: auth.userId,
        overrideReason: body?.overrideReason ?? body?.reason,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send(outcome.body);
    },
  );

  app.post(
    '/api/v1/tokens/:tokenId/priority',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { tokenId } = tokenParamSchema.parse(request.params);
      const body = priorityOverrideBodySchema.parse(request.body);

      const [tok] = await db
        .select({ organisationId: tokens.organisationId, branchId: tokens.branchId })
        .from(tokens)
        .where(eq(tokens.id, tokenId))
        .limit(1);

      if (!tok) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const actorRole = resolveActorRoleForScope(auth, tok.organisationId, tok.branchId, [
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await overrideTokenPriorityTx(db, {
        tokenId,
        organisationScopeId: auth.isPlatformAdmin ? null : tok.organisationId,
        actorRole,
        actorUserId: auth.userId,
        boost: body.boost,
        reason: body.reason,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send({ token: outcome.token });
    },
  );

  const counterActions: Array<{ path: string; targetStatus: 'open' | 'paused' | 'closed' }> = [
    { path: '/api/v1/counters/:counterId/open', targetStatus: 'open' },
    { path: '/api/v1/counters/:counterId/pause', targetStatus: 'paused' },
    { path: '/api/v1/counters/:counterId/close', targetStatus: 'closed' },
  ];

  for (const spec of counterActions) {
    app.post(spec.path, { preHandler: [authenticate] }, async (request, reply) => {
      const auth = request.auth!;
      const { counterId } = counterParamSchema.parse(request.params);

      const [counter] = await db
        .select({ organisationId: counters.organisationId, branchId: counters.branchId })
        .from(counters)
        .where(and(eq(counters.id, counterId), isNull(counters.deletedAt)))
        .limit(1);

      if (!counter) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
      }

      resolveActorRoleForScope(auth, counter.organisationId, counter.branchId, [
        'service_agent',
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await updateCounterStatusTx(db, {
        counterId,
        targetStatus: spec.targetStatus,
        organisationScopeId: auth.isPlatformAdmin ? null : counter.organisationId,
        actorUserId: auth.userId,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send({ counter: outcome.counter });
    });
  }

  app.post(
    '/api/v1/counters/:counterId/call-next',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { counterId } = counterParamSchema.parse(request.params);

      const [counter] = await db
        .select({ organisationId: counters.organisationId, branchId: counters.branchId })
        .from(counters)
        .where(and(eq(counters.id, counterId), isNull(counters.deletedAt)))
        .limit(1);

      if (!counter) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
      }

      const actorRole = resolveActorRoleForScope(auth, counter.organisationId, counter.branchId, [
        'service_agent',
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await callNextTx(db, {
        counterId,
        organisationScopeId: auth.isPlatformAdmin ? null : counter.organisationId,
        actorRole,
        actorUserId: auth.userId,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send(outcome.body);
    },
  );

  const tokenTransitions: Array<{
    path: string;
    targetStatus: 'serving' | 'completed' | 'no_show' | 'waiting' | 'abandoned' | 'cancelled';
    allowedRoles: readonly ('customer' | 'receptionist' | 'service_agent' | 'branch_manager' | 'org_admin')[];
  }> = [
    {
      path: '/api/v1/tokens/:tokenId/start',
      targetStatus: 'serving',
      allowedRoles: ['service_agent', 'branch_manager', 'org_admin'],
    },
    {
      path: '/api/v1/tokens/:tokenId/complete',
      targetStatus: 'completed',
      allowedRoles: ['service_agent', 'branch_manager', 'org_admin'],
    },
    {
      path: '/api/v1/tokens/:tokenId/no-show',
      targetStatus: 'no_show',
      allowedRoles: ['service_agent', 'branch_manager', 'org_admin'],
    },
    {
      path: '/api/v1/tokens/:tokenId/requeue',
      targetStatus: 'waiting',
      allowedRoles: ['service_agent', 'branch_manager', 'org_admin'],
    },
    {
      path: '/api/v1/tokens/:tokenId/abandon',
      targetStatus: 'abandoned',
      allowedRoles: ['service_agent', 'branch_manager', 'org_admin'],
    },
    {
      path: '/api/v1/tokens/:tokenId/cancel',
      targetStatus: 'cancelled',
      allowedRoles: ['customer', 'receptionist', 'branch_manager', 'org_admin'],
    },
  ];

  for (const spec of tokenTransitions) {
    app.post(spec.path, { preHandler: [authenticate] }, async (request, reply) => {
      const auth = request.auth!;
      const { tokenId } = tokenParamSchema.parse(request.params);
      const body = optionalReasonBodySchema.parse(request.body);

      const [tok] = await db
        .select({ organisationId: tokens.organisationId, branchId: tokens.branchId })
        .from(tokens)
        .where(eq(tokens.id, tokenId))
        .limit(1);

      if (!tok) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const actorRole = resolveActorRoleForScope(
        auth,
        tok.organisationId,
        tok.branchId,
        spec.allowedRoles,
      );

      const outcome = await transitionTokenTx(db, {
        tokenId,
        targetStatus: spec.targetStatus,
        organisationScopeId: auth.isPlatformAdmin ? null : tok.organisationId,
        actorRole,
        actorUserId: auth.userId,
        reason: body?.reason,
        overrideReason: body?.overrideReason,
        expectedVersion: body?.expectedVersion,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      if (
        spec.targetStatus === 'completed' ||
        spec.targetStatus === 'no_show' ||
        spec.targetStatus === 'cancelled' ||
        spec.targetStatus === 'abandoned'
      ) {
        await invalidateBranchAnalyticsCache(redis, {
          organisationId: outcome.organisationId,
          branchId: outcome.branchId,
          businessDate: outcome.businessDate,
        });
      }
      return reply.status(200).send({ token: outcome.token });
    });
  }

  app.post(
    '/api/v1/tokens/:tokenId/transfer',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { tokenId } = tokenParamSchema.parse(request.params);
      const idempotencyKey = extractIdempotencyKey(request, true)!;
      const body = transferTokenSchema.parse(request.body);

      const [tok] = await db
        .select({ organisationId: tokens.organisationId, branchId: tokens.branchId })
        .from(tokens)
        .where(eq(tokens.id, tokenId))
        .limit(1);

      if (!tok) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const actorRole = resolveActorRoleForScope(auth, tok.organisationId, tok.branchId, [
        'service_agent',
        'branch_manager',
        'org_admin',
      ]);

      const { result, emittedEvents } = await transferTokenTx(db, {
        scopeKey: deriveIdempotencyScopeKey(request, env.PUBLIC_TOKEN_HMAC_SECRET),
        method: request.method,
        path: `/api/v1/tokens/${tokenId}/transfer`,
        idempotencyKey,
        rawBody: body,
        tokenId,
        organisationScopeId: auth.isPlatformAdmin ? null : tok.organisationId,
        actorRole,
        actorUserId: auth.userId,
        targetServiceId: body.targetServiceId,
        targetCounterId: body.targetCounterId ?? null,
        reason: body.reason,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      await publishSseEvents(redis, emittedEvents);
      return sendIdempotentReply(reply, result);
    },
  );
}
