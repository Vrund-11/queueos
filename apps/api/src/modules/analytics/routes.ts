import {
  ERROR_CODES,
  analyticsRangeQuerySchema,
  noShowAnalyticsSchema,
  waitTimeAnalyticsSchema,
} from '@queueos/contracts';
import { and, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { CoreModulesContext } from '../../app.js';
import {
  appointments,
  branches,
  counters,
  queueSessions,
  tokens,
} from '../../db/schema/index.js';
import { resolveActorRoleForScope } from '../../lib/auth-helpers.js';
import { AppError } from '../../lib/errors.js';
import { resolveQueuePolicy } from '../../lib/queue-tx.js';
import { createAuthenticatePreHandler } from '../../plugins/auth.js';

export function registerAnalyticsRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  app.get(
    '/api/v1/analytics/wait-times',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const query = analyticsRangeQuerySchema.parse(request.query);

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

      const policy = await resolveQueuePolicy(db, branch.id, null);

      const rows = await db
        .select({
          status: tokens.status,
          createdAt: tokens.createdAt,
          checkedInAt: tokens.checkedInAt,
          calledAt: tokens.calledAt,
          servingAt: tokens.servingAt,
          completedAt: tokens.completedAt,
        })
        .from(tokens)
        .innerJoin(queueSessions, eq(tokens.queueSessionId, queueSessions.id))
        .where(
          and(
            eq(tokens.organisationId, branch.organisationId),
            eq(tokens.branchId, branch.id),
            gte(queueSessions.businessDate, query.from),
            lte(queueSessions.businessDate, query.to),
          ),
        );

      const completed = rows.filter((r) => r.status === 'completed');
      const waitSamplesMin: number[] = [];
      const serviceSamplesMin: number[] = [];
      let slaMetCount = 0;

      for (const r of completed) {
        const waitStart = r.checkedInAt ?? r.createdAt;
        const waitEnd = r.servingAt ?? r.calledAt;
        if (waitEnd) {
          const waitMin = Math.max(0, (waitEnd.getTime() - waitStart.getTime()) / 60_000);
          waitSamplesMin.push(waitMin);
          if (waitMin <= policy.slaTargetWaitMinutes) {
            slaMetCount += 1;
          }
        }
        if (r.servingAt && r.completedAt) {
          const svcMin = Math.max(0, (r.completedAt.getTime() - r.servingAt.getTime()) / 60_000);
          serviceSamplesMin.push(svcMin);
        }
      }

      const avg = (arr: number[]): number | null =>
        arr.length === 0
          ? null
          : Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100;

      const hourFormatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: branch.timezone,
        hour: '2-digit',
        hourCycle: 'h23',
      });

      const hourlyMap = new Map<string, { waitingCount: number; completedCount: number }>();
      for (const r of rows) {
        const createdHour = `${hourFormatter.format(r.createdAt)}:00`;
        const entry = hourlyMap.get(createdHour) ?? { waitingCount: 0, completedCount: 0 };
        entry.waitingCount += 1;
        hourlyMap.set(createdHour, entry);

        if (r.status === 'completed' && r.completedAt) {
          const compHour = `${hourFormatter.format(r.completedAt)}:00`;
          const compEntry = hourlyMap.get(compHour) ?? { waitingCount: 0, completedCount: 0 };
          compEntry.completedCount += 1;
          hourlyMap.set(compHour, compEntry);
        }
      }

      const hourly = Array.from(hourlyMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([hour, counts]) => ({ hour, ...counts }));

      const payload = waitTimeAnalyticsSchema.parse({
        branchId: branch.id,
        from: query.from,
        to: query.to,
        averageWaitMinutes: avg(waitSamplesMin),
        averageServiceMinutes: avg(serviceSamplesMin),
        slaComplianceRate:
          waitSamplesMin.length > 0
            ? Math.round((slaMetCount / waitSamplesMin.length) * 10000) / 10000
            : null,
        totalServed: completed.length,
        hourly,
      });

      return reply.status(200).send(payload);
    },
  );

  app.get(
    '/api/v1/analytics/no-shows',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const query = analyticsRangeQuerySchema.parse(request.query);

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

      const apptRows = await db
        .select({ status: appointments.status })
        .from(appointments)
        .where(
          and(
            eq(appointments.organisationId, branch.organisationId),
            eq(appointments.branchId, branch.id),
            gte(appointments.businessDate, query.from),
            lte(appointments.businessDate, query.to),
          ),
        );

      const totalAppointments = apptRows.length;
      const noShowCount = apptRows.filter((a) => a.status === 'no_show').length;
      const utilisedCount = apptRows.filter(
        (a) => a.status === 'checked_in' || a.status === 'completed',
      ).length;

      const throughputRows = await db
        .select({
          counterId: counters.id,
          counterName: counters.name,
          servedCount: sql<number>`count(${tokens.id})::int`,
        })
        .from(tokens)
        .innerJoin(queueSessions, eq(tokens.queueSessionId, queueSessions.id))
        .innerJoin(counters, eq(tokens.counterId, counters.id))
        .where(
          and(
            eq(tokens.organisationId, branch.organisationId),
            eq(tokens.branchId, branch.id),
            eq(tokens.status, 'completed'),
            gte(queueSessions.businessDate, query.from),
            lte(queueSessions.businessDate, query.to),
          ),
        )
        .groupBy(counters.id, counters.name);

      const payload = noShowAnalyticsSchema.parse({
        branchId: branch.id,
        from: query.from,
        to: query.to,
        totalAppointments,
        noShowCount,
        noShowRate:
          totalAppointments > 0
            ? Math.round((noShowCount / totalAppointments) * 10000) / 10000
            : null,
        appointmentUtilisationRate:
          totalAppointments > 0
            ? Math.round((utilisedCount / totalAppointments) * 10000) / 10000
            : null,
        counterThroughput: throughputRows,
      });

      return reply.status(200).send(payload);
    },
  );
}
