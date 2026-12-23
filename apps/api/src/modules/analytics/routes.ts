import {
  ERROR_CODES,
  analyticsRangeQuerySchema,
  noShowAnalyticsSchema,
  waitTimeAnalyticsSchema,
} from '@queueos/contracts';
import { and, asc, eq, gte, isNull, lte, sql } from 'drizzle-orm';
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

const ANALYTICS_SINGLE_DAY_TTL_SECONDS = 900;
const ANALYTICS_RANGE_TTL_SECONDS = 300;

function formatHourInTz(instant: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hour12: false,
    }).formatToParts(instant);
    const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
    return `${hourPart === '24' ? '00' : hourPart}:00`;
  } catch {
    return `${String(instant.getUTCHours()).padStart(2, '0')}:00`;
  }
}

export function registerAnalyticsRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  async function computeWaitTimes(branch: { id: string; organisationId: string; timezone: string }, from: string, to: string) {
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
          gte(queueSessions.businessDate, from),
          lte(queueSessions.businessDate, to),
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

    const hourlyMap = new Map<string, { waitingCount: number; completedCount: number }>();
    for (const r of rows) {
      if (r.status !== 'booked') {
        const entryHour = formatHourInTz(r.checkedInAt ?? r.createdAt, branch.timezone);
        const entry = hourlyMap.get(entryHour) ?? { waitingCount: 0, completedCount: 0 };
        entry.waitingCount += 1;
        hourlyMap.set(entryHour, entry);
      }

      if (r.status === 'completed' && r.completedAt) {
        const compHour = formatHourInTz(r.completedAt, branch.timezone);
        const compEntry = hourlyMap.get(compHour) ?? { waitingCount: 0, completedCount: 0 };
        compEntry.completedCount += 1;
        hourlyMap.set(compHour, compEntry);
      }
    }

    const hourly = Array.from(hourlyMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hour, counts]) => ({ hour, ...counts }));

    return waitTimeAnalyticsSchema.parse({
      branchId: branch.id,
      from,
      to,
      averageWaitMinutes: avg(waitSamplesMin),
      averageServiceMinutes: avg(serviceSamplesMin),
      slaComplianceRate:
        waitSamplesMin.length > 0
          ? Math.round((slaMetCount / waitSamplesMin.length) * 10000) / 10000
          : null,
      totalServed: completed.length,
      hourly,
    });
  }

  async function computeNoShows(branch: { id: string; organisationId: string }, from: string, to: string) {
    const apptRows = await db
      .select({ status: appointments.status })
      .from(appointments)
      .where(
        and(
          eq(appointments.organisationId, branch.organisationId),
          eq(appointments.branchId, branch.id),
          gte(appointments.businessDate, from),
          lte(appointments.businessDate, to),
        ),
      );

    const totalAppointments = apptRows.length;
    const noShowCount = apptRows.filter((a) => a.status === 'no_show').length;
    const utilisedCount = apptRows.filter(
      (a) => a.status === 'checked_in' || a.status === 'completed',
    ).length;

    const branchCounters = await db
      .select({ id: counters.id, name: counters.name })
      .from(counters)
      .where(
        and(
          eq(counters.organisationId, branch.organisationId),
          eq(counters.branchId, branch.id),
          isNull(counters.deletedAt),
        ),
      )
      .orderBy(asc(counters.name));

    const throughputRows = await db
      .select({
        counterId: counters.id,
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
          gte(queueSessions.businessDate, from),
          lte(queueSessions.businessDate, to),
        ),
      )
      .groupBy(counters.id);

    const servedMap = new Map(throughputRows.map((r) => [r.counterId, r.servedCount]));

    return noShowAnalyticsSchema.parse({
      branchId: branch.id,
      from,
      to,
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
      counterThroughput: branchCounters.map((c) => ({
        counterId: c.id,
        counterName: c.name,
        servedCount: servedMap.get(c.id) ?? 0,
      })),
    });
  }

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

      const singleDay = query.from === query.to;
      const snapshotKey = `queueos:analytics:${branch.organisationId}:${branch.id}:${query.from}`;
      const rangeKey = `queueos:analytics:wait:${branch.organisationId}:${branch.id}:${query.from}:${query.to}`;

      if (redis && redis.status === 'ready') {
        try {
          const cached = await redis.get(singleDay ? snapshotKey : rangeKey);
          if (cached) {
            const parsed = JSON.parse(cached) as { waitTimes?: unknown };
            const candidate = singleDay ? parsed.waitTimes : parsed;
            const validated = waitTimeAnalyticsSchema.safeParse(candidate);
            if (validated.success) {
              return reply.status(200).send(validated.data);
            }
          }
        } catch {
          // cache miss or parse error; fall through to DB
        }
      }

      const payload = await computeWaitTimes(branch, query.from, query.to);

      if (redis && redis.status === 'ready') {
        if (singleDay) {
          const noShows = await computeNoShows(branch, query.from, query.to);
          await redis
            .set(
              snapshotKey,
              JSON.stringify({
                organisationId: branch.organisationId,
                branchId: branch.id,
                businessDate: query.from,
                computedAt: new Date().toISOString(),
                waitTimes: payload,
                noShows,
              }),
              'EX',
              ANALYTICS_SINGLE_DAY_TTL_SECONDS,
            )
            .catch(() => undefined);
        } else {
          await redis
            .set(rangeKey, JSON.stringify(payload), 'EX', ANALYTICS_RANGE_TTL_SECONDS)
            .catch(() => undefined);
        }
      }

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

      const singleDay = query.from === query.to;
      const snapshotKey = `queueos:analytics:${branch.organisationId}:${branch.id}:${query.from}`;
      const rangeKey = `queueos:analytics:noshow:${branch.organisationId}:${branch.id}:${query.from}:${query.to}`;

      if (redis && redis.status === 'ready') {
        try {
          const cached = await redis.get(singleDay ? snapshotKey : rangeKey);
          if (cached) {
            const parsed = JSON.parse(cached) as { noShows?: unknown };
            const candidate = singleDay ? parsed.noShows : parsed;
            const validated = noShowAnalyticsSchema.safeParse(candidate);
            if (validated.success) {
              return reply.status(200).send(validated.data);
            }
          }
        } catch {
          // fall through to DB
        }
      }

      const payload = await computeNoShows(branch, query.from, query.to);

      if (redis && redis.status === 'ready') {
        if (singleDay) {
          const waitTimes = await computeWaitTimes(branch, query.from, query.to);
          await redis
            .set(
              snapshotKey,
              JSON.stringify({
                organisationId: branch.organisationId,
                branchId: branch.id,
                businessDate: query.from,
                computedAt: new Date().toISOString(),
                waitTimes,
                noShows: payload,
              }),
              'EX',
              ANALYTICS_SINGLE_DAY_TTL_SECONDS,
            )
            .catch(() => undefined);
        } else {
          await redis
            .set(rangeKey, JSON.stringify(payload), 'EX', ANALYTICS_RANGE_TTL_SECONDS)
            .catch(() => undefined);
        }
      }

      return reply.status(200).send(payload);
    },
  );
}
