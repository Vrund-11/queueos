import { describe, expect, it } from 'vitest';
import {
  analyticsRangeQuerySchema,
  createBranchSchema,
  isoDateSchema,
  publicTokenStatusSchema,
  sseFramePayloadSchema,
} from '../index.js';

describe('contracts schemas', () => {
  it('validates IANA timezones on branch creation', () => {
    const valid = createBranchSchema.safeParse({
      name: 'North Clinic',
      slug: 'north-clinic',
      timezone: 'America/New_York',
    });
    expect(valid.success).toBe(true);

    const invalid = createBranchSchema.safeParse({
      name: 'Bad Branch',
      slug: 'bad-branch',
      timezone: 'Mars/Olympus',
    });
    expect(invalid.success).toBe(false);
  });

  it('rejects PII fields on strict publicTokenStatusSchema', () => {
    const base = {
      displayCode: 'G-014',
      serviceName: 'General Intake',
      branchName: 'North Clinic',
      status: 'waiting',
      positionAhead: 2,
      estimatedWaitMinutes: 10,
      isEstimate: true,
      estimateReason: 'configured_average',
      activeCounters: 2,
      counterName: null,
      queueSessionId: '0195f199-0001-7000-8000-000000000001',
      lastEventId: '0195f199-0001-7000-8000-000000000001:42',
      updatedAt: '2026-11-01T10:15:02.114Z',
    };

    expect(publicTokenStatusSchema.safeParse(base).success).toBe(true);
    expect(
      publicTokenStatusSchema.safeParse({ ...base, phoneOrEmail: 'a@b.com' }).success,
    ).toBe(false);
    expect(
      publicTokenStatusSchema.safeParse({ ...base, customerName: 'Secret' }).success,
    ).toBe(false);
  });

  it('validates SSE frame payloads with zero PII', () => {
    const frame = sseFramePayloadSchema.safeParse({
      eventType: 'queue.token_called',
      queueSessionId: '0195f199-0001-7000-8000-000000000001',
      sequence: 42,
      displayCode: 'G-014',
      status: 'called',
      counterName: 'Counter 1',
      waitingCount: 4,
      estimatedWaitMinutes: 10,
      isEstimate: true,
      occurredAt: '2026-11-01T10:15:02.114Z',
    });
    expect(frame.success).toBe(true);
  });

  it('rejects impossible calendar dates and >92 day or inverted analytics ranges', () => {
    expect(isoDateSchema.safeParse('2026-02-29').success).toBe(false);
    expect(isoDateSchema.safeParse('2024-02-29').success).toBe(true);
    expect(isoDateSchema.safeParse('2026-13-01').success).toBe(false);

    const branchId = '0195f199-0001-7000-8000-000000000001';
    expect(
      analyticsRangeQuerySchema.safeParse({ branchId, from: '2026-05-10', to: '2026-05-01' }).success,
    ).toBe(false);
    expect(
      analyticsRangeQuerySchema.safeParse({ branchId, from: '2026-01-01', to: '2026-05-01' }).success,
    ).toBe(false);
    expect(
      analyticsRangeQuerySchema.safeParse({ branchId, from: '2026-01-01', to: '2026-04-03' }).success,
    ).toBe(true);
  });
});
