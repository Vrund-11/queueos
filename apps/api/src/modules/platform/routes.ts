import {
  ERROR_CODES,
  createOrganisationSchema,
  paginationQuerySchema,
  updateOrganisationSchema,
  uuidSchema,
} from '@queueos/contracts';
import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import { organisations, outboxEvents } from '../../db/schema/index.js';
import { decodeCursor, encodeCursor } from '../../lib/auth-helpers.js';
import { AppError } from '../../lib/errors.js';
import { getPgErrorCode } from '../../lib/queue-tx.js';
import { getActiveSseConnectionCount } from '../../lib/sse-publish.js';
import { createAuthenticatePreHandler, requirePlatformAdmin } from '../../plugins/auth.js';

const orgParamSchema = z.object({ organisationId: uuidSchema });
const dlqJobParamSchema = z.object({ jobId: z.string().min(1).max(200) });

const BULLMQ_QUEUES = [
  'outbox-relay',
  'reminders',
  'expiry',
  'analytics',
  'notifications',
  'cleanup',
] as const;

export function registerPlatformRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  const metricsHandler = async () => {
    const [pendingRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(eq(outboxEvents.status, 'pending'));

    const [failedRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(eq(outboxEvents.status, 'failed'));

    const mem = process.memoryUsage();
    return {
      status: 'ok' as const,
      uptimeSeconds: Math.floor(process.uptime()),
      sseConnections: getActiveSseConnectionCount(),
      outbox: {
        pending: pendingRow?.count ?? 0,
        failed: failedRow?.count ?? 0,
      },
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
      },
    };
  };

  app.get('/metrics', { config: { rateLimit: false } }, metricsHandler);
  app.get('/api/v1/metrics', { config: { rateLimit: false } }, metricsHandler);

  app.get(
    '/api/v1/platform/organisations',
    { preHandler: [authenticate, async (req) => requirePlatformAdmin(req)] },
    async (request, reply) => {
      const { cursor, limit } = paginationQuerySchema.parse(request.query);
      const conditions = [isNull(organisations.deletedAt)];

      if (cursor) {
        const decoded = decodeCursor<{ createdAt: string; id: string }>(cursor);
        const dt = new Date(decoded.createdAt);
        if (Number.isNaN(dt.getTime()) || typeof decoded.id !== 'string') {
          throw new AppError(400, ERROR_CODES.INVALID_CURSOR, 'Invalid cursor');
        }
        conditions.push(
          or(
            lt(organisations.createdAt, dt),
            and(eq(organisations.createdAt, dt), lt(organisations.id, decoded.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(organisations)
        .where(and(...conditions))
        .orderBy(desc(organisations.createdAt), desc(organisations.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit);
      const last = items[items.length - 1];
      const nextCursor =
        hasMore && last
          ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
          : null;

      return reply.status(200).send({
        data: items,
        page: { nextCursor, hasMore },
      });
    },
  );

  app.post(
    '/api/v1/platform/organisations',
    { preHandler: [authenticate, async (req) => requirePlatformAdmin(req)] },
    async (request, reply) => {
      const body = createOrganisationSchema.parse(request.body);
      try {
        const [created] = await db
          .insert(organisations)
          .values({
            name: body.name,
            slug: body.slug,
            timezone: body.timezone,
            status: 'active',
          })
          .returning();

        return reply.status(201).send({ organisation: created });
      } catch (err) {
        if (getPgErrorCode(err) === '23505') {
          throw new AppError(409, ERROR_CODES.VALIDATION_ERROR, 'Organisation slug already exists');
        }
        throw err;
      }
    },
  );

  app.patch(
    '/api/v1/platform/organisations/:organisationId',
    { preHandler: [authenticate, async (req) => requirePlatformAdmin(req)] },
    async (request, reply) => {
      const { organisationId } = orgParamSchema.parse(request.params);
      const body = updateOrganisationSchema.parse(request.body);

      const [updated] = await db
        .update(organisations)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(organisations.id, organisationId), isNull(organisations.deletedAt)))
        .returning();

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found');
      }

      return reply.status(200).send({ organisation: updated });
    },
  );

  app.get(
    '/api/v1/platform/dlq',
    { preHandler: [authenticate, async (req) => requirePlatformAdmin(req)] },
    async (_request, reply) => {
      const failedOutbox = await db
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.status, 'failed'))
        .orderBy(desc(outboxEvents.createdAt))
        .limit(100);

      const jobs: Array<{
        jobId: string;
        source: 'outbox' | 'bullmq';
        queue: string;
        name: string;
        error: string | null;
        attempts: number;
        createdAt: string;
      }> = failedOutbox.map((ev) => ({
        jobId: ev.id,
        source: 'outbox',
        queue: 'outbox-relay',
        name: ev.eventType,
        error: ev.lastError,
        attempts: ev.attempts,
        createdAt: ev.createdAt.toISOString(),
      }));

      if (redis && redis.status === 'ready') {
        for (const queueName of BULLMQ_QUEUES) {
          const failedIds = await redis.zrange(`bull:${queueName}:failed`, 0, 49);
          for (const rawId of failedIds) {
            const hash = await redis.hgetall(`bull:${queueName}:${rawId}`);
            jobs.push({
              jobId: `bullmq:${queueName}:${rawId}`,
              source: 'bullmq',
              queue: queueName,
              name: hash.name ?? queueName,
              error: hash.failedReason ?? null,
              attempts: Number(hash.attemptsMade ?? 0),
              createdAt: hash.timestamp
                ? new Date(Number(hash.timestamp)).toISOString()
                : new Date().toISOString(),
            });
          }
        }
      }

      return reply.status(200).send({ data: jobs });
    },
  );

  app.post(
    '/api/v1/platform/dlq/:jobId/retry',
    { preHandler: [authenticate, async (req) => requirePlatformAdmin(req)] },
    async (request, reply) => {
      const { jobId } = dlqJobParamSchema.parse(request.params);

      if (jobId.startsWith('bullmq:')) {
        if (!redis || redis.status !== 'ready') {
          throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Redis unavailable for BullMQ retry');
        }
        const [, queueName, rawId] = jobId.split(':');
        if (!queueName || !rawId || !BULLMQ_QUEUES.includes(queueName as (typeof BULLMQ_QUEUES)[number])) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
        }
        const removed = await redis.zrem(`bull:${queueName}:failed`, rawId);
        if (removed === 0) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
        }
        await redis.hdel(`bull:${queueName}:${rawId}`, 'failedReason', 'finishedOn');
        await redis.lpush(`bull:${queueName}:wait`, rawId);
        return reply.status(200).send({ ok: true, jobId, status: 'requeued' });
      }

      const parsedUuid = uuidSchema.safeParse(jobId);
      if (!parsedUuid.success) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
      }

      const now = new Date();
      const [retried] = await db
        .update(outboxEvents)
        .set({
          status: 'pending',
          availableAt: now,
          lastError: null,
        })
        .where(and(eq(outboxEvents.id, parsedUuid.data), eq(outboxEvents.status, 'failed')))
        .returning({ id: outboxEvents.id });

      if (!retried) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
      }

      return reply.status(200).send({ ok: true, jobId: retried.id, status: 'pending' });
    },
  );
}
