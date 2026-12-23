import { describe, expect, it } from 'vitest';
import {
  computeGraceCountdown,
  formatSelectionReason,
  formatSlotTime,
  formatUtcTimestamp,
  formatWaitEstimate,
} from './lib/format.js';
import { createIdempotencyKey } from './lib/idempotency.js';
import { canSeeNavItem, PRIMARY_NAV_ITEMS, resolveHomeRouteForMemberships } from './lib/navigation.js';
import { extractSequenceFromEventId, parseSseFrame } from './lib/sse.js';
import { extractPublicToken } from './pages/JoinQueuePage.js';

describe('formatWaitEstimate', () => {
  it('displays paused message when zero counters are open or estimate is missing', () => {
    expect(formatWaitEstimate(10, 0)).toMatchObject({
      text: 'Paused — no open counters',
      isPaused: true,
    });
    expect(formatWaitEstimate(null, 2, 'no_active_counters')).toMatchObject({
      text: 'Paused — no open counters',
      isPaused: true,
    });
    expect(formatWaitEstimate(Number.NaN, 1)).toMatchObject({
      isPaused: true,
    });
  });

  it('formats zero and positive wait estimates cleanly', () => {
    expect(formatWaitEstimate(0, 2, 'configured_average')).toEqual({
      text: '< 1 min',
      sublabel: 'Estimate · Next in line',
      isPaused: false,
    });
    expect(formatWaitEstimate(14.6, 2, 'rolling_average')).toEqual({
      text: '~15 min',
      sublabel: 'Estimate · Rolling average',
      isPaused: false,
    });
  });
});

describe('DST slot & timestamp formatting', () => {
  it('formats local slot time, UTC offset, and DST shift badge', () => {
    expect(formatSlotTime('2026-11-01T01:30:00', '-04:00', true)).toEqual({
      timeLabel: '01:30',
      offsetLabel: 'UTC-04:00',
      dstLabel: 'DST shift',
    });
    expect(formatSlotTime('09:00', '-05:00', false)).toEqual({
      timeLabel: '09:00',
      offsetLabel: 'UTC-05:00',
      dstLabel: null,
    });
  });

  it('formats UTC timestamps safely', () => {
    expect(formatUtcTimestamp(null)).toBe('—');
    expect(formatUtcTimestamp('invalid-date')).toBe('—');
    expect(formatUtcTimestamp('2026-12-22T15:30:45.000Z', 'UTC')).toBe('15:30:45');
  });

  it('computes grace countdown and selection reason labels', () => {
    const calledAt = '2026-12-22T15:00:00.000Z';
    const active = computeGraceCountdown(calledAt, 120, new Date('2026-12-22T15:01:15.000Z').getTime());
    expect(active).toEqual({
      remainingSeconds: 45,
      isExpired: false,
      formatted: '00:45',
    });

    const expired = computeGraceCountdown(calledAt, 120, new Date('2026-12-22T15:02:30.000Z').getTime());
    expect(expired).toEqual({
      remainingSeconds: 0,
      isExpired: true,
      formatted: '00:00',
    });

    expect(formatSelectionReason('accessibility_priority_then_fifo', 4)).toBe(
      'accessibility_priority_then_fifo · Rule v4',
    );
  });
});

describe('tracker & SSE helpers', () => {
  it('extracts opaque public tokens from raw codes or full URLs', () => {
    expect(extractPublicToken('abc123token')).toBe('abc123token');
    expect(extractPublicToken('http://localhost:5173/track/K9mP4xR2?foo=1')).toBe('K9mP4xR2');
    expect(extractPublicToken('https://queueos.test/status/Z7qW2n#top')).toBe('Z7qW2n');
    expect(extractPublicToken('   ')).toBe('');
  });

  it('validates zero-PII SSE frames and rejects unexpected PII fields', () => {
    const valid = parseSseFrame(
      JSON.stringify({
        eventType: 'queue.token_called',
        queueSessionId: '0195f199-0001-7000-8000-000000000001',
        sequence: 42,
        displayCode: 'G-014',
        status: 'called',
        counterName: 'Counter 1',
      }),
    );
    expect(valid?.displayCode).toBe('G-014');

    const withPii = parseSseFrame(
      JSON.stringify({
        eventType: 'queue.token_called',
        queueSessionId: '0195f199-0001-7000-8000-000000000001',
        sequence: 43,
        customerName: 'Leaked PII',
      }),
    );
    expect(withPii).toBeNull();
    expect(extractSequenceFromEventId('0195f199-0001-7000-8000-000000000001:42')).toBe(42);
    expect(extractSequenceFromEventId('bad-id')).toBeNull();
  });

  it('generates valid idempotency keys and role navigation routes', () => {
    const key = createIdempotencyKey('bk');
    expect(key.startsWith('bk-')).toBe(true);
    expect(key.length).toBeGreaterThanOrEqual(16);

    expect(resolveHomeRouteForMemberships([], true)).toBe('/platform/organisations');
    expect(
      resolveHomeRouteForMemberships(
        [
          {
            id: '0195f199-0001-7000-8000-000000000001',
            organisationId: '0195f199-0001-7000-8000-000000000002',
            organisationSlug: 'sunrise-demo',
            organisationName: 'Sunrise Demo',
            branchId: '0195f199-0001-7000-8000-000000000003',
            role: 'receptionist',
            status: 'active',
          },
        ],
        false,
      ),
    ).toBe('/reception/0195f199-0001-7000-8000-000000000003');

    const adminNav = PRIMARY_NAV_ITEMS.find((i) => i.to === '/admin/branches')!;
    expect(canSeeNavItem(adminNav, 'org_admin', false)).toBe(true);
    expect(canSeeNavItem(adminNav, 'customer', false)).toBe(false);
    expect(canSeeNavItem(adminNav, null, true)).toBe(true);
  });
});
