import { redactErrorMessage } from '@queueos/config';
import {
  ERROR_CODES,
  createOrganisationSchema,
  paginationQuerySchema,
  updateOrganisationSchema,
  uuidSchema,
} from '@queueos/contracts';
import { Queue } from 'bullmq';
import { and, desc, eq, gte, isNull, lt, or, sql } from 'drizzle-orm';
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

const OUTBOX_MAX_ATTEMPTS = 5;

const BULLMQ_QUEUES = [
  'outbox-relay',
  'reminders',
  'expiry',
  'analytics',
  'notifications',
  'cleanup',
] as const;

type BullQueueName = (typeof BULLMQ_QUEUES)[number];

const BULLMQ_JOB_ID_PATTERN = /^bullmq:([a-z-]+):([A-Za-z0-9_.:-]{1,160})$/;

export function registerPlatformRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);
  const bullQueues = new Map<BullQueueName, Queue>();

  const getBullQueue = (queueName: BullQueueName): Queue | null => {
    if (!redis || redis.status !== 'ready') {
      return null;
    }
    let queue = bullQueues.get(queueName);
    if (!queue) {
      const connection = redis.duplicate({ maxRetriesPerRequest: null });
      queue = new Queue(queueName, { connection });
      bullQueues.set(queueName, queue);
    }
    return queue;
  };

  app.addHook('onClose', async () => {
    await Promise.allSettled(Array.from(bullQueues.values()).map((q) => q.close()));
    bullQueues.clear();
  });

  const metricsHandler = async () => {
    const [pendingRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(eq(outboxEvents.status, 'pending'));

    const [failedRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxEvents)
      .where(and(eq(outboxEvents.status, 'failed'), gte(outboxEvents.attempts, OUTBOX_MAX_ATTEMPTS)));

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

  const metricsPreHandlers =
    env.NODE_ENV === 'production'
      ? [authenticate, async (req: Parameters<typeof requirePlatformAdmin>[0]) => requirePlatformAdmin(req)]
      : [];

  app.get('/metrics', { config: { rateLimit: false }, preHandler: metricsPreHandlers }, metricsHandler);
  app.get(
    '/api/v1/metrics',
    { config: { rateLimit: false }, preHandler: metricsPreHandlers },
    metricsHandler,
  );

  app.get(
    '/api/v1/platform/organisations',
    { preHandler: [authenticate, async (req) => requirePlatformAdmin(req)] },
    async (request, reply) => {
      const { cursor, limit } = paginationQuerySchema.parse(request.query);
      const conditions = [isNull(organisations.deletedAt)];

      if (cursor) {
        const decoded = decodeCursor<{ createdAt: string; id: string }>(cursor);
        const dt = new Date(decoded.createdAt);
        if (Number.isNaN(dt.getTime()) || !uuidSchema.safeParse(decoded.id).success) {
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
        .where(and(eq(outboxEvents.status, 'failed'), gte(outboxEvents.attempts, OUTBOX_MAX_ATTEMPTS)))
        .orderBy(desc(outboxEvents.createdAt))
        .limit(100);

      const jobs: Array<{
        id: string;
        queue: string;
        jobId: string;
        name: string;
        attempts: number;
        lastError: string;
        failedAt: string;
      }> = failedOutbox.map((ev) => ({
        id: ev.id,
        queue: 'outbox-relay',
        jobId: ev.id,
        name: ev.eventType,
        attempts: ev.attempts,
        lastError: redactErrorMessage(ev.lastError ?? 'Outbox relay failed'),
        failedAt: ev.availableAt.toISOString(),
      }));

      if (redis && redis.status === 'ready') {
        for (const queueName of BULLMQ_QUEUES) {
          const queue = getBullQueue(queueName);
          if (!queue) continue;
          const failedJobs = await queue.getFailed(0, 49).catch(() => []);
          for (const job of failedJobs) {
            const rawId = job.id;
            if (!rawId) continue;
            const compositeId = `bullmq:${queueName}:${rawId}`;
            jobs.push({
              id: compositeId,
              queue: queueName,
              jobId: compositeId,
              name: job.name ?? queueName,
              attempts: job.attemptsMade ?? 0,
              lastError: redactErrorMessage(job.failedReason ?? 'BullMQ job failed'),
              failedAt: new Date(job.finishedOn ?? job.timestamp ?? Date.now()).toISOString(),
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
        const match = BULLMQ_JOB_ID_PATTERN.exec(jobId);
        if (!match) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
        }
        const queueName = match[1] as BullQueueName;
        const rawId = match[2]!;
        if (!BULLMQ_QUEUES.includes(queueName) || rawId.includes('..')) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
        }
        const queue = getBullQueue(queueName);
        if (!queue) {
          throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Redis unavailable for BullMQ retry');
        }
        const job = await queue.getJob(rawId);
        if (!job) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
        }
        const state = await job.getState();
        if (state !== 'failed') {
          throw new AppError(409, ERROR_CODES.INVALID_TRANSITION, `Job is in '${state}' state, not failed`);
        }
        await job.retry('failed');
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
          attempts: 0,
          availableAt: now,
          lastError: null,
        })
        .where(
          and(
            eq(outboxEvents.id, parsedUuid.data),
            eq(outboxEvents.status, 'failed'),
            gte(outboxEvents.attempts, OUTBOX_MAX_ATTEMPTS),
          ),
        )
        .returning({ id: outboxEvents.id });

      if (!retried) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'DLQ job not found');
      }

      return reply.status(200).send({ ok: true, jobId: retried.id, status: 'pending' });
    },
  );
}
