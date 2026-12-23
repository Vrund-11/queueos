import {
  ERROR_CODES,
  cancelAppointmentSchema,
  checkInSchema,
  createAppointmentSchema,
  paginationQuerySchema,
  rescheduleAppointmentSchema,
  uuidSchema,
} from '@queueos/contracts';
import { and, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import { appointments, branches, customers, queueSessions, services } from '../../db/schema/index.js';
import {
  decodeCursor,
  encodeCursor,
  resolveActorRoleForScope,
  resolveOptionalAuth,
} from '../../lib/auth-helpers.js';
import { AppError } from '../../lib/errors.js';
import {
  deriveIdempotencyScopeKey,
  extractIdempotencyKey,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  bookAppointmentTx,
  cancelAppointmentTx,
  checkInAppointmentTx,
  rescheduleAppointmentTx,
} from '../../lib/queue-tx.js';
import { publishSseEvents } from '../../lib/sse-publish.js';
import { createAuthenticatePreHandler } from '../../plugins/auth.js';

const appointmentParamSchema = z.object({ appointmentId: uuidSchema });
const queueSessionParamSchema = z.object({ queueSessionId: uuidSchema });

export function registerAppointmentRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  app.post(
    '/api/v1/appointments',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      const auth = await resolveOptionalAuth(request, env, db);
      const idempotencyKey = extractIdempotencyKey(request, true)!;
      const body = createAppointmentSchema.parse(request.body);

      const [branch] = await db
        .select({ id: branches.id, organisationId: branches.organisationId })
        .from(branches)
        .where(and(eq(branches.id, body.branchId), isNull(branches.deletedAt)))
        .limit(1);

      const isStaffForBranch = Boolean(
        auth &&
          branch &&
          (auth.isPlatformAdmin ||
            auth.memberships.some(
              (m) =>
                m.organisationId === branch.organisationId &&
                m.status === 'active' &&
                m.role !== 'customer' &&
                (m.branchId === null || m.branchId === branch.id),
            )),
      );

      const result = await bookAppointmentTx(db, {
        scopeKey: deriveIdempotencyScopeKey(request, env.PUBLIC_TOKEN_HMAC_SECRET),
        method: request.method,
        path: request.routeOptions.url ?? '/api/v1/appointments',
        idempotencyKey,
        rawBody: body,
        organisationScopeId: null,
        actorUserId: auth?.userId ?? null,
        customerUserId: isStaffForBranch ? null : (auth?.userId ?? null),
        branchId: body.branchId,
        serviceId: body.serviceId,
        slotStartUtc: body.slotStartUtc,
        customer: body.customer,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      return sendIdempotentReply(reply, result);
    },
  );

  app.get(
    '/api/v1/appointments/me',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { cursor, limit } = paginationQuerySchema.parse(request.query);

      const customerConds = [eq(customers.userId, auth.userId), isNull(customers.deletedAt)];
      if (request.headers['x-tenant-org-id'] && auth.activeTenantOrgId) {
        customerConds.push(eq(customers.organisationId, auth.activeTenantOrgId));
      }

      const custRows = await db
        .select({ id: customers.id })
        .from(customers)
        .where(and(...customerConds));

      if (custRows.length === 0) {
        return reply.status(200).send({
          data: [],
          page: { nextCursor: null, hasMore: false },
        });
      }

      const customerIds = custRows.map((c) => c.id);
      const conditions = [inArray(appointments.customerId, customerIds)];

      if (cursor) {
        const decoded = decodeCursor<{ slotStart: string; id: string }>(cursor);
        const cursorDate = new Date(decoded.slotStart);
        if (Number.isNaN(cursorDate.getTime()) || !uuidSchema.safeParse(decoded.id).success) {
          throw new AppError(400, ERROR_CODES.INVALID_CURSOR, 'Invalid appointment cursor');
        }
        conditions.push(
          or(
            lt(appointments.slotStart, cursorDate),
            and(eq(appointments.slotStart, cursorDate), lt(appointments.id, decoded.id)),
          )!,
        );
      }

      const rows = await db
        .select({
          id: appointments.id,
          organisationId: appointments.organisationId,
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
          confirmationCode: appointments.confirmationCode,
          queueSessionId: queueSessions.id,
          createdAt: appointments.createdAt,
        })
        .from(appointments)
        .innerJoin(branches, eq(appointments.branchId, branches.id))
        .innerJoin(services, eq(appointments.serviceId, services.id))
        .leftJoin(
          queueSessions,
          and(
            eq(queueSessions.branchId, appointments.branchId),
            eq(queueSessions.serviceId, appointments.serviceId),
            eq(queueSessions.businessDate, appointments.businessDate),
          ),
        )
        .where(and(...conditions))
        .orderBy(desc(appointments.slotStart), desc(appointments.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit);
      const lastItem = items[items.length - 1];
      const nextCursor =
        hasMore && lastItem
          ? encodeCursor({ slotStart: lastItem.slotStart.toISOString(), id: lastItem.id })
          : null;

      return reply.status(200).send({
        data: items.map((r) => ({
          id: r.id,
          branchId: r.branchId,
          branchName: r.branchName,
          branchTimezone: r.branchTimezone,
          serviceId: r.serviceId,
          serviceName: r.serviceName,
          slotStartUtc: r.slotStart.toISOString(),
          slotEndUtc: r.slotEnd.toISOString(),
          slotUtcOffset: r.slotUtcOffset,
          businessDate: r.businessDate,
          status: r.status,
          confirmationCode: r.confirmationCode,
          queueSessionId: r.queueSessionId ?? null,
        })),
        page: { nextCursor, hasMore },
      });
    },
  );

  app.get(
    '/api/v1/appointments/:appointmentId',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { appointmentId } = appointmentParamSchema.parse(request.params);

      const [appt] = await db
        .select()
        .from(appointments)
        .where(eq(appointments.id, appointmentId))
        .limit(1);

      if (!appt) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const role = resolveActorRoleForScope(auth, appt.organisationId, appt.branchId);
      if (role === 'customer') {
        const [cust] = await db
          .select({ userId: customers.userId })
          .from(customers)
          .where(eq(customers.id, appt.customerId))
          .limit(1);
        if (cust?.userId !== auth.userId) {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Cannot view another customer appointment');
        }
      }

      return reply.status(200).send({
        appointment: {
          id: appt.id,
          branchId: appt.branchId,
          serviceId: appt.serviceId,
          slotStartUtc: appt.slotStart.toISOString(),
          slotEndUtc: appt.slotEnd.toISOString(),
          slotUtcOffset: appt.slotUtcOffset,
          businessDate: appt.businessDate,
          status: appt.status,
          confirmationCode: appt.confirmationCode,
          version: appt.version,
        },
      });
    },
  );

  app.post(
    '/api/v1/appointments/:appointmentId/cancel',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { appointmentId } = appointmentParamSchema.parse(request.params);
      const body = request.body ? cancelAppointmentSchema.parse(request.body) : {};

      const [peek] = await db
        .select({ organisationId: appointments.organisationId, branchId: appointments.branchId })
        .from(appointments)
        .where(eq(appointments.id, appointmentId))
        .limit(1);

      if (!peek) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const actorRole = resolveActorRoleForScope(auth, peek.organisationId, peek.branchId, [
        'customer',
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await cancelAppointmentTx(db, {
        appointmentId,
        organisationScopeId: auth.isPlatformAdmin ? null : peek.organisationId,
        actorRole,
        actorUserId: auth.userId,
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
    '/api/v1/appointments/:appointmentId/reschedule',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { appointmentId } = appointmentParamSchema.parse(request.params);
      const idempotencyKey = extractIdempotencyKey(request, true)!;
      const body = rescheduleAppointmentSchema.parse(request.body);

      const [peek] = await db
        .select({ organisationId: appointments.organisationId, branchId: appointments.branchId })
        .from(appointments)
        .where(eq(appointments.id, appointmentId))
        .limit(1);

      if (!peek) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const actorRole = resolveActorRoleForScope(auth, peek.organisationId, peek.branchId, [
        'customer',
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const result = await rescheduleAppointmentTx(db, {
        scopeKey: deriveIdempotencyScopeKey(request, env.PUBLIC_TOKEN_HMAC_SECRET),
        method: request.method,
        path: `/api/v1/appointments/${appointmentId}/reschedule`,
        idempotencyKey,
        rawBody: body,
        appointmentId,
        organisationScopeId: auth.isPlatformAdmin ? null : peek.organisationId,
        actorRole,
        actorUserId: auth.userId,
        newSlotStartUtc: body.newSlotStartUtc,
        reason: body.reason,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      return sendIdempotentReply(reply, result);
    },
  );

  app.post(
    '/api/v1/appointments/:appointmentId/check-in',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { appointmentId } = appointmentParamSchema.parse(request.params);

      const [peek] = await db
        .select({ organisationId: appointments.organisationId, branchId: appointments.branchId })
        .from(appointments)
        .where(eq(appointments.id, appointmentId))
        .limit(1);

      if (!peek) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const actorRole = resolveActorRoleForScope(auth, peek.organisationId, peek.branchId, [
        'customer',
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await checkInAppointmentTx(db, {
        organisationScopeId: auth.isPlatformAdmin ? null : peek.organisationId,
        appointmentId,
        actorRole,
        actorUserId: auth.userId,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send(outcome.body);
    },
  );

  app.post(
    '/api/v1/queues/:queueSessionId/check-in',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { queueSessionId } = queueSessionParamSchema.parse(request.params);
      const body = checkInSchema.parse(request.body);

      const [session] = await db
        .select({ organisationId: queueSessions.organisationId, branchId: queueSessions.branchId })
        .from(queueSessions)
        .where(eq(queueSessions.id, queueSessionId))
        .limit(1);

      if (!session) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Queue session not found');
      }

      const actorRole = resolveActorRoleForScope(auth, session.organisationId, session.branchId, [
        'customer',
        'receptionist',
        'branch_manager',
        'org_admin',
      ]);

      const outcome = await checkInAppointmentTx(db, {
        organisationScopeId: auth.isPlatformAdmin ? null : session.organisationId,
        queueSessionScopeId: queueSessionId,
        appointmentId: body.appointmentId,
        confirmationCode: body.confirmationCode,
        actorRole,
        actorUserId: auth.userId,
        webOrigin: env.WEB_ORIGIN,
        publicTokenSecret: env.PUBLIC_TOKEN_HMAC_SECRET,
      });

      await publishSseEvents(redis, outcome.emittedEvents);
      return reply.status(200).send(outcome.body);
    },
  );
}
