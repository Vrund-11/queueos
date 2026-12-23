import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  DLQ_MAX_ENTRIES,
  DLQ_REDIS_HASH_KEY,
  DLQ_REDIS_LIST_KEY,
  persistToDlq,
  redactErrorMessage,
  redactSecrets,
  redactUrlCredentials,
  sanitizeStringValue,
  type RedisDlqClient,
} from '../src/dlq.js';
import { createWorkerLogger } from '../src/logger.js';

describe('URL credential & secret redaction', () => {
  it('redacts embedded credentials in postgres, redis, and https URLs', () => {
    expect(redactUrlCredentials('postgres://queueos:s3cr3tPass@db.internal:5432/queueos')).toBe(
      'postgres://[REDACTED]@db.internal:5432/queueos',
    );
    expect(redactUrlCredentials('redis://:redisAuth@127.0.0.1:6379/0')).toBe(
      'redis://[REDACTED]@127.0.0.1:6379/0',
    );
    expect(redactUrlCredentials('https://service-acct:tok_abc@hooks.example.com/notify')).toBe(
      'https://[REDACTED]@hooks.example.com/notify',
    );
  });

  it('sanitizes Bearer tokens, tracking paths, and token query params', () => {
    const raw =
      'Failed GET https://user:pw@api.local/public/tokens/tok_secret_123/status?publicToken=abc123 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig';
    const sanitized = sanitizeStringValue(raw);

    expect(sanitized).not.toContain('pw');
    expect(sanitized).not.toContain('tok_secret_123');
    expect(sanitized).not.toContain('abc123');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitized).toContain('https://[REDACTED]@api.local/public/tokens/[REDACTED]/status');
    expect(sanitized).toContain('publicToken=[REDACTED]');
    expect(sanitized).toContain('Bearer [REDACTED]');
  });

  it('recursively redacts PII, tokens, Errors, and circular references while keeping safe fields', () => {
    const cyclic: Record<string, unknown> = {
      tokenId: 'tok-uuid-1',
      tokenNumber: 14,
      tokenPrefix: 'A',
      publicToken: 'raw-secret-token',
      customer: {
        name: 'Jane Doe',
        phoneOrEmail: 'jane@example.com',
      },
      err: new Error('connect ECONNREFUSED postgres://admin:superpass@db:5432/app'),
    };
    cyclic.self = cyclic;

    const result = redactSecrets(cyclic) as Record<string, unknown>;
    expect(result.tokenId).toBe('tok-uuid-1');
    expect(result.tokenNumber).toBe(14);
    expect(result.tokenPrefix).toBe('A');
    expect(result.publicToken).toBe('[REDACTED]');
    expect(result.customer).toEqual({
      name: '[REDACTED]',
      phoneOrEmail: '[REDACTED]',
    });
    expect((result.err as { message: string }).message).toBe(
      'connect ECONNREFUSED postgres://[REDACTED]@db:5432/app',
    );
    expect(result.self).toBe('[Circular]');
  });

  it('bounds and redacts error messages for outbox_events.last_error', () => {
    const longMsg = `postgres://user:pass123@host:5432/db ${'x'.repeat(600)}`;
    const redacted = redactErrorMessage(new Error(longMsg), 100);
    expect(redacted.length).toBe(100);
    expect(redacted.endsWith('...')).toBe(true);
    expect(redacted).not.toContain('pass123');
    expect(redacted).toContain('postgres://[REDACTED]@host:5432/db');
  });
});

describe('persistToDlq', () => {
  it('stores redacted DLQ entries in Redis hash and bounded list', async () => {
    const redis: RedisDlqClient = {
      hset: vi.fn().mockResolvedValue(1),
      lpush: vi.fn().mockResolvedValue(1),
      ltrim: vi.fn().mockResolvedValue('OK'),
    };

    const record = await persistToDlq(redis, {
      id: 'dlq-1',
      source: 'bullmq',
      queue: 'notifications',
      jobId: 'job-42',
      eventType: 'appointment.reminder',
      organisationId: 'org-1',
      attempts: 5,
      error: new Error('SMTP auth failed smtp://mailer:secret@mailpit:1025'),
      payload: {
        email: 'patient@example.com',
        publicToken: 'secret-token',
        branchId: 'branch-1',
      },
      failedAt: new Date('2026-06-01T10:00:00.000Z'),
    });

    expect(record.error).toBe('SMTP auth failed smtp://[REDACTED]@mailpit:1025');
    expect(record.payload).toEqual({
      email: '[REDACTED]',
      publicToken: '[REDACTED]',
      branchId: 'branch-1',
    });
    expect(redis.hset).toHaveBeenCalledWith(DLQ_REDIS_HASH_KEY, 'dlq-1', expect.any(String));
    expect(redis.lpush).toHaveBeenCalledWith(DLQ_REDIS_LIST_KEY, expect.any(String));
    expect(redis.ltrim).toHaveBeenCalledWith(DLQ_REDIS_LIST_KEY, 0, DLQ_MAX_ENTRIES - 1);
  });
});

describe('createWorkerLogger', () => {
  it('redacts URL credentials, PII, and error messages in Pino JSON logs', async () => {
    const stream = new PassThrough();
    const chunks: string[] = [];
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk.toString('utf8'));
    });

    const logger = createWorkerLogger({ LOG_LEVEL: 'info' }, stream);
    logger.error(
      {
        databaseUrl: 'postgres://queueos:my_secret_pw@localhost:5432/queueos',
        connectionInfo: { url: 'redis://:redis_pw@127.0.0.1:6379' },
        customer: { name: 'Alice Smith', email: 'alice@example.com' },
        err: new Error('Failure talking to postgres://u:p@db:5432/q'),
      },
      'Worker failed connecting to redis://:msg_pw@127.0.0.1:6379',
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    const output = chunks.join('');
    const parsed = JSON.parse(output.trim()) as Record<string, unknown>;

    expect(output).not.toContain('my_secret_pw');
    expect(output).not.toContain('redis_pw');
    expect(output).not.toContain('msg_pw');
    expect(output).not.toContain('alice@example.com');
    expect(output).not.toContain('Alice Smith');
    expect(output).not.toContain('u:p@');
    expect(parsed.msg).toBe('Worker failed connecting to redis://[REDACTED]@127.0.0.1:6379');
  });
});
