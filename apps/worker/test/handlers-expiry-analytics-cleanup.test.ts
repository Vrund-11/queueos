import { describe, expect, it, vi } from 'vitest';
import type { PgPoolLike, PoolClientLike, QueryResult, QueryResultRow } from '../src/db.js';
import {
  aggregateNoShowMetrics,
  aggregateWaitTimeMetrics,
  ANALYTICS_CACHE_TTL_SECONDS,
  processAnalyticsJob,
  type RedisCacheClient,
} from '../src/handlers/analytics.js';
import { computeCleanupCutoffs, processCleanupJob } from '../src/handlers/cleanup.js';
import {
  getLocalDateInTimezone,
  isAppointmentPastGraceWindow,
  isCalledTokenPastGraceWindow,
  isTokenStaleEndOfDay,
  processExpiryJob,
  tokenTerminalStatusForExpiry,
} from '../src/handlers/expiry.js';

function makeQueryResult<R extends QueryResultRow>(rows: R[], rowCount = rows.length): QueryResult<R> {
  return {
    rows,
    command: 'SELECT',
    rowCount,
    oid: 0,
    fields: [],
  };
}

describe('expiry & no-show sweep helpers', () => {
  it('enforces exact appointment and called-token grace boundaries', () => {
    const slotEnd = new Date('2026-06-01T10:00:00.000Z');
    // Appointment grace: strictly > slotEnd + graceMinutes
    expect(isAppointmentPastGraceWindow(slotEnd, 15, new Date('2026-06-01T10:15:00.000Z'))).toBe(false);
    expect(isAppointmentPastGraceWindow(slotEnd, 15, new Date('2026-06-01T10:15:00.001Z'))).toBe(true);
    expect(isAppointmentPastGraceWindow(slotEnd, -5, new Date('2026-06-01T10:00:00.001Z'))).toBe(true);

    // Called token no-show grace: >= calledAt + graceSeconds
    const calledAt = new Date('2026-06-01T10:00:00.000Z');
    expect(isCalledTokenPastGraceWindow(calledAt, 180, new Date('2026-06-01T10:02:59.999Z'))).toBe(false);
    expect(isCalledTokenPastGraceWindow(calledAt, 180, new Date('2026-06-01T10:03:00.000Z'))).toBe(true);
  });

  it('handles DST spring-forward local date boundaries for end-of-day staleness', () => {
    // 2026-03-08 04:30 UTC is still 2026-03-07 23:30 EST (-05:00) in New York
    const beforeNyMidnight = new Date('2026-03-08T04:30:00.000Z');
    expect(getLocalDateInTimezone(beforeNyMidnight, 'America/New_York')).toBe('2026-03-07');
    expect(
      isTokenStaleEndOfDay({
        businessDate: '2026-03-07',
        branchTimezone: 'America/New_York',
        now: beforeNyMidnight,
      }),
    ).toBe(false);

    // 2026-03-08 05:30 UTC is 2026-03-08 00:30 EST (-05:00) -> past 2026-03-07
    const afterNyMidnight = new Date('2026-03-08T05:30:00.000Z');
    expect(getLocalDateInTimezone(afterNyMidnight, 'America/New_York')).toBe('2026-03-08');
    expect(
      isTokenStaleEndOfDay({
        businessDate: '2026-03-07',
        branchTimezone: 'America/New_York',
        now: afterNyMidnight,
      }),
    ).toBe(true);
  });

  it('maps unserved token statuses to valid terminal statuses', () => {
    expect(tokenTerminalStatusForExpiry('waiting')?.toStatus).toBe('cancelled');
    expect(tokenTerminalStatusForExpiry('called')?.toStatus).toBe('no_show');
    expect(tokenTerminalStatusForExpiry('serving')?.toStatus).toBe('abandoned');
    expect(tokenTerminalStatusForExpiry('completed')).toBeNull();
  });

  it('runs appointment expiry, called no-show sweep, and end-of-day token expiry', async () => {
    const executedSql: string[] = [];
    const client: PoolClientLike = {
      query: vi.fn(async (sql: string) => {
        executedSql.push(sql);
        if (sql.includes('FROM appointments') && sql.includes('FOR UPDATE SKIP LOCKED') && !sql.includes('appointments a')) {
          return makeQueryResult([{ id: 'appt-checked-1' }]);
        }
        if (sql.includes('FROM counters') && sql.includes('FOR UPDATE SKIP LOCKED')) {
          return makeQueryResult([{ id: 'ctr-1' }]);
        }
        if (sql.includes('FROM slot_buckets')) {
          return makeQueryResult([{ id: 'bucket-1' }]);
        }
        if (sql.includes('FROM appointments a')) {
          return makeQueryResult([
            {
              id: 'appt-1',
              organisation_id: 'org-1',
              branch_id: 'br-1',
              service_id: 'svc-1',
              customer_id: 'cust-1',
              slot_bucket_id: 'bucket-1',
              confirmation_code: 'C-1',
            },
          ]);
        }
        if (sql.includes('FROM queue_sessions') && sql.includes('FOR UPDATE SKIP LOCKED')) {
          return makeQueryResult([{ id: 'sess-1' }]);
        }
        if (sql.includes('FROM tokens t') && sql.includes("t.status = 'called'")) {
          return makeQueryResult([
            {
              id: 'tok-called-1',
              organisation_id: 'org-1',
              branch_id: 'br-1',
              service_id: 'svc-1',
              queue_session_id: 'sess-1',
              appointment_id: 'appt-checked-1',
              customer_id: 'cust-2',
              counter_id: 'ctr-1',
              display_code: 'A-010',
              status: 'called',
            },
          ]);
        }
        if (sql.includes('FROM tokens t') && sql.includes('close_session')) {
          return makeQueryResult([
            {
              id: 'tok-eod-1',
              organisation_id: 'org-1',
              branch_id: 'br-1',
              service_id: 'svc-1',
              queue_session_id: 'sess-1',
              appointment_id: null,
              customer_id: null,
              counter_id: null,
              display_code: 'A-011',
              status: 'waiting',
              close_session: true,
            },
          ]);
        }
        if (sql.includes('UPDATE tokens') && sql.includes("SET status = 'cancelled'")) {
          return makeQueryResult([]);
        }
        if (sql.includes('RETURNING id')) {
          return makeQueryResult([{ id: 'updated-id' }]);
        }
        if (sql.includes('RETURNING last_event_sequence')) {
          return makeQueryResult([{ last_event_sequence: 12 }]);
        }
        return makeQueryResult([], 1);
      }),
      release: vi.fn(),
    };

    const pool: PgPoolLike = {
      connect: vi.fn().mockResolvedValue(client),
      end: vi.fn().mockResolvedValue(undefined),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM appointments a')) {
          return makeQueryResult([{ id: 'appt-1', slot_bucket_id: 'bucket-1' }]);
        }
        if (sql.includes("t.status = 'called'")) {
          return makeQueryResult([
            {
              id: 'tok-called-1',
              queue_session_id: 'sess-1',
              counter_id: 'ctr-1',
              appointment_id: 'appt-checked-1',
            },
          ]);
        }
        if (sql.includes("t.status IN ('booked'")) {
          return makeQueryResult([
            { id: 'tok-eod-1', queue_session_id: 'sess-1', counter_id: null },
          ]);
        }
        return makeQueryResult([]);
      }),
    };

    const result = await processExpiryJob(pool, { now: new Date('2026-06-01T12:00:00.000Z') });
    expect(result).toEqual({
      expiredAppointments: 1,
      noShowTokens: 1,
      expiredTokens: 1,
    });
    expect(executedSql.some((s) => s.includes('SET active_token_id = NULL'))).toBe(true);
    expect(executedSql.some((s) => s.includes("SET status = 'no_show'"))).toBe(true);
    expect(executedSql.some((s) => s.includes("'no_show_grace_elapsed'"))).toBe(true);
  });
});

