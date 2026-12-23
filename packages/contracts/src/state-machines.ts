import {
  ERROR_CODES,
  type AppointmentStatus,
  type ErrorCode,
  type Role,
  type TokenStatus,
} from './enums.js';

export type ActorRole = Role | 'system' | 'public';

export interface TransitionValidationSuccess {
  ok: true;
}

export interface TransitionValidationFailure {
  ok: false;
  code: ErrorCode;
  message: string;
  details: Record<string, unknown>;
}

export type TransitionValidationResult =
  | TransitionValidationSuccess
  | TransitionValidationFailure;

export const TERMINAL_TOKEN_STATUSES: ReadonlySet<TokenStatus> = new Set<TokenStatus>([
  'completed',
  'no_show',
  'cancelled',
  'transferred',
  'abandoned',
]);

export const TERMINAL_APPOINTMENT_STATUSES: ReadonlySet<AppointmentStatus> =
  new Set<AppointmentStatus>(['cancelled', 'rescheduled', 'completed', 'no_show', 'expired']);

export interface TokenTransitionPolicy {
  allowPublicWalkIn?: boolean;
  allowRequeueOnNotReady?: boolean;
  maxRequeueCount?: number;
  noShowGraceSeconds?: number;
  checkinEarlyMinutes?: number;
  checkinLateGraceMinutes?: number;
  allowCrossServiceTransfer?: boolean;
}

export interface TokenTransitionContext {
  from: TokenStatus | null;
  to: TokenStatus;
  actorRole: ActorRole;
  isOwner?: boolean;
  queueSessionStatus?: 'open' | 'paused' | 'closed';
  counterStatus?: 'closed' | 'open' | 'paused';
  counterSupportsService?: boolean;
  counterHasActiveToken?: boolean;
  actorOwnsCounter?: boolean;
  requeueCount?: number;
  calledAtMs?: number | null;
  slotStartMs?: number | null;
  slotEndMs?: number | null;
  nowMs?: number;
  isCrossServiceTransfer?: boolean;
  overrideReason?: string;
  policy?: TokenTransitionPolicy;
}

interface TokenEdgeSpec {
  from: TokenStatus | null;
  to: TokenStatus;
  allowedRoles: ReadonlySet<ActorRole>;
  validate?: (ctx: TokenTransitionContext) => TransitionValidationResult;
}

const OK: TransitionValidationSuccess = { ok: true };

function fail(
  code: ErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): TransitionValidationFailure {
  return { ok: false, code, message, details };
}

function hasStaffOverride(ctx: TokenTransitionContext): boolean {
  return (
    (ctx.actorRole === 'branch_manager' || ctx.actorRole === 'org_admin') &&
    typeof ctx.overrideReason === 'string' &&
    ctx.overrideReason.trim().length > 0
  );
}

