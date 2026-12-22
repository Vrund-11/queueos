import { pathToFileURL } from 'node:url';
import { createLoggerOptions, loadDotEnvFile, loadEnv, type AppEnv } from '@queueos/config';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import nodemailer from 'nodemailer';
import pino from 'pino';

export const WORKER_QUEUES = [
  'outbox-relay',
  'reminders',
  'expiry',
  'analytics',
  'notifications',
  'cleanup',
] as const;

export interface WorkerRuntime {
  env: AppEnv;
  logger: pino.Logger;
  redis: Redis;
  mailer: ReturnType<typeof nodemailer.createTransport>;
  close: () => Promise<void>;
}

/**
 * Initializes QueueOS background worker dependencies (M5 will attach BullMQ processors).
 */
export function createWorkerRuntime(overrides?: Record<string, string | undefined>): WorkerRuntime {
  loadDotEnvFile();
  const env = loadEnv(overrides);
  const logger = pino(createLoggerOptions(env));
  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });
  const mailer = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: false,
  });

  const queues = WORKER_QUEUES.map(
    (name) =>
      new Queue(name, {
        connection: { url: env.REDIS_URL, maxRetriesPerRequest: null },
      }),
  );

  return {
    env,
    logger,
    redis,
    mailer,
    async close() {
      await Promise.allSettled(queues.map((q) => q.close()));
      await redis.quit().catch(() => redis.disconnect());
    },
  };
}

async function main(): Promise<void> {
  const runtime = createWorkerRuntime();
  await runtime.redis.connect();
  runtime.logger.info({ queues: WORKER_QUEUES }, 'QueueOS worker runtime ready (M1 stub)');

  const shutdown = async () => {
    runtime.logger.info('Shutting down QueueOS worker');
    await runtime.close();
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error('Worker startup failed:', err);
    process.exit(1);
  });
}