describe('analytics rollup', () => {
  it('computes wait time, service time, SLA compliance, and no-show metrics', () => {
    const tokens = [
      {
        id: 't1',
        status: 'completed',
        counterId: 'c1',
        createdAt: new Date('2026-06-01T09:00:00.000Z'),
        checkedInAt: null,
        calledAt: new Date('2026-06-01T09:08:00.000Z'),
        servingAt: new Date('2026-06-01T09:10:00.000Z'),
        completedAt: new Date('2026-06-01T09:20:00.000Z'),
      },
      {
        id: 't2',
        status: 'completed',
        counterId: 'c1',
        createdAt: new Date('2026-06-01T09:05:00.000Z'),
        checkedInAt: null,
        calledAt: new Date('2026-06-01T09:30:00.000Z'),
        servingAt: new Date('2026-06-01T09:35:00.000Z'),
        completedAt: new Date('2026-06-01T09:45:00.000Z'),
      },
    ];

    const waitMetrics = aggregateWaitTimeMetrics({
      branchId: 'br-1',
      from: '2026-06-01',
      to: '2026-06-01',
      tokens,
      slaTargetWaitMinutes: 20,
      timeZone: 'UTC',
    });

    expect(waitMetrics.averageWaitMinutes).toBe(20);
    expect(waitMetrics.averageServiceMinutes).toBe(10);
    expect(waitMetrics.slaComplianceRate).toBe(0.5);
    expect(waitMetrics.totalServed).toBe(2);
    expect(waitMetrics.hourly).toEqual([{ hour: '09:00', waitingCount: 2, completedCount: 2 }]);

    const noShowMetrics = aggregateNoShowMetrics({
      branchId: 'br-1',
      from: '2026-06-01',
      to: '2026-06-01',
      appointments: [
        { id: 'a1', status: 'no_show', slotStart: new Date('2026-06-01T09:00:00.000Z') },
        { id: 'a2', status: 'completed', slotStart: new Date('2026-06-01T09:30:00.000Z') },
      ],
      tokens,
      counters: [{ id: 'c1', name: 'Desk 1' }],
    });
    expect(noShowMetrics.noShowRate).toBe(0.5);
    expect(noShowMetrics.appointmentUtilisationRate).toBe(0.5);
    expect(noShowMetrics.counterThroughput).toEqual([
      { counterId: 'c1', counterName: 'Desk 1', servedCount: 2 },
    ]);
  });

  it('caches computed branch snapshot in Redis', async () => {
    const pool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM branches')) {
          return makeQueryResult([{ id: 'br-1', organisation_id: 'org-1', timezone: 'UTC' }]);
        }
        if (sql.includes('FROM queue_policies')) {
          return makeQueryResult([{ sla_target_wait_minutes: 15 }]);
        }
        if (sql.includes('FROM counters')) {
          return makeQueryResult([{ id: 'c1', name: 'Desk 1' }]);
        }
        return makeQueryResult([]);
      }),
    };
    const redis: RedisCacheClient = {
      set: vi.fn().mockResolvedValue('OK'),
    };

    const res = await processAnalyticsJob(
      pool,
      redis,
      { branchId: 'br-1', businessDate: '2026-06-01' },
      { now: new Date('2026-06-01T12:00:00.000Z') },
    );
    expect(res.branchesProcessed).toBe(1);
    expect(redis.set).toHaveBeenCalledWith(
      'queueos:analytics:org-1:br-1:2026-06-01',
      expect.any(String),
      'EX',
      ANALYTICS_CACHE_TTL_SECONDS,
    );
  });
});