const TOKEN_TRANSITION_SPECS: readonly TokenEdgeSpec[] = [
  {
    from: null,
    to: 'waiting',
    allowedRoles: new Set<ActorRole>([
      'receptionist',
      'branch_manager',
      'org_admin',
      'customer',
      'public',
      'system',
    ]),
    validate(ctx) {
      if (
        (ctx.actorRole === 'customer' || ctx.actorRole === 'public') &&
        !ctx.policy?.allowPublicWalkIn
      ) {
        return fail(
          ERROR_CODES.PUBLIC_WALK_IN_DISABLED,
          'Public walk-in creation is disabled by branch policy',
          { to: ctx.to },
        );
      }
      if (ctx.queueSessionStatus && ctx.queueSessionStatus !== 'open') {
        return fail(ERROR_CODES.QUEUE_CLOSED, 'Queue session is not open', {
          queueSessionStatus: ctx.queueSessionStatus,
        });
      }
      return OK;
    },
  },
  {
    from: null,
    to: 'booked',
    allowedRoles: new Set<ActorRole>(['system', 'customer', 'receptionist', 'branch_manager', 'org_admin']),
  },
  {
    from: 'booked',
    to: 'checked_in',
    allowedRoles: new Set<ActorRole>([
      'public',
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
      'system',
    ]),
    validate(ctx) {
      if (ctx.actorRole === 'customer' && ctx.isOwner !== true) {
        return fail(ERROR_CODES.FORBIDDEN, 'Customers may only check in their own booking', {
          from: ctx.from,
          to: ctx.to,
        });
      }
      if (
        !hasStaffOverride(ctx) &&
        ctx.slotStartMs != null &&
        ctx.slotEndMs != null &&
        ctx.nowMs != null
      ) {
        const earlyMs = (ctx.policy?.checkinEarlyMinutes ?? 30) * 60_000;
        const lateMs = (ctx.policy?.checkinLateGraceMinutes ?? 15) * 60_000;
        if (ctx.nowMs < ctx.slotStartMs - earlyMs || ctx.nowMs > ctx.slotEndMs + lateMs) {
          return fail(
            ERROR_CODES.CUTOFF_EXCEEDED,
            'Check-in attempted outside permitted appointment window',
            {
              nowMs: ctx.nowMs,
              earliestMs: ctx.slotStartMs - earlyMs,
              latestMs: ctx.slotEndMs + lateMs,
            },
          );
        }
      }
      return OK;
    },
  },
  {
    from: 'checked_in',
    to: 'waiting',
    allowedRoles: new Set<ActorRole>([
      'system',
      'public',
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
    ]),
  },
  {
    from: 'booked',
    to: 'cancelled',
    allowedRoles: new Set<ActorRole>([
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
      'system',
    ]),
    validate(ctx) {
      if (ctx.actorRole === 'customer' && ctx.isOwner !== true) {
        return fail(ERROR_CODES.FORBIDDEN, 'Cannot cancel another customer token', {});
      }
      return OK;
    },
  },
  {
    from: 'waiting',
    to: 'called',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.counterStatus && ctx.counterStatus !== 'open') {
        return fail(ERROR_CODES.COUNTER_NOT_OPEN, 'Counter must be open to call a token', {
          counterStatus: ctx.counterStatus,
        });
      }
      if (ctx.counterHasActiveToken) {
        return fail(ERROR_CODES.COUNTER_BUSY, 'Counter already holds an active token', {});
      }
      if (ctx.counterSupportsService === false) {
        return fail(
          ERROR_CODES.NO_SERVICES_ASSIGNED,
          'Counter is not assigned to serve this token service',
          {},
        );
      }
      return OK;
    },
  },
  {
    from: 'waiting',
    to: 'transferred',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.isCrossServiceTransfer && ctx.policy?.allowCrossServiceTransfer === false) {
        return fail(
          ERROR_CODES.FORBIDDEN,
          'Cross-service transfer is disabled by branch policy',
          {},
        );
      }
      return OK;
    },
  },
  {
    from: 'waiting',
    to: 'cancelled',
    allowedRoles: new Set<ActorRole>([
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
      'system',
    ]),
    validate(ctx) {
      if (ctx.actorRole === 'customer' && ctx.isOwner !== true) {
        return fail(ERROR_CODES.FORBIDDEN, 'Cannot cancel another customer token', {});
      }
      return OK;
    },
  },
  {
    from: 'called',
    to: 'serving',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.actorRole === 'service_agent' && ctx.actorOwnsCounter === false) {
        return fail(ERROR_CODES.FORBIDDEN, 'Agent does not own the counter holding this token', {});
      }
      return OK;
    },
  },
  {
    from: 'called',
    to: 'waiting',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.actorRole === 'service_agent' && ctx.actorOwnsCounter === false) {
        return fail(ERROR_CODES.FORBIDDEN, 'Agent does not own the counter holding this token', {});
      }
      if (ctx.policy?.allowRequeueOnNotReady === false) {
        return fail(
          ERROR_CODES.INVALID_TRANSITION,
          'Requeue on not-ready is disabled by branch policy',
          { from: ctx.from, to: ctx.to },
        );
      }
      const maxRequeues = ctx.policy?.maxRequeueCount ?? 1;
      const currentCount = ctx.requeueCount ?? 0;
      if (currentCount >= maxRequeues) {
        return fail(
          ERROR_CODES.REQUEUE_LIMIT_REACHED,
          'Maximum requeue limit reached for token',
          { requeueCount: currentCount, maxRequeueCount: maxRequeues },
        );
      }
      return OK;
    },
  },
  {
    from: 'called',
    to: 'no_show',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin', 'system']),
    validate(ctx) {
      if (ctx.actorRole === 'service_agent' && ctx.actorOwnsCounter === false) {
        return fail(ERROR_CODES.FORBIDDEN, 'Agent does not own the counter holding this token', {});
      }
      if (ctx.actorRole !== 'system' && !hasStaffOverride(ctx)) {
        const graceSeconds = ctx.policy?.noShowGraceSeconds ?? 180;
        if (ctx.calledAtMs != null && ctx.nowMs != null) {
          const graceEndsAt = ctx.calledAtMs + graceSeconds * 1000;
          if (ctx.nowMs < graceEndsAt) {
            return fail(
              ERROR_CODES.GRACE_PERIOD_ACTIVE,
              'Cannot mark no_show before grace period expires',
              { graceEndsAt, nowMs: ctx.nowMs },
            );
          }
        }
      }
      return OK;
    },
  },
  {
    from: 'serving',
    to: 'completed',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.actorRole === 'service_agent' && ctx.actorOwnsCounter === false) {
        return fail(ERROR_CODES.FORBIDDEN, 'Agent does not own the counter holding this token', {});
      }
      return OK;
    },
  },
  {
    from: 'serving',
    to: 'abandoned',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.actorRole === 'service_agent' && ctx.actorOwnsCounter === false) {
        return fail(ERROR_CODES.FORBIDDEN, 'Agent does not own the counter holding this token', {});
      }
      return OK;
    },
  },
];

