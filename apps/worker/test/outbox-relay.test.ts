import { describe, expect, it, vi } from 'vitest';
import type { PgPoolLike, PoolClientLike, QueryResult, QueryResultRow } from '../src/db.js';
import { DLQ_REDIS_HASH_KEY, DLQ_REDIS_LIST_KEY } from '../src/dlq.js';
import {
  computeOutboxBackoffMs,
  processOutboxRelayBatch,
  routeOutboxEvent,
  type OutboxEventRow,
  type OutboxTargetQueues,
  type RedisOutboxClient,
} from '../src/handlers/outbox-relay.js';

function makeQueryResult<R extends QueryResultRow>(rows: R[], rowCount = rows.length): QueryResult<R> {
  return {
    rows,
    command: 'SELECT',
    rowCount,
    oid: 0,
    fields: [],
  };
}

function createMockRedis(): RedisOutboxClient {
  return {
    publish: vi.fn().mockResolvedValue(1),
    hset: vi.fn().mockResolvedValue(1),
    lpush: vi.fn().mockResolvedValue(1),
    ltrim: vi.fn().mockResolvedValue('OK'),
  };
}

function createMockQueues(): OutboxTargetQueues {
  return {
    notifications: { add: vi.fn().mockResolvedValue({ id: 'n-1' }) },
    reminders: { add: vi.fn().mockResolvedValue({ id: 'r-1' }) },
    analytics: { add: vi.fn().mockResolvedValue({ id: 'a-1' }) },
  };
}

describe('computeOutboxBackoffMs', () => {
  it('follows exponential backoff 1s -> 2s -> 4s -> 8s -> 16s', () => {
    expect(computeOutboxBackoffMs(1)).toBe(1000);
    expect(computeOutboxBackoffMs(2)).toBe(2000);
    expect(computeOutboxBackoffMs(3)).toBe(4000);
    expect(computeOutboxBackoffMs(4)).toBe(8000);
    expect(computeOutboxBackoffMs(5)).toBe(16000);
  });
});

describe('routeOutboxEvent', () => {
  it('routes SSE frame, notification job, and delayed appointment reminder', () => {
    const now = new Date('2026-06-01T08:00:00.000Z');
    const event: OutboxEventRow = {
      id: 'outbox-1',
      organisation_id: 'org-1',
      event_type: 'appointment.booked',
      aggregate_type: 'appointment',
      aggregate_id: 'appt-1',
      attempts: 0,
      payload_json: {
        branchId: 'branch-1',
        queueSessionId: 'session-1',
        customerId: 'cust-1',
        slotStartUtc: '2026-06-01T10:30:00.000Z',
        ssePayload: { eventType: 'queue.queue_reordered', sequence: 3 },
      },
    };

    const plan = routeOutboxEvent(event, { now, reminderLeadMinutes: 60 });
    expect(plan.sse).toEqual({
      channel: 'queueos:sse:session-1',
      message: JSON.stringify({
        id: 'session-1:3',
        eventType: 'queue.queue_reordered',
        payload: { eventType: 'queue.queue_reordered', sequence: 3 },
      }),
    });
    expect(plan.notification?.jobId).toBe('outbox-1');
    expect(plan.notification?.data.customerId).toBe('cust-1');
    expect(plan.reminders).toHaveLength(1);
    expect(plan.reminders[0]).toMatchObject({
      jobId: 'reminder_outbox-1',
      delayMs: 90 * 60_000, // 09:30 - 08:00 = 90m
      data: {
        kind: 'appointment_reminder',
        appointmentId: 'appt-1',
        organisationId: 'org-1',
      },
    });
  });

  it('routes membership.invited with email-only payload to notification job', () => {
    const event: OutboxEventRow = {
      id: 'outbox-inv-1',
      organisation_id: 'org-1',
      event_type: 'membership.invited',
      aggregate_type: 'invitation',
      aggregate_id: 'inv-1',
      attempts: 0,
      payload_json: {
        email: 'new.staff@example.test',
        role: 'receptionist',
        organisationName: 'Sunrise Demo Clinic',
        acceptUrl: 'http://localhost:5173/invitations/accept?token=tok123',
        publishSse: false,
      },
    };

    const plan = routeOutboxEvent(event);
    expect(plan.sse).toBeUndefined();
    expect(plan.notification?.jobId).toBe('outbox-inv-1');
    expect(plan.notification?.data.eventType).toBe('membership.invited');
  });

  it('skips SSE when publishSse is false and routes upcoming turn reminders', () => {
    const event: OutboxEventRow = {
      id: 'outbox-2',
      organisation_id: 'org-1',
      event_type: 'token.called',
      aggregate_type: 'token',
      aggregate_id: 'tok-1',
      attempts: 0,
      payload_json: {
        branchId: 'branch-1',
        queueSessionId: 'session-1',
        customerId: 'cust-1',
        upcomingTurnTokenId: 'tok-next',
        publishSse: false,
        ssePayload: { eventType: 'queue.token_called', sequence: 5 },
      },
    };

    const plan = routeOutboxEvent(event);
    expect(plan.sse).toBeUndefined();
    expect(plan.notification?.jobId).toBe('outbox-2');
    expect(plan.reminders).toHaveLength(1);
    expect(plan.reminders[0]?.jobId).toBe('turn-reminder_outbox-2');
    expect(plan.reminders[0]?.data.tokenId).toBe('tok-next');
  });
});

