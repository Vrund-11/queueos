import { describe, expect, it } from 'vitest';
import {
  computeBusinessDate,
  computePublicTokenExpiry,
  formatUtcOffset,
  generateDstSafeSlots,
  getOffsetMinutesAt,
  getWeekdayForIsoDate,
  resolveLocalWallTime,
} from '../dst-slots.js';
import {
  generateConfirmationCode,
  generatePublicToken,
  hashPublicToken,
  toPublicTokenStatusDto,
} from '../public-token.js';
import {
  buildSelectionExplanation,
  computeEstimatedWait,
  computeTokenPriority,
} from '../queue-tx.js';

describe('DST-safe scheduling & slot generation', () => {
  it('omits nonexistent spring-forward slots in America/New_York (2026-03-08)', () => {
    const slots = generateDstSafeSlots({
      date: '2026-03-08',
      timeZone: 'America/New_York',
      slotDurationMinutes: 30,
      operatingHours: {
        isClosed: false,
        opensAt: '01:00',
        closesAt: '04:00',
        breakPeriods: [],
      },
      holidays: [],
      filterPast: false,
    });

    const locals = slots.map((s) => s.slotStartLocal);
    // 02:00 and 02:30 do not exist in America/New_York on 2026-03-08
    expect(locals).toEqual([
      '2026-03-08T01:00:00',
      '2026-03-08T01:30:00',
      '2026-03-08T03:00:00',
      '2026-03-08T03:30:00',
    ]);
    expect(slots[0]?.utcOffset).toBe('-05:00');
    expect(slots[1]?.dstAdjusted).toBe(true); // 01:30 EST -> ends at 03:00 EDT (-04:00)
    expect(slots[2]?.utcOffset).toBe('-04:00');

    // Every slot duration in elapsed UTC ms must equal 30 minutes
    for (const slot of slots) {
      expect(Date.parse(slot.slotEndUtc) - Date.parse(slot.slotStartUtc)).toBe(30 * 60_000);
    }
  });

  it('handles fall-back ambiguous window in America/New_York (2026-11-01) under both policies', () => {
    const firstOnly = generateDstSafeSlots({
      date: '2026-11-01',
      timeZone: 'America/New_York',
      slotDurationMinutes: 30,
      operatingHours: {
        isClosed: false,
        opensAt: '00:30',
        closesAt: '03:00',
        breakPeriods: [],
      },
      holidays: [],
      dstAmbiguousPolicy: 'first_occurrence_only',
      filterPast: false,
    });

    expect(firstOnly.map((s) => s.slotStartLocal)).toEqual([
      '2026-11-01T00:30:00',
      '2026-11-01T01:00:00',
      '2026-11-01T01:30:00',
      '2026-11-01T02:00:00',
      '2026-11-01T02:30:00',
    ]);
    const slot0130 = firstOnly.find((s) => s.slotStartLocal === '2026-11-01T01:30:00')!;
    expect(slot0130.utcOffset).toBe('-04:00');
    expect(slot0130.dstAdjusted).toBe(true);
    expect(Date.parse(slot0130.slotEndUtc) - Date.parse(slot0130.slotStartUtc)).toBe(30 * 60_000);

    const excluded = generateDstSafeSlots({
      date: '2026-11-01',
      timeZone: 'America/New_York',
      slotDurationMinutes: 30,
      operatingHours: {
        isClosed: false,
        opensAt: '00:30',
        closesAt: '03:00',
        breakPeriods: [],
      },
      holidays: [],
      dstAmbiguousPolicy: 'exclude_ambiguous',
      filterPast: false,
    });
    expect(excluded.map((s) => s.slotStartLocal)).toEqual([
      '2026-11-01T00:30:00',
      '2026-11-01T02:00:00',
      '2026-11-01T02:30:00',
    ]);
  });

  it('handles Asia/Kolkata (+05:30), breaks, holidays, closed weekdays, and past filtering', () => {
    const slots = generateDstSafeSlots({
      date: '2026-12-23',
      timeZone: 'Asia/Kolkata',
      slotDurationMinutes: 30,
      operatingHours: {
        isClosed: false,
        opensAt: '09:00',
        closesAt: '12:00',
        breakPeriods: [{ start: '10:00', end: '10:30' }],
      },
      holidays: [{ isFullDay: false, closedFrom: '11:00', closedUntil: '11:30' }],
      now: new Date('2026-12-23T04:00:00.000Z'), // 09:30 IST
      filterPast: true,
    });

    // 09:00 (past), 09:30 (== now, past), 10:00 (break), 10:30 (OK), 11:00 (holiday), 11:30 (OK)
    expect(slots.map((s) => s.slotStartLocal)).toEqual([
      '2026-12-23T10:30:00',
      '2026-12-23T11:30:00',
    ]);
    expect(slots[0]?.utcOffset).toBe('+05:30');

    expect(
      generateDstSafeSlots({
        date: '2026-12-25',
        timeZone: 'Asia/Kolkata',
        slotDurationMinutes: 30,
        operatingHours: { isClosed: false, opensAt: '09:00', closesAt: '17:00', breakPeriods: [] },
        holidays: [{ isFullDay: true, closedFrom: null, closedUntil: null }],
        filterPast: false,
      }),
    ).toEqual([]);

    expect(
      generateDstSafeSlots({
        date: '2026-12-27',
        timeZone: 'Asia/Kolkata',
        slotDurationMinutes: 30,
        operatingHours: { isClosed: true, opensAt: null, closesAt: null, breakPeriods: [] },
        holidays: [],
        filterPast: false,
      }),
    ).toEqual([]);
  });

  it('computes businessDate across UTC midnight and formats offsets accurately', () => {
    const instant = new Date('2026-11-02T03:30:00.000Z');
    expect(computeBusinessDate(instant, 'America/New_York')).toBe('2026-11-01');
    expect(computeBusinessDate(instant, 'Asia/Kolkata')).toBe('2026-11-02');
    expect(getWeekdayForIsoDate('2026-11-01')).toBe(0);
    expect(formatUtcOffset(getOffsetMinutesAt(Date.UTC(2026, 6, 1, 12, 0), 'Asia/Kolkata'))).toBe('+05:30');
    const resolved = resolveLocalWallTime('2026-03-08', '02:30', 'America/New_York');
    expect(resolved).toBeNull();
    const expiry = computePublicTokenExpiry('2026-12-22', 'America/New_York');
    expect(expiry.getTime()).toBeGreaterThan(Date.parse('2026-12-23T00:00:00.000Z'));
  });
});