function findTokenEdge(from: TokenStatus | null, to: TokenStatus): TokenEdgeSpec | undefined {
  return TOKEN_TRANSITION_SPECS.find((spec) => spec.from === from && spec.to === to);
}

/**
 * Checks whether a structural edge exists in the 10-state token machine.
 */
export function canTransitionToken(from: TokenStatus | null, to: TokenStatus): boolean {
  return findTokenEdge(from, to) !== undefined;
}

/**
 * Validates a token state transition against topology, actor role, and branch policy preconditions.
 */
export function validateTokenTransition(
  ctx: TokenTransitionContext,
): TransitionValidationResult {
  const edge = findTokenEdge(ctx.from, ctx.to);
  if (!edge) {
    return fail(
      ERROR_CODES.INVALID_TRANSITION,
      `Cannot transition token from '${String(ctx.from)}' to '${ctx.to}'`,
      { currentStatus: ctx.from, requestedStatus: ctx.to },
    );
  }
  if (!edge.allowedRoles.has(ctx.actorRole)) {
    return fail(
      ERROR_CODES.ROLE_REQUIRED,
      `Role '${ctx.actorRole}' cannot transition token from '${String(ctx.from)}' to '${ctx.to}'`,
      { actorRole: ctx.actorRole, currentStatus: ctx.from, requestedStatus: ctx.to },
    );
  }
  return edge.validate ? edge.validate(ctx) : OK;
}

export interface AppointmentTransitionPolicy {
  cancelCutoffMinutes?: number;
  rescheduleCutoffMinutes?: number;
  checkinLateGraceMinutes?: number;
}

export interface AppointmentTransitionContext {
  from: AppointmentStatus | null;
  to: AppointmentStatus;
  actorRole: ActorRole;
  isOwner?: boolean;
  slotStartMs?: number | null;
  slotEndMs?: number | null;
  nowMs?: number;
  overrideReason?: string;
  policy?: AppointmentTransitionPolicy;
}

interface AppointmentEdgeSpec {
  from: AppointmentStatus | null;
  to: AppointmentStatus;
  allowedRoles: ReadonlySet<ActorRole>;
  validate?: (ctx: AppointmentTransitionContext) => TransitionValidationResult;
}

function validateCustomerCutoff(
  ctx: AppointmentTransitionContext,
  cutoffMinutes: number,
  action: string,
): TransitionValidationResult {
  if (ctx.actorRole === 'customer' && ctx.isOwner !== true) {
    return fail(ERROR_CODES.FORBIDDEN, `Customers may only ${action} their own appointments`, {});
  }
  if (
    (ctx.actorRole === 'customer' || ctx.actorRole === 'public') &&
    ctx.slotStartMs != null &&
    ctx.nowMs != null
  ) {
    const cutoffAt = ctx.slotStartMs - cutoffMinutes * 60_000;
    if (ctx.nowMs > cutoffAt) {
      return fail(
        ERROR_CODES.CUTOFF_EXCEEDED,
        `Cannot ${action} appointment within ${cutoffMinutes} minutes of start time`,
        { cutoffAt, nowMs: ctx.nowMs },
      );
    }
  }
  return OK;
}