describe('cleanup sweep', () => {
  it('computes retention cutoffs and deletes stale operational rows', async () => {
    const now = new Date('2026-06-15T12:00:00.000Z');
    const cutoffs = computeCleanupCutoffs(now, 12);
    expect(cutoffs.sseCutoff.toISOString()).toBe('2026-06-15T00:00:00.000Z');
    expect(cutoffs.idempotencyCutoff.toISOString()).toBe('2026-06-13T12:00:00.000Z');
    expect(cutoffs.outboxCutoff.toISOString()).toBe('2026-06-08T12:00:00.000Z');

    const pool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('UPDATE tokens')) return makeQueryResult([], 3);
        if (sql.includes('DELETE FROM idempotency_keys')) return makeQueryResult([], 5);
        if (sql.includes('DELETE FROM outbox_events')) return makeQueryResult([], 7);
        if (sql.includes('DELETE FROM sse_events')) return makeQueryResult([], 11);
        if (sql.includes('DELETE FROM refresh_sessions')) return makeQueryResult([], 2);
        return makeQueryResult([], 0);
      }),
    };

    const result = await processCleanupJob(pool, { now, sseRetentionHours: 12 });
    expect(result).toEqual({
      expiredPublicTokens: 3,
      deletedIdempotencyKeys: 5,
      deletedOutboxEvents: 7,
      deletedSseEvents: 11,
      deletedRefreshSessions: 2,
    });
  });
});