describe('processOutboxRelayBatch', () => {
  it('returns zero counts when no outbox events are claimable', async () => {
    const client: PoolClientLike = {
      query: vi.fn().mockResolvedValue(makeQueryResult([])),
      release: vi.fn(),
    };
    const pool: PgPoolLike = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn().mockResolvedValue(makeQueryResult([])),
      end: vi.fn().mockResolvedValue(undefined),
    };

    const result = await processOutboxRelayBatch({
      pool,
      redis: createMockRedis(),
      queues: createMockQueues(),
    });

    expect(result).toEqual({ claimed: 0, published: 0, retried: 0, deadLettered: 0 });
  });

  it('claims pending events, publishes SSE + BullMQ jobs, and marks rows published', async () => {
    const event: OutboxEventRow = {
      id: 'outbox-uuid-1',
      organisation_id: 'org-1',
      event_type: 'token.called',
      aggregate_type: 'token',
      aggregate_id: 'tok-1',
      attempts: 0,
      payload_json: {
        branchId: 'branch-1',
        queueSessionId: 'sess-1',
        customerId: 'cust-1',
        displayCode: 'A-001',
        ssePayload: { eventType: 'queue.token_called', sequence: 4 },
      },
    };

    const clientQueries: string[] = [];
    const client: PoolClientLike = {
      query: vi.fn(async (sql: string) => {
        clientQueries.push(sql);
        if (sql.includes('SELECT')) {
          return makeQueryResult([event]);
        }
        return makeQueryResult([]);
      }),
      release: vi.fn(),
    };
    const poolQueries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool: PgPoolLike = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        poolQueries.push({ sql, values });
        return makeQueryResult([], 1);
      }),
      end: vi.fn().mockResolvedValue(undefined),
    };

    const redis = createMockRedis();
    const queues = createMockQueues();
    const now = new Date('2026-06-01T12:00:00.000Z');

    const result = await processOutboxRelayBatch({ pool, redis, queues }, { now });

    expect(result).toEqual({ claimed: 1, published: 1, retried: 0, deadLettered: 0 });
    expect(clientQueries.some((q) => q.includes('FOR UPDATE SKIP LOCKED'))).toBe(true);
    expect(redis.publish).toHaveBeenCalledWith(
      'queueos:sse:sess-1',
      JSON.stringify({
        id: 'sess-1:4',
        eventType: 'queue.token_called',
        payload: { eventType: 'queue.token_called', sequence: 4 },
      }),
    );
    expect(queues.notifications.add).toHaveBeenCalledWith(
      'token.called',
      expect.objectContaining({ outboxEventId: 'outbox-uuid-1', customerId: 'cust-1' }),
      { jobId: 'outbox-uuid-1' },
    );
    expect(poolQueries[0]?.sql).toContain("status = 'published'");
  });

  it('schedules exponential backoff retry on transient failure and redacts error', async () => {
    const event: OutboxEventRow = {
      id: 'outbox-retry-1',
      organisation_id: 'org-1',
      event_type: 'token.created',
      aggregate_type: 'token',
      aggregate_id: 'tok-2',
      attempts: 1,
      payload_json: {
        customerId: 'cust-1',
      },
    };

    const client: PoolClientLike = {
      query: vi.fn(async (sql: string) =>
        sql.includes('SELECT') ? makeQueryResult([event]) : makeQueryResult([]),
      ),
      release: vi.fn(),
    };
    const poolQueries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool: PgPoolLike = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        poolQueries.push({ sql, values });
        return makeQueryResult([], 1);
      }),
      end: vi.fn().mockResolvedValue(undefined),
    };

    const redis = createMockRedis();
    const queues = createMockQueues();
    vi.mocked(queues.notifications.add).mockRejectedValueOnce(
      new Error('Redis error redis://:secretPass@127.0.0.1:6379'),
    );
    const now = new Date('2026-06-01T12:00:00.000Z');

    const result = await processOutboxRelayBatch({ pool, redis, queues }, { now });

    expect(result).toEqual({ claimed: 1, published: 0, retried: 1, deadLettered: 0 });
    expect(poolQueries[0]?.sql).toContain("status = 'failed'");
    expect(poolQueries[0]?.values?.[1]).toBe(2);
    expect(poolQueries[0]?.values?.[2]).toBe('Redis error redis://[REDACTED]@127.0.0.1:6379');
    // Attempt 2 backoff = 2000ms
    expect((poolQueries[0]?.values?.[3] as Date).toISOString()).toBe('2026-06-01T12:00:02.000Z');
    expect(redis.lpush).not.toHaveBeenCalled();
  });

  it('moves event to Redis DLQ when maxAttempts is exhausted', async () => {
    const event: OutboxEventRow = {
      id: 'outbox-dlq-1',
      organisation_id: 'org-1',
      event_type: 'appointment.booked',
      aggregate_type: 'appointment',
      aggregate_id: 'appt-9',
      attempts: 4,
      payload_json: {
        customerId: 'cust-9',
        publicToken: 'secret-tok',
      },
    };

    const client: PoolClientLike = {
      query: vi.fn(async (sql: string) =>
        sql.includes('SELECT') ? makeQueryResult([event]) : makeQueryResult([]),
      ),
      release: vi.fn(),
    };
    const pool: PgPoolLike = {
      connect: vi.fn().mockResolvedValue(client),
      query: vi.fn().mockResolvedValue(makeQueryResult([], 1)),
      end: vi.fn().mockResolvedValue(undefined),
    };

    const redis = createMockRedis();
    const queues = createMockQueues();
    vi.mocked(queues.notifications.add).mockRejectedValueOnce(new Error('BullMQ down'));

    const result = await processOutboxRelayBatch(
      { pool, redis, queues },
      { now: new Date('2026-06-01T12:00:00.000Z'), maxAttempts: 5 },
    );

    expect(result).toEqual({ claimed: 1, published: 0, retried: 0, deadLettered: 1 });
    expect(redis.hset).toHaveBeenCalledWith(DLQ_REDIS_HASH_KEY, expect.any(String), expect.any(String));
    const dlqJson = vi.mocked(redis.lpush).mock.calls[0]?.[1];
    expect(vi.mocked(redis.lpush).mock.calls[0]?.[0]).toBe(DLQ_REDIS_LIST_KEY);
    expect(dlqJson).toContain('"source":"outbox-relay"');
    expect(dlqJson).not.toContain('secret-tok');
  });
});