const APPOINTMENT_TRANSITION_SPECS: readonly AppointmentEdgeSpec[] = [
  {
    from: null,
    to: 'booked',
    allowedRoles: new Set<ActorRole>([
      'public',
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
      'system',
    ]),
  },
  {
    from: 'booked',
    to: 'checked_in',
    allowedRoles: new Set<ActorRole>([
      'public',
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
      'system',
    ]),
    validate(ctx) {
      if (ctx.actorRole === 'customer' && ctx.isOwner !== true) {
        return fail(ERROR_CODES.FORBIDDEN, 'Customers may only check in their own booking', {});
      }
      return OK;
    },
  },
  {
    from: 'booked',
    to: 'cancelled',
    allowedRoles: new Set<ActorRole>([
      'public',
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
      'system',
    ]),
    validate(ctx) {
      return validateCustomerCutoff(ctx, ctx.policy?.cancelCutoffMinutes ?? 60, 'cancel');
    },
  },
  {
    from: 'booked',
    to: 'rescheduled',
    allowedRoles: new Set<ActorRole>([
      'public',
      'customer',
      'receptionist',
      'branch_manager',
      'org_admin',
    ]),
    validate(ctx) {
      return validateCustomerCutoff(
        ctx,
        ctx.policy?.rescheduleCutoffMinutes ?? 60,
        'reschedule',
      );
    },
  },
  {
    from: 'booked',
    to: 'expired',
    allowedRoles: new Set<ActorRole>(['system', 'branch_manager', 'org_admin']),
    validate(ctx) {
      if (ctx.slotEndMs != null && ctx.nowMs != null) {
        const graceMs = (ctx.policy?.checkinLateGraceMinutes ?? 15) * 60_000;
        if (ctx.nowMs <= ctx.slotEndMs + graceMs) {
          return fail(
            ERROR_CODES.GRACE_PERIOD_ACTIVE,
            'Cannot expire appointment before late check-in grace window closes',
            { expiresAfterMs: ctx.slotEndMs + graceMs, nowMs: ctx.nowMs },
          );
        }
      }
      return OK;
    },
  },
  {
    from: 'checked_in',
    to: 'completed',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin', 'system']),
  },
  {
    from: 'checked_in',
    to: 'no_show',
    allowedRoles: new Set<ActorRole>(['service_agent', 'branch_manager', 'org_admin', 'system']),
  },
];

function findAppointmentEdge(
  from: AppointmentStatus | null,
  to: AppointmentStatus,
): AppointmentEdgeSpec | undefined {
  return APPOINTMENT_TRANSITION_SPECS.find((spec) => spec.from === from && spec.to === to);
}

/**
 * Checks whether a structural edge exists in the 7-state appointment machine.
 */
export function canTransitionAppointment(
  from: AppointmentStatus | null,
  to: AppointmentStatus,
): boolean {
  return findAppointmentEdge(from, to) !== undefined;
}

/**
 * Validates an appointment state transition against topology, role, and cutoff preconditions.
 */
export function validateAppointmentTransition(
  ctx: AppointmentTransitionContext,
): TransitionValidationResult {
  const edge = findAppointmentEdge(ctx.from, ctx.to);
  if (!edge) {
    return fail(
      ERROR_CODES.INVALID_TRANSITION,
      `Cannot transition appointment from '${String(ctx.from)}' to '${ctx.to}'`,
      { currentStatus: ctx.from, requestedStatus: ctx.to },
    );
  }
  if (!edge.allowedRoles.has(ctx.actorRole)) {
    return fail(
      ERROR_CODES.ROLE_REQUIRED,
      `Role '${ctx.actorRole}' cannot transition appointment from '${String(ctx.from)}' to '${ctx.to}'`,
      { actorRole: ctx.actorRole, currentStatus: ctx.from, requestedStatus: ctx.to },
    );
  }
  return edge.validate ? edge.validate(ctx) : OK;
}
