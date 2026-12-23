import { EventEmitter } from 'node:events';
import type { Job, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import nodemailer from 'nodemailer';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { PgPoolLike } from '../src/db.js';
import {
  attachDlqFailureHandler,
  createShutdownHandler,
  createWorkerRuntime,
  DEFAULT_JOB_OPTIONS,
  WORKER_QUEUES,
} from '../src/index.js';

const VALID_TEST_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  APP_ORIGIN: 'http://localhost:5173',
  WEB_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgres://queueos:queueos_dev@127.0.0.1:5432/queueos',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'dev-only-change-me-32-chars-minimum',
  PUBLIC_TOKEN_HMAC_SECRET: 'dev-only-pepper-change-me-32-chars',
  COOKIE_SECURE: 'false',
  SEED_DEMO_PASSWORD: 'QueueDev123!',
  LOG_LEVEL: 'silent',
  SSE_EVENT_RETENTION_HOURS: '24',
};

describe('worker runtime configuration', () => {
  it('configures all six BullMQ queues with 5-attempt exponential backoff and 5000 DLQ retention', async () => {
    const mockPool: PgPoolLike = {
      connect: vi.fn(),
      query: vi.fn(),
      end: vi.fn().mockResolvedValue(undefined),
    };
    const mockRedis = {
      status: 'wait',
      quit: vi.fn().mockResolvedValue('OK'),
      disconnect: vi.fn(),
    } as unknown as Redis;
    const mockMailer = {
      sendMail: vi.fn(),
      close: vi.fn(),
    } as unknown as ReturnType<typeof nodemailer.createTransport>;

    const runtime = createWorkerRuntime({
      envOverrides: VALID_TEST_ENV,
      pool: mockPool,
      redis: mockRedis,
      mailer: mockMailer,
    });

    expect(Object.keys(runtime.queues)).toEqual([...WORKER_QUEUES]);
    expect(DEFAULT_JOB_OPTIONS.attempts).toBe(5);
    expect(DEFAULT_JOB_OPTIONS.backoff).toEqual({ type: 'exponential', delay: 1000 });
    expect(DEFAULT_JOB_OPTIONS.removeOnFail).toEqual({ count: 5000 });
    expect(runtime.env.SSE_EVENT_RETENTION_HOURS).toBe(24);

    await runtime.close();
    expect(mockPool.end).toHaveBeenCalledTimes(1);
    expect(mockMailer.close).toHaveBeenCalledTimes(1);
  });

  it('throws on invalid production environment configuration', () => {
    expect(() =>
      createWorkerRuntime({
        ...VALID_TEST_ENV,
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'dev-only-change-me-32-chars-minimum',
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);
  });
});

describe('attachDlqFailureHandler', () => {
  it('captures only exhausted BullMQ jobs into Redis DLQ with redacted payload', async () => {
    const emitter = new EventEmitter() as unknown as Worker;
    const hset = vi.fn().mockResolvedValue(1);
    const lpush = vi.fn().mockResolvedValue(1);
    const ltrim = vi.fn().mockResolvedValue('OK');
    const mockRedis = { hset, lpush, ltrim } as unknown as Redis;
    const logger = pino({ level: 'silent' });

    attachDlqFailureHandler(emitter, 'notifications', { redis: mockRedis, logger });

    // Attempt 2 of 5 -> not exhausted yet
    emitter.emit(
      'failed',
      {
        id: 'job-1',
        name: 'appointment.reminder',
        attemptsMade: 2,
        opts: { attempts: 5 },
        data: { eventType: 'appointment.reminder', organisationId: 'org-1', email: 'a@b.com' },
      } as unknown as Job,
      new Error('Temporary SMTP timeout'),
      'active',
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lpush).not.toHaveBeenCalled();

    // Attempt 5 of 5 -> exhausted -> persisted to DLQ
    emitter.emit(
      'failed',
      {
        id: 'job-1',
        name: 'appointment.reminder',
        attemptsMade: 5,
        opts: { attempts: 5 },
        data: { eventType: 'appointment.reminder', organisationId: 'org-1', email: 'a@b.com' },
      } as unknown as Job,
      new Error('Auth failed smtp://u:secret@mailpit:1025'),
      'active',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hset).toHaveBeenCalledTimes(1);
    expect(lpush).toHaveBeenCalledTimes(1);
    const serialized = lpush.mock.calls[0]?.[1] as string;
    expect(serialized).not.toContain('secret');
    expect(serialized).not.toContain('a@b.com');
  });
});

describe('graceful shutdown & non-zero exit on cleanup failure', () => {
  it('exits 0 on clean shutdown and deduplicates repeated signals', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const exit = vi.fn();
    const handler = createShutdownHandler(
      { logger: pino({ level: 'silent' }), close },
      exit,
    );

    await Promise.all([handler('SIGINT'), handler('SIGTERM')]);

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when runtime.close() fails during shutdown', async () => {
    const close = vi.fn().mockRejectedValue(new Error('PG pool close timeout'));
    const exit = vi.fn();
    const handler = createShutdownHandler(
      { logger: pino({ level: 'silent' }), close },
      exit,
    );

    await handler('SIGTERM');

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('aggregates cleanup failures inside runtime.close()', async () => {
    const mockPool: PgPoolLike = {
      connect: vi.fn(),
      query: vi.fn(),
      end: vi.fn().mockRejectedValue(new Error('pool end failed')),
    };
    const mockRedis = {
      status: 'ready',
      quit: vi.fn().mockRejectedValue(new Error('redis quit failed')),
      disconnect: vi.fn(),
    } as unknown as Redis;
    const mockMailer = {
      sendMail: vi.fn(),
      close: vi.fn(),
    } as unknown as ReturnType<typeof nodemailer.createTransport>;

    const runtime = createWorkerRuntime({
      envOverrides: VALID_TEST_ENV,
      pool: mockPool,
      redis: mockRedis,
      mailer: mockMailer,
    });

    await expect(runtime.close()).rejects.toThrow(/Worker shutdown failed with 2 error/);
    expect(mockRedis.disconnect).toHaveBeenCalledTimes(1);
  });
});
