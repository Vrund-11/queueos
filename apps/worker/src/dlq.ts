import { randomUUID } from 'node:crypto';
import {
  redactErrorMessage,
  redactSecrets,
  redactUrlCredentials,
  sanitizeStringValue,
} from '@queueos/config';

export { redactErrorMessage, redactSecrets, redactUrlCredentials, sanitizeStringValue };

export const DLQ_REDIS_LIST_KEY = 'queueos:dlq:items';
export const DLQ_REDIS_HASH_KEY = 'queueos:dlq:by_id';
export const DLQ_MAX_ENTRIES = 5000;

export interface DlqEntryInput {
  id?: string;
  source: 'outbox-relay' | 'bullmq';
  queue: string;
  jobId: string;
  eventType?: string;
  organisationId?: string;
  attempts: number;
  error: unknown;
  payload: unknown;
  failedAt?: Date;
}

export interface DlqRecord {
  id: string;
  source: 'outbox-relay' | 'bullmq';
  queue: string;
  jobId: string;
  eventType?: string;
  organisationId?: string;
  attempts: number;
  error: string;
  payload: unknown;
  failedAt: string;
}

export interface RedisDlqClient {
  hset(key: string, field: string, value: string): Promise<number>;
  lpush(key: string, ...values: string[]): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<'OK' | string>;
}

/**
 * Persists a recursively redacted dead-letter entry to Redis (bounded at 5,000 entries).
 */
export async function persistToDlq(
  redis: RedisDlqClient,
  input: DlqEntryInput,
): Promise<DlqRecord> {
  const record: DlqRecord = {
    id: input.id ?? randomUUID(),
    source: input.source,
    queue: input.queue,
    jobId: input.jobId,
    ...(input.eventType ? { eventType: input.eventType } : {}),
    ...(input.organisationId ? { organisationId: input.organisationId } : {}),
    attempts: input.attempts,
    error: redactErrorMessage(input.error),
    payload: redactSecrets(input.payload),
    failedAt: (input.failedAt ?? new Date()).toISOString(),
  };

  const serialized = JSON.stringify(record);
  await redis.hset(DLQ_REDIS_HASH_KEY, record.id, serialized);
  await redis.lpush(DLQ_REDIS_LIST_KEY, serialized);
  await redis.ltrim(DLQ_REDIS_LIST_KEY, 0, DLQ_MAX_ENTRIES - 1);
  return record;
}