describe('Public token crypto, priority scoring & wait-time estimates', () => {
  it('generates 192-bit base64url tokens, deterministic HMAC hashes, and rejects PII in DTOs', () => {
    const raw = generatePublicToken();
    expect(raw.length).toBe(32);
    expect(raw).toMatch(/^[A-Za-z0-9_-]+$/);

    const h1 = hashPublicToken(raw, 'secret-key-min-32-chars-xxxxxxxxxx');
    const h2 = hashPublicToken(raw, 'secret-key-min-32-chars-xxxxxxxxxx');
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);

    const code = generateConfirmationCode();
    expect(code).toMatch(/^QS-[A-Z0-9]{6}$/);

    const dto = toPublicTokenStatusDto({
      displayCode: 'G-014',
      serviceName: 'General Intake',
      branchName: 'North Clinic',
      status: 'waiting',
      positionAhead: 2,
      estimatedWaitMinutes: 10,
      estimateReason: 'configured_average',
      activeCounters: 2,
      counterName: null,
      queueSessionId: '0195f199-0001-7000-8000-000000000001',
      lastEventId: '0195f199-0001-7000-8000-000000000001:42',
      updatedAt: new Date('2026-11-01T10:15:02.114Z'),
    });
    expect(dto.isEstimate).toBe(true);
    expect('customerName' in dto).toBe(false);
  });

  it('computes wait-time estimates safely including zero active counters', () => {
    expect(
      computeEstimatedWait({
        eligibleAhead: 3,
        avgDurationMinutes: 10,
        activeCounters: 2,
        status: 'waiting',
      }),
    ).toEqual({
      estimatedWaitMinutes: 15,
      isEstimate: true,
      estimateReason: 'configured_average',
    });

    expect(
      computeEstimatedWait({
        eligibleAhead: 5,
        avgDurationMinutes: 10,
        activeCounters: 0,
        status: 'waiting',
      }),
    ).toEqual({
      estimatedWaitMinutes: null,
      isEstimate: true,
      estimateReason: 'no_active_counters',
    });

    expect(
      computeEstimatedWait({
        eligibleAhead: 0,
        avgDurationMinutes: 10,
        activeCounters: 1,
        status: 'called',
      }).estimatedWaitMinutes,
    ).toBe(0);
  });

  it('computes deterministic priority & weighted aging cap (+25)', () => {
    const policy = {
      id: '00000000-0000-0000-0000-000000000000',
      ruleVersion: 3,
      orderingMode: 'weighted_priority' as const,
      appointmentPriorityBoost: 20,
      accessibilityPriorityBoost: 30,
      maxQueueCapacity: null,
      allowPublicWalkIn: true,
      allowRequeueOnNotReady: true,
      maxRequeueCount: 1,
      noShowGraceSeconds: 180,
      checkinEarlyMinutes: 30,
      checkinLateGraceMinutes: 15,
      cancelCutoffMinutes: 60,
      rescheduleCutoffMinutes: 60,
      dstAmbiguousPolicy: 'first_occurrence_only' as const,
      transferPolicyJson: { allowCrossService: true, preservePriority: true },
      slaTargetWaitMinutes: 20,
    };

    const prio = computeTokenPriority({
      orderingMode: 'weighted_priority',
      source: 'appointment',
      accessibilityFlags: { elderly: true },
      policy,
    });
    expect(prio.priority).toBe(50);

    const createdAt = new Date('2026-11-01T10:00:00.000Z');
    const twoHoursLater = new Date('2026-11-01T12:00:00.000Z');
    const explanation = buildSelectionExplanation({
      tokenId: '0195f1a2-7c4e-7b21-9f30-4f1a8e22c910',
      displayCode: 'G-014',
      source: 'appointment',
      storedPriority: 50,
      priorityReason: 'accessibility',
      preferredCounterId: null,
      counterId: '0195f003-dddd-7000-8000-000000000001',
      createdAt,
      now: twoHoursLater,
      policy,
    });
    // Base stored 50 + capped +25 aging = 75
    expect(explanation.factors.computedPriority).toBe(75);
    expect(explanation.ruleVersion).toBe(3);
  });
});
