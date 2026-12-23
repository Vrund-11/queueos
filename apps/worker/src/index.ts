import { pathToFileURL } from 'node:url';
import { loadDotEnvFile, loadEnv, type AppEnv } from '@queueos/config';
import { type JobsOptions, type Job, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import nodemailer from 'nodemailer';
import type { Logger } from 'pino';
import { createPgPool, type PgPoolLike } from './db.js';
import { persistToDlq, redactErrorMessage } from './dlq.js';
import { type AnalyticsJobData, processAnalyticsJob } from './handlers/analytics.js';
import { processCleanupJob } from './handlers/cleanup.js';
import { processExpiryJob } from './handlers/expiry.js';
import { type NotificationJobData, processNotificationJob } from './handlers/notifications.js';
import { processOutboxRelayBatch } from './handlers/outbox-relay.js';
import { processReminderJob, type ReminderJobData } from './handlers/reminders.js';
import { createWorkerLogger } from './logger.js';

export const WORKER_QUEUES = [
  'outbox-relay',
  'reminders',
  'expiry',
  'analytics',
  'notifications',
  'cleanup',
] as const;

export type WorkerQueueName = (typeof WORKER_QUEUES)[number];

export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: {
    type: 'exponential',
    delay: 1000,
  },
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
};

export const WORKER_SCHEDULES = {
  outboxRelayEveryMs: 250,
  expiryEveryMs: 60_000,
  analyticsEveryMs: 300_000,
  cleanupEveryMs: 3_600_000,
} as const;

export interface WorkerRuntimeOptions {
  envOverrides?: Record<string, string | undefined>;
  pool?: PgPoolLike;
  redis?: Redis;
  mailer?: ReturnType<typeof nodemailer.createTransport>;
  logger?: Logger;
  outboxPollIntervalMs?: number;
}

export interface WorkerRuntime {
  env: AppEnv;
  logger: Logger;
  pool: PgPoolLike;
  redis: Redis;
  mailer: ReturnType<typeof nodemailer.createTransport>;
  queues: Record<WorkerQueueName, Queue>;
  workers: Worker[];
  start: () => Promise<void>;
  close: () => Promise<void>;
}

function createBullConnectionOptions(
  redisUrl: string,
  useTls: boolean,
): {
  url: string;
  maxRetriesPerRequest: null;
  tls?: { rejectUnauthorized: boolean };
} {
  return {
    url: redisUrl,
    maxRetriesPerRequest: null,
    ...(useTls ? { tls: { rejectUnauthorized: true } } : {}),
  };
}

/**
 * Attaches BullMQ `failed` listener that captures exhausted jobs into the redacted Redis DLQ.
 */
export function attachDlqFailureHandler(
  worker: Pick<Worker, 'on'>,
  queueName: WorkerQueueName,
  deps: { redis: Redis; logger: Logger },
): void {
  worker.on('failed', (job: Job | undefined, err: Error) => {
    const redactedError = redactErrorMessage(err);
    const maxAttempts = job?.opts.attempts ?? DEFAULT_JOB_OPTIONS.attempts ?? 5;
    const attemptsMade = job?.attemptsMade ?? 1;

    deps.logger.error(
      {
        queue: queueName,
        jobId: job?.id ?? 'unknown',
        attemptsMade,
        maxAttempts,
        error: redactedError,
      },
      'BullMQ job failed',
    );

    if (job && attemptsMade >= maxAttempts) {
      const payload =
        job.data && typeof job.data === 'object' ? (job.data as Record<string, unknown>) : {};
      const eventType =
        typeof payload.eventType === 'string' ? payload.eventType : job.name;
      const organisationId =
        typeof payload.organisationId === 'string' ? payload.organisationId : undefined;

      void persistToDlq(deps.redis, {
        source: 'bullmq',
        queue: queueName,
        jobId: job.id ?? `${queueName}:${Date.now()}`,
        eventType,
        organisationId,
        attempts: attemptsMade,
        error: err,
        payload: job.data,
      }).catch((dlqErr) => {
        deps.logger.error(
          { queue: queueName, jobId: job.id, err: dlqErr },
          'Failed to persist exhausted BullMQ job to DLQ',
        );
      });
    }
  });
}

