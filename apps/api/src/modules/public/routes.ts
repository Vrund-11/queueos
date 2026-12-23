import {
  ERROR_CODES,
  availabilityQuerySchema,
  availabilitySlotSchema,
  cancelAppointmentSchema,
  createWalkInSchema,
  publicDisplayBoardSchema,
  rescheduleAppointmentSchema,
  uuidSchema,
  type DstAmbiguousPolicy,
  type TokenStatus,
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
  operatingHours,
  organisations,
  queueSessions,
  services,
  slotBuckets,
  tokens,
} from '../../db/schema/index.js';
import { resolveActorRoleForScope, resolveOptionalAuth } from '../../lib/auth-helpers.js';
import { computeBusinessDate, generateDstSafeSlots, getWeekdayForIsoDate } from '../../lib/dst-slots.js';
import { AppError } from '../../lib/errors.js';
import {
  deriveIdempotencyScopeKey,
  extractIdempotencyKey,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import { hashPublicToken, toPublicTokenStatusDto } from '../../lib/public-token.js';
import {
  cancelAppointmentTx,
  checkInAppointmentTx,
  computeEstimatedWait,
  countTokensAhead,
  createWalkInTx,
  rescheduleAppointmentTx,
  resolveQueuePolicy,
} from '../../lib/queue-tx.js';
import { publishSseEvents } from '../../lib/sse-publish.js';

const branchIdParamSchema = z.object({ branchId: uuidSchema });
const publicTokenParamSchema = z.object({ publicToken: z.string().min(1).max(256) });
const manageTokenParamSchema = z.object({ manageToken: z.string().min(1).max(256) });
const queueSessionParamSchema = z.object({ queueSessionId: uuidSchema });
const publicBranchesQuerySchema = z.object({
  organisationId: uuidSchema.optional(),
  organisationSlug: z.string().min(1).max(64).optional(),
});
const publicCheckInBodySchema = z
  .object({
    confirmationCode: z.string().trim().min(4).max(32),
    branchId: uuidSchema.optional(),
  })
  .strict();

export function registerPublicRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;

  app.get('/api/v1/public/branches', async (request, reply) => {
    const query = publicBranchesQuerySchema.parse(request.query);
    const conditions = [
      eq(branches.status, 'active'),
      isNull(branches.deletedAt),
      eq(organisations.status, 'active'),
      isNull(organisations.deletedAt),
    ];
    if (query.organisationId) {
      conditions.push(eq(branches.organisationId, query.organisationId));
    }
    if (query.organisationSlug) {
      conditions.push(eq(organisations.slug, query.organisationSlug));
    }

    const rows = await db
      .select({
        id: branches.id,
        organisationId: branches.organisationId,
        organisationName: organisations.name,
        organisationSlug: organisations.slug,
        slug: branches.slug,
        name: branches.name,
        timezone: branches.timezone,
        address: branches.address,
      })
      .from(branches)
      .innerJoin(organisations, eq(branches.organisationId, organisations.id))
      .where(and(...conditions))
      .orderBy(asc(organisations.name), asc(branches.name));

    return reply.status(200).send({ data: rows });
  });

  app.get('/api/v1/public/branches/:branchId/services', async (request, reply) => {
    const { branchId } = branchIdParamSchema.parse(request.params);
    const [branch] = await db
      .select({ id: branches.id, organisationId: branches.organisationId, status: branches.status })
      .from(branches)
      .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!branch || branch.status !== 'active') {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    const rows = await db
      .select({
        id: services.id,
        name: services.name,
        code: services.code,
        tokenPrefix: services.tokenPrefix,
        slotDurationMinutes: services.slotDurationMinutes,
        averageDurationMinutes: services.averageDurationMinutes,
        slotCapacity: services.slotCapacity,
        capacityPerDay: services.capacityPerDay,
      })
      .from(services)
      .where(
        and(
          eq(services.organisationId, branch.organisationId),
          eq(services.active, true),
          isNull(services.deletedAt),
        ),
      )
      .orderBy(asc(services.name));

    return reply.status(200).send({ data: rows });
  });

  app.get(
    '/api/v1/public/availability',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      const query = availabilityQuerySchema.parse(request.query);

      const [branch] = await db
        .select()
        .from(branches)
        .where(and(eq(branches.id, query.branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch || branch.status !== 'active') {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      const [service] = await db
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, query.serviceId),
            eq(services.organisationId, branch.organisationId),
            isNull(services.deletedAt),
          ),
        )
        .limit(1);

      if (!service || !service.active) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
      }

      const policy = await resolveQueuePolicy(db, branch.id, service.id);
      const weekday = getWeekdayForIsoDate(query.date);

      const [hoursRow] = await db
        .select()
        .from(operatingHours)
        .where(and(eq(operatingHours.branchId, branch.id), eq(operatingHours.weekday, weekday)))
        .limit(1);

      const holidayRows = await db
        .select()
        .from(holidays)
        .where(
          and(
            eq(holidays.organisationId, branch.organisationId),
            eq(holidays.holidayDate, query.date),
            or(eq(holidays.branchId, branch.id), isNull(holidays.branchId)),
          ),
        );

      const generated = generateDstSafeSlots({
        date: query.date,
        timeZone: branch.timezone,
        slotDurationMinutes: service.slotDurationMinutes,
        operatingHours: hoursRow
          ? {
              isClosed: hoursRow.isClosed,
              opensAt: hoursRow.opensAt,
              closesAt: hoursRow.closesAt,
              breakPeriods: hoursRow.breakPeriodsJson,
            }
          : null,
        holidays: holidayRows.map((h) => ({
          isFullDay: h.isFullDay,
          closedFrom: h.closedFrom,
          closedUntil: h.closedUntil,
        })),
        dstAmbiguousPolicy: policy.dstAmbiguousPolicy as DstAmbiguousPolicy,
        filterPast: true,
      });

      if (generated.length === 0) {
        return reply.status(200).send({
          branchId: branch.id,
          serviceId: service.id,
          date: query.date,
          branchTimezone: branch.timezone,
          slots: [],
        });
      }

      const slotInstants = generated.map((g) => new Date(g.slotStartUtc));
      const minStart = slotInstants[0]!;
      const maxStart = slotInstants[slotInstants.length - 1]!;

      const buckets = await db
        .select()
        .from(slotBuckets)
        .where(
          and(
            eq(slotBuckets.branchId, branch.id),
            eq(slotBuckets.serviceId, service.id),
            sql`${slotBuckets.slotStart} >= ${minStart}`,
            sql`${slotBuckets.slotStart} <= ${maxStart}`,
          ),
        );

      const bucketByStartMs = new Map<number, (typeof buckets)[number]>();
      for (const b of buckets) {
        bucketByStartMs.set(b.slotStart.getTime(), b);
      }

      let dayBookedCount = 0;
      if (service.capacityPerDay !== null) {
        const [cnt] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(appointments)
          .where(
            and(
              eq(appointments.branchId, branch.id),
              eq(appointments.serviceId, service.id),
              eq(appointments.businessDate, query.date),
              inArray(appointments.status, ['booked', 'checked_in', 'completed']),
            ),
          );
        dayBookedCount = cnt?.count ?? 0;
      }

      const dailyCapExhausted =
        service.capacityPerDay !== null && dayBookedCount >= service.capacityPerDay;

      const slots = generated.map((g) => {
        const ms = Date.parse(g.slotStartUtc);
        const bucket = bucketByStartMs.get(ms);
        const capacity = bucket ? bucket.capacity : service.slotCapacity;
        const remaining = dailyCapExhausted
          ? 0
          : Math.max(0, capacity - (bucket ? bucket.bookedCount : 0));

        return availabilitySlotSchema.parse({
          slotStartUtc: g.slotStartUtc,
          slotEndUtc: g.slotEndUtc,
          slotStartLocal: g.slotStartLocal,
          utcOffset: g.utcOffset,
          dstAdjusted: g.dstAdjusted,
          capacity,
          remaining,
          available: remaining > 0,
        });
      });

      return reply.status(200).send({
        branchId: branch.id,
        serviceId: service.id,
        date: query.date,
        branchTimezone: branch.timezone,
        slots,
      });
    },
  );

  app.get(
    '/api/v1/public/branches/:branchId/display',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
    const { branchId } = branchIdParamSchema.parse(request.params);
    const now = new Date();

    const [branch] = await db
      .select()
      .from(branches)
      .where(and(eq(branches.id, branchId), isNull(branches.deletedAt)))
      .limit(1);

    if (!branch || branch.status !== 'active') {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
    }

    const businessDate = computeBusinessDate(now, branch.timezone);

    const activeTokenRows = await db
      .select({
        displayCode: tokens.displayCode,
        status: tokens.status,
        counterName: counters.name,
        serviceName: services.name,
      })
      .from(tokens)
      .innerJoin(queueSessions, eq(tokens.queueSessionId, queueSessions.id))
      .innerJoin(services, eq(tokens.serviceId, services.id))
      .leftJoin(counters, eq(tokens.counterId, counters.id))
      .where(
        and(
          eq(tokens.branchId, branch.id),
          eq(queueSessions.businessDate, businessDate),
          inArray(tokens.status, ['called', 'serving']),
        ),
      )
      .orderBy(asc(tokens.calledAt));

    const nowServing = activeTokenRows
      .filter((r) => r.status === 'serving' && r.counterName)
      .map((r) => ({
        displayCode: r.displayCode,
        counterName: r.counterName!,
        serviceName: r.serviceName,
      }));

    const nowCalling = activeTokenRows
      .filter((r) => r.status === 'called' && r.counterName)
      .map((r) => ({
        displayCode: r.displayCode,
        counterName: r.counterName!,
        serviceName: r.serviceName,
      }));

    const svcRows = await db
      .select()
      .from(services)
      .where(
        and(
          eq(services.organisationId, branch.organisationId),
          eq(services.active, true),
          isNull(services.deletedAt),
        ),
      )
      .orderBy(asc(services.name));

    const waitingTokens = await db
      .select({
        serviceId: tokens.serviceId,
        displayCode: tokens.displayCode,
      })
      .from(tokens)
      .innerJoin(queueSessions, eq(tokens.queueSessionId, queueSessions.id))
      .where(
        and(
          eq(tokens.branchId, branch.id),
          eq(queueSessions.businessDate, businessDate),
          eq(tokens.status, 'waiting'),
        ),
      )
      .orderBy(desc(tokens.priority), asc(tokens.createdAt), asc(tokens.id));

    const waitingByService = new Map<string, number>();
    const upNextByService = new Map<string, string[]>();
    for (const row of waitingTokens) {
      waitingByService.set(row.serviceId, (waitingByService.get(row.serviceId) ?? 0) + 1);
      const list = upNextByService.get(row.serviceId) ?? [];
      if (list.length < 5) {
        list.push(row.displayCode);
        upNextByService.set(row.serviceId, list);
      }
    }

    const openCounterRows = await db
      .select({
        serviceId: counterServices.serviceId,
        count: sql<number>`count(*)::int`,
      })
      .from(counters)
      .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
      .where(
        and(
          eq(counters.branchId, branch.id),
          eq(counters.status, 'open'),
          eq(counters.active, true),
          isNull(counters.deletedAt),
        ),
      )
      .groupBy(counterServices.serviceId);

    const activeCountersByService = new Map(openCounterRows.map((r) => [r.serviceId, r.count]));

    const serviceSummaries = svcRows.map((s) => {
      const waitingCount = waitingByService.get(s.id) ?? 0;
      const activeCounters = activeCountersByService.get(s.id) ?? 0;
      const est = computeEstimatedWait({
        eligibleAhead: waitingCount,
        avgDurationMinutes: s.averageDurationMinutes,
        activeCounters,
      });
      return {
        serviceId: s.id,
        serviceName: s.name,
        waitingCount,
        activeCounters,
        estimatedWaitMinutes: est.estimatedWaitMinutes,
        isEstimate: true as const,
        upNext: upNextByService.get(s.id) ?? [],
      };
    });

    const todaySessions = await db
      .select({ id: queueSessions.id })
      .from(queueSessions)
      .where(
        and(
          eq(queueSessions.branchId, branch.id),
          eq(queueSessions.businessDate, businessDate),
          sql`${queueSessions.status} <> 'closed'`,
        ),
      )
      .orderBy(asc(queueSessions.id));

    const board = publicDisplayBoardSchema.parse({
      branchId: branch.id,
      branchName: branch.name,
      updatedAt: now.toISOString(),
      nowServing,
      nowCalling,
      services: serviceSummaries,
      queueSessionIds: todaySessions.map((s) => s.id),
    });

    return reply.status(200).send(board);
  });

  app.get(
    '/api/v1/public/tokens/:publicToken/status',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      const { publicToken } = publicTokenParamSchema.parse(request.params);
      if (publicToken.length < 20) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const now = new Date();
      const tokenHash = hashPublicToken(publicToken, env.PUBLIC_TOKEN_HMAC_SECRET);

      const [row] = await db
        .select({
          id: tokens.id,
          branchId: tokens.branchId,
          serviceId: tokens.serviceId,
          queueSessionId: tokens.queueSessionId,
          displayCode: tokens.displayCode,
          status: tokens.status,
          priority: tokens.priority,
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
        .where(
          and(
            eq(tokens.publicStatusTokenHash, tokenHash),
            gt(tokens.publicTokenExpiresAt, now),
          ),
        )
        .limit(1);

      if (!row) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const status = row.status as TokenStatus;
      const policy =
        status === 'waiting' ? await resolveQueuePolicy(db, row.branchId, row.serviceId) : null;
      const positionAhead =
        status === 'waiting'
          ? await countTokensAhead(db, {
              queueSessionId: row.queueSessionId,
              priority: row.priority,
              createdAt: row.createdAt,
              tokenId: row.id,
              orderingMode: policy?.orderingMode,
            })
          : 0;

      const [activeCountersRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(counters)
        .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
        .where(
          and(
            eq(counters.branchId, row.branchId),
            eq(counters.status, 'open'),
            eq(counters.active, true),
            isNull(counters.deletedAt),
            eq(counterServices.serviceId, row.serviceId),
          ),
        );
      const activeCounters = activeCountersRow?.count ?? 0;

      const estimate = computeEstimatedWait({
        eligibleAhead: positionAhead,
        avgDurationMinutes: row.averageDurationMinutes,
        activeCounters,
        status,
      });

      const dto = toPublicTokenStatusDto({
        displayCode: row.displayCode,
        serviceName: row.serviceName,
        branchName: row.branchName,
        status,
        positionAhead,
        estimatedWaitMinutes: estimate.estimatedWaitMinutes,
        estimateReason: estimate.estimateReason,
        activeCounters,
        counterName: row.counterName,
        queueSessionId: row.queueSessionId,
        lastEventId: `${row.queueSessionId}:${row.lastEventSequence}`,
        updatedAt: row.updatedAt,
      });

      return reply.status(200).send(dto);
    },
  );

  app.post(
    '/api/v1/public/walk-ins',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      const idempotencyKey = extractIdempotencyKey(request, true)!;
      const body = createWalkInSchema.parse(request.body);

      const { result, emittedEvents } = await createWalkInTx(db, {
        scopeKey: deriveIdempotencyScopeKey(request, env.PUBLIC_TOKEN_HMAC_SECRET),
        method: request.method,
        path: request.routeOptions.url ?? '/api/v1/public/walk-ins',
        idempotencyKey,
        rawBody: body,
        organisationScopeId: null,
        actorRole: 'public',
        actorUserId: null,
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
    '/api/v1/public/appointments/:manageToken',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      const { manageToken } = manageTokenParamSchema.parse(request.params);
      if (manageToken.length < 20) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const manageTokenHash = hashPublicToken(manageToken, env.PUBLIC_TOKEN_HMAC_SECRET);
      const [row] = await db
        .select({
          branchId: appointments.branchId,
          branchName: branches.name,
          branchTimezone: branches.timezone,
          serviceId: appointments.serviceId,
          serviceName: services.name,
          slotStart: appointments.slotStart,
          slotEnd: appointments.slotEnd,
          slotUtcOffset: appointments.slotUtcOffset,
          businessDate: appointments.businessDate,
          status: appointments.status,
        })
        .from(appointments)
        .innerJoin(branches, eq(appointments.branchId, branches.id))
        .innerJoin(services, eq(appointments.serviceId, services.id))
        .where(eq(appointments.publicManageTokenHash, manageTokenHash))
        .limit(1);

      if (!row) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      return reply.status(200).send({
        branchId: row.branchId,
        branchName: row.branchName,
        branchTimezone: row.branchTimezone,
        serviceId: row.serviceId,
        serviceName: row.serviceName,
        slotStartUtc: row.slotStart.toISOString(),
        slotEndUtc: row.slotEnd.toISOString(),
        slotUtcOffset: row.slotUtcOffset,
        businessDate: row.businessDate,
        status: row.status,
      });
    },
  );

  app.post(
    '/api/v1/public/appointments/:manageToken/cancel',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      const { manageToken } = manageTokenParamSchema.parse(request.params);
      if (manageToken.length < 20) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const body = request.body ? cancelAppointmentSchema.parse(request.body) : {};
      const manageTokenHash = hashPublicToken(manageToken, env.PUBLIC_TOKEN_HMAC_SECRET);

      const outcome = await cancelAppointmentTx(db, {
        publicManageTokenHash: manageTokenHash,
        actorRole: 'public',
        actorUserId: null,
        reason: body.reason,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send({
        appointmentId: outcome.appointmentId,
        status: outcome.status,
      });
    },
  );

  app.post(
    '/api/v1/public/appointments/:manageToken/reschedule',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      const { manageToken } = manageTokenParamSchema.parse(request.params);
      if (manageToken.length < 20) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const idempotencyKey = extractIdempotencyKey(request, true)!;
      const body = rescheduleAppointmentSchema.parse(request.body);
      const manageTokenHash = hashPublicToken(manageToken, env.PUBLIC_TOKEN_HMAC_SECRET);

      const result = await rescheduleAppointmentTx(db, {
        scopeKey: deriveIdempotencyScopeKey(request, env.PUBLIC_TOKEN_HMAC_SECRET),
        method: request.method,
        path: `/api/v1/public/appointments/${manageTokenHash}/reschedule`,
        idempotencyKey,
        rawBody: body,
        publicManageTokenHash: manageTokenHash,
        actorRole: 'public',
        actorUserId: null,
        newSlotStartUtc: body.newSlotStartUtc,
        reason: body.reason,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      return sendIdempotentReply(reply, result);
    },
  );

  app.post(
    '/api/v1/public/appointments/check-in',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      const auth = await resolveOptionalAuth(request, env, db);
      const body = publicCheckInBodySchema.parse(request.body);

      const [appt] = await db
        .select({
          id: appointments.id,
          organisationId: appointments.organisationId,
          branchId: appointments.branchId,
        })
        .from(appointments)
        .where(
          and(
            eq(appointments.confirmationCode, body.confirmationCode.toUpperCase()),
            ...(body.branchId ? [eq(appointments.branchId, body.branchId)] : []),
          ),
        )
        .limit(1);

      if (!appt) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const actorRole = auth
        ? resolveActorRoleForScope(auth, appt.organisationId, appt.branchId, [
            'customer',
            'receptionist',
            'branch_manager',
            'org_admin',
          ])
        : 'public';

      const outcome = await checkInAppointmentTx(db, {
        organisationScopeId: auth && !auth.isPlatformAdmin ? appt.organisationId : null,
        appointmentId: appt.id,
        actorRole,
        actorUserId: auth?.userId ?? null,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send(outcome.body);
    },
  );

  app.get(
    '/api/v1/public/queues/:queueSessionId/summary',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
    const { queueSessionId } = queueSessionParamSchema.parse(request.params);

    const [session] = await db
      .select({
        id: queueSessions.id,
        branchId: queueSessions.branchId,
        serviceId: queueSessions.serviceId,
        businessDate: queueSessions.businessDate,
        status: queueSessions.status,
        lastEventSequence: queueSessions.lastEventSequence,
        updatedAt: queueSessions.updatedAt,
        serviceName: services.name,
        averageDurationMinutes: services.averageDurationMinutes,
        branchName: branches.name,
      })
      .from(queueSessions)
      .innerJoin(services, eq(queueSessions.serviceId, services.id))
      .innerJoin(branches, eq(queueSessions.branchId, branches.id))
      .where(eq(queueSessions.id, queueSessionId))
      .limit(1);

    if (!session) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Queue session not found');
    }

    const activeTokens = await db
      .select({
        displayCode: tokens.displayCode,
        status: tokens.status,
        counterName: counters.name,
      })
      .from(tokens)
      .leftJoin(counters, eq(tokens.counterId, counters.id))
      .where(
        and(
          eq(tokens.queueSessionId, session.id),
          inArray(tokens.status, ['called', 'serving']),
        ),
      )
      .orderBy(asc(tokens.calledAt));

    const [waitingRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(tokens)
      .where(and(eq(tokens.queueSessionId, session.id), eq(tokens.status, 'waiting')));
    const waitingCount = waitingRow?.count ?? 0;

    const [activeCountersRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(counters)
      .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
      .where(
        and(
          eq(counters.branchId, session.branchId),
          eq(counters.status, 'open'),
          eq(counters.active, true),
          isNull(counters.deletedAt),
          eq(counterServices.serviceId, session.serviceId),
        ),
      );
    const activeCounters = activeCountersRow?.count ?? 0;

    const est = computeEstimatedWait({
      eligibleAhead: waitingCount,
      avgDurationMinutes: session.averageDurationMinutes,
      activeCounters,
    });

    return reply.status(200).send({
      queueSessionId: session.id,
      branchName: session.branchName,
      serviceName: session.serviceName,
      businessDate: session.businessDate,
      status: session.status,
      lastEventId: `${session.id}:${session.lastEventSequence}`,
      nowServing: activeTokens
        .filter((t) => t.status === 'serving' && t.counterName)
        .map((t) => ({ displayCode: t.displayCode, counterName: t.counterName! })),
      nowCalling: activeTokens
        .filter((t) => t.status === 'called' && t.counterName)
        .map((t) => ({ displayCode: t.displayCode, counterName: t.counterName! })),
      waitingCount,
      activeCounters,
      estimatedWaitMinutes: est.estimatedWaitMinutes,
      isEstimate: true,
      estimateReason: est.estimateReason,
      updatedAt: session.updatedAt.toISOString(),
    });
  });
}
