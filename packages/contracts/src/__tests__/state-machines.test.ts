import { describe, expect, it } from 'vitest';
import {
  APPOINTMENT_STATUS_ENUM,
  ERROR_CODES,
  TOKEN_STATUS_ENUM,
  canTransitionAppointment,
  canTransitionToken,
  validateAppointmentTransition,
  validateTokenTransition,
} from '../index.js';

describe('Token 10-state machine', () => {
  it('defines all 10 token states', () => {
    expect(TOKEN_STATUS_ENUM).toHaveLength(10);
  });

  it('allows all valid structural transitions and rejects invalid ones', () => {
    expect(canTransitionToken(null, 'waiting')).toBe(true);
    expect(canTransitionToken(null, 'booked')).toBe(true);
    expect(canTransitionToken('booked', 'checked_in')).toBe(true);
    expect(canTransitionToken('checked_in', 'waiting')).toBe(true);
    expect(canTransitionToken('waiting', 'called')).toBe(true);
    expect(canTransitionToken('waiting', 'transferred')).toBe(true);
    expect(canTransitionToken('called', 'serving')).toBe(true);
    expect(canTransitionToken('called', 'waiting')).toBe(true);
    expect(canTransitionToken('called', 'no_show')).toBe(true);
    expect(canTransitionToken('serving', 'completed')).toBe(true);
    expect(canTransitionToken('serving', 'abandoned')).toBe(true);

    // Terminal states cannot transition
    expect(canTransitionToken('transferred', 'no_show')).toBe(false);
    expect(canTransitionToken('completed', 'waiting')).toBe(false);
    expect(canTransitionToken('no_show', 'serving')).toBe(false);
    expect(canTransitionToken('cancelled', 'waiting')).toBe(false);
    expect(canTransitionToken('abandoned', 'completed')).toBe(false);
  });

  it('enforces public walk-in policy on null -> waiting', () => {
    const blocked = validateTokenTransition({
      from: null,
      to: 'waiting',
      actorRole: 'public',
      policy: { allowPublicWalkIn: false },
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe(ERROR_CODES.PUBLIC_WALK_IN_DISABLED);
    }

    const allowed = validateTokenTransition({
      from: null,
      to: 'waiting',
      actorRole: 'receptionist',
      queueSessionStatus: 'open',
    });
    expect(allowed.ok).toBe(true);
  });

  it('enforces no_show grace period unless manager overrides with reason', () => {
    const early = validateTokenTransition({
      from: 'called',
      to: 'no_show',
      actorRole: 'service_agent',
      calledAtMs: 1_000_000,
      nowMs: 1_050_000,
      policy: { noShowGraceSeconds: 180 },
    });
    expect(early.ok).toBe(false);
    if (!early.ok) {
      expect(early.code).toBe(ERROR_CODES.GRACE_PERIOD_ACTIVE);
    }

    const managerOverride = validateTokenTransition({
      from: 'called',
      to: 'no_show',
      actorRole: 'branch_manager',
      calledAtMs: 1_000_000,
      nowMs: 1_050_000,
      overrideReason: 'Customer informed desk they left',
      policy: { noShowGraceSeconds: 180 },
    });
    expect(managerOverride.ok).toBe(true);
  });

  it('enforces requeue limit and counter ownership', () => {
    const maxed = validateTokenTransition({
      from: 'called',
      to: 'waiting',
      actorRole: 'service_agent',
      requeueCount: 1,
      policy: { allowRequeueOnNotReady: true, maxRequeueCount: 1 },
    });
    expect(maxed.ok).toBe(false);
    if (!maxed.ok) {
      expect(maxed.code).toBe(ERROR_CODES.REQUEUE_LIMIT_REACHED);
    }

    const wrongCounter = validateTokenTransition({
      from: 'serving',
      to: 'completed',
      actorRole: 'service_agent',
      actorOwnsCounter: false,
    });
    expect(wrongCounter.ok).toBe(false);
    if (!wrongCounter.ok) {
      expect(wrongCounter.code).toBe(ERROR_CODES.FORBIDDEN);
    }

    const wrongCounterRequeue = validateTokenTransition({
      from: 'called',
      to: 'waiting',
      actorRole: 'service_agent',
      actorOwnsCounter: false,
    });
    expect(wrongCounterRequeue.ok).toBe(false);
    if (!wrongCounterRequeue.ok) {
      expect(wrongCounterRequeue.code).toBe(ERROR_CODES.FORBIDDEN);
    }

    const wrongCounterNoShow = validateTokenTransition({
      from: 'called',
      to: 'no_show',
      actorRole: 'service_agent',
      actorOwnsCounter: false,
      calledAtMs: 1_000_000,
      nowMs: 1_300_000,
    });
    expect(wrongCounterNoShow.ok).toBe(false);
    if (!wrongCounterNoShow.ok) {
      expect(wrongCounterNoShow.code).toBe(ERROR_CODES.FORBIDDEN);
    }
  });
});

describe('Appointment 7-state machine', () => {
  it('defines all 7 appointment states', () => {
    expect(APPOINTMENT_STATUS_ENUM).toHaveLength(7);
  });

  it('validates booking, cancel cutoff, and expiry', () => {
    expect(canTransitionAppointment(null, 'booked')).toBe(true);
    expect(canTransitionAppointment('booked', 'rescheduled')).toBe(true);
    expect(canTransitionAppointment('checked_in', 'completed')).toBe(true);
    expect(canTransitionAppointment('expired', 'booked')).toBe(false);

    const lateCancel = validateAppointmentTransition({
      from: 'booked',
      to: 'cancelled',
      actorRole: 'customer',
      isOwner: true,
      slotStartMs: 10_000_000,
      nowMs: 9_000_000,
      policy: { cancelCutoffMinutes: 60 },
    });
    expect(lateCancel.ok).toBe(false);
    if (!lateCancel.ok) {
      expect(lateCancel.code).toBe(ERROR_CODES.CUTOFF_EXCEEDED);
    }

    const staffCancel = validateAppointmentTransition({
      from: 'booked',
      to: 'cancelled',
      actorRole: 'receptionist',
      slotStartMs: 10_000_000,
      nowMs: 9_900_000,
      policy: { cancelCutoffMinutes: 60 },
    });
    expect(staffCancel.ok).toBe(true);

    // isOwner must fail-closed when omitted for customer role
    const missingOwner = validateAppointmentTransition({
      from: 'booked',
      to: 'cancelled',
      actorRole: 'customer',
      slotStartMs: 10_000_000,
      nowMs: 1_000_000,
      policy: { cancelCutoffMinutes: 60 },
    });
    expect(missingOwner.ok).toBe(false);
    if (!missingOwner.ok) {
      expect(missingOwner.code).toBe(ERROR_CODES.FORBIDDEN);
    }
  });
});