/**
 * Initializes QueueOS background worker runtime: PG pool, Redis, Mailpit transport, BullMQ queues,
 * job processors, repeatable schedulers, DLQ capture, and graceful shutdown.
 */
export function createWorkerRuntime(
  overridesOrOptions?: Record<string, string | undefined> | WorkerRuntimeOptions,
): WorkerRuntime {
  const options: WorkerRuntimeOptions =
    overridesOrOptions &&
    ('envOverrides' in overridesOrOptions ||
      'pool' in overridesOrOptions ||
      'redis' in overridesOrOptions ||
      'mailer' in overridesOrOptions ||
      'logger' in overridesOrOptions ||
      'outboxPollIntervalMs' in overridesOrOptions)
      ? (overridesOrOptions as WorkerRuntimeOptions)
      : { envOverrides: overridesOrOptions as Record<string, string | undefined> | undefined };

  loadDotEnvFile();
  const env = loadEnv(options.envOverrides);
  const isProd = env.NODE_ENV === 'production';
  const useRedisTls = isProd || env.REDIS_URL.startsWith('rediss://');
  const logger = options.logger ?? createWorkerLogger(env);
  const pool = options.pool ?? createPgPool(env.DATABASE_URL, { ssl: isProd });

  const redis =
    options.redis ??
    new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      lazyConnect: true,
      ...(useRedisTls ? { tls: { rejectUnauthorized: true } } : {}),
    });
  if (!options.redis) {
    redis.on('error', () => undefined);
  }

  const mailer =
    options.mailer ??
    nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      ...(env.SMTP_USER && env.SMTP_PASS
        ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } }
        : {}),
      ...(isProd ? { tls: { rejectUnauthorized: true } } : {}),
    });

  const connection = createBullConnectionOptions(env.REDIS_URL, useRedisTls);

  const queues: Record<WorkerQueueName, Queue> = {
    'outbox-relay': new Queue('outbox-relay', { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }),
    reminders: new Queue('reminders', { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }),
    expiry: new Queue('expiry', { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }),
    analytics: new Queue('analytics', { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }),
    notifications: new Queue('notifications', {
      connection,
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    }),
    cleanup: new Queue('cleanup', { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS }),
  };

  const workers: Worker[] = [];
  let started = false;

  const start = async (): Promise<void> => {
    if (started) {
      return;
    }
    started = true;

    if (redis.status === 'wait') {
      await redis.connect();
    }

    const outboxWorker = new Worker(
      'outbox-relay',
      async () => {
        await processOutboxRelayBatch({
          pool,
          redis,
          queues: {
            notifications: queues.notifications,
            reminders: queues.reminders,
            analytics: queues.analytics,
          },
          logger,
        });
      },
      { connection, concurrency: 1 },
    );

    const remindersWorker = new Worker<ReminderJobData>(
      'reminders',
      async (job) => {
        await processReminderJob(pool, redis, mailer, env, job.data, { logger });
      },
      { connection, concurrency: 5 },
    );

    const notificationsWorker = new Worker<NotificationJobData>(
      'notifications',
      async (job) => {
        await processNotificationJob(pool, mailer, env, job.data, { logger });
      },
      { connection, concurrency: 5 },
    );

    const expiryWorker = new Worker(
      'expiry',
      async () => {
        await processExpiryJob(pool, { logger });
      },
      { connection, concurrency: 1 },
    );

    const analyticsWorker = new Worker<AnalyticsJobData>(
      'analytics',
      async (job) => {
        await processAnalyticsJob(pool, redis, job.data ?? {}, { logger });
      },
      { connection, concurrency: 2 },
    );

    const cleanupWorker = new Worker(
      'cleanup',
      async () => {
        await processCleanupJob(pool, {
          sseRetentionHours: env.SSE_EVENT_RETENTION_HOURS,
          logger,
        });
      },
      { connection, concurrency: 1 },
    );

    const pairs: Array<[WorkerQueueName, Worker]> = [
      ['outbox-relay', outboxWorker],
      ['reminders', remindersWorker],
      ['notifications', notificationsWorker],
      ['expiry', expiryWorker],
      ['analytics', analyticsWorker],
      ['cleanup', cleanupWorker],
    ];

    for (const [name, worker] of pairs) {
      attachDlqFailureHandler(worker, name, { redis, logger });
      workers.push(worker);
    }

    await Promise.all([
      queues['outbox-relay'].upsertJobScheduler(
        'outbox-relay-poll',
        { every: options.outboxPollIntervalMs ?? WORKER_SCHEDULES.outboxRelayEveryMs },
        { name: 'poll-outbox', data: {} },
      ),
      queues.expiry.upsertJobScheduler(
        'expiry-sweep',
        { every: WORKER_SCHEDULES.expiryEveryMs },
        { name: 'sweep-expiry-and-noshow', data: {} },
      ),
      queues.analytics.upsertJobScheduler(
        'analytics-rollup',
        { every: WORKER_SCHEDULES.analyticsEveryMs },
        { name: 'rollup-branch-analytics', data: {} },
      ),
      queues.cleanup.upsertJobScheduler(
        'cleanup-sweep',
        { every: WORKER_SCHEDULES.cleanupEveryMs },
        { name: 'sweep-retention', data: {} },
      ),
    ]);
  };

  const close = async (): Promise<void> => {
    const errors: Error[] = [];
    const recordFailure = (label: string, err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      logger.error({ step: label, err: error }, 'Error during worker runtime shutdown');
      errors.push(error);
    };

    const workerResults = await Promise.allSettled(workers.map((w) => w.close()));
    for (const res of workerResults) {
      if (res.status === 'rejected') {
        recordFailure('worker.close', res.reason);
      }
    }

    const queueResults = await Promise.allSettled(Object.values(queues).map((q) => q.close()));
    for (const res of queueResults) {
      if (res.status === 'rejected') {
        recordFailure('queue.close', res.reason);
      }
    }

    if (typeof mailer.close === 'function') {
      try {
        mailer.close();
      } catch (err) {
        recordFailure('mailer.close', err);
      }
    }

    try {
      await pool.end();
    } catch (err) {
      recordFailure('pool.end', err);
    }

    try {
      if (redis.status !== 'end') {
        await redis.quit();
      }
    } catch (err) {
      if (typeof redis.disconnect === 'function') {
        redis.disconnect();
      }
      recordFailure('redis.quit', err);
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, `Worker shutdown failed with ${errors.length} error(s)`);
    }
  };

  return {
    env,
    logger,
    pool,
    redis,
    mailer,
    queues,
    workers,
    start,
    close,
  };
}

/**
 * Builds an idempotent SIGINT/SIGTERM handler that exits non-zero when cleanup fails.
 */
export function createShutdownHandler(
  runtime: Pick<WorkerRuntime, 'logger' | 'close'>,
  exitFn: (code: number) => void = (code) => process.exit(code),
): (signal: string) => Promise<void> {
  let shuttingDown = false;

  return async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    runtime.logger.info({ signal }, 'Shutting down QueueOS worker');
    try {
      await runtime.close();
      exitFn(0);
    } catch (err) {
      runtime.logger.error({ signal, err }, 'QueueOS worker shutdown encountered errors');
      exitFn(1);
    }
  };
}

async function main(): Promise<void> {
  const runtime = createWorkerRuntime();
  const shutdown = createShutdownHandler(runtime);

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await runtime.start();
  runtime.logger.info({ queues: WORKER_QUEUES }, 'QueueOS worker runtime ready');
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error('Worker startup failed:', err);
    process.exit(1);
  });
}
