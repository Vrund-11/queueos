export const ROLE_ENUM = [
  'customer',
  'receptionist',
  'service_agent',
  'branch_manager',
  'org_admin',
] as const;
export type Role = (typeof ROLE_ENUM)[number];

export const STAFF_ROLES: readonly Role[] = [
  'receptionist',
  'service_agent',
  'branch_manager',
  'org_admin',
];

export const PLATFORM_ROLE_ENUM = ['platform_admin'] as const;
export type PlatformRole = (typeof PLATFORM_ROLE_ENUM)[number];

export const TOKEN_STATUS_ENUM = [
  'booked',
  'checked_in',
  'waiting',
  'called',
  'serving',
  'completed',
  'no_show',
  'cancelled',
  'transferred',
  'abandoned',
] as const;
export type TokenStatus = (typeof TOKEN_STATUS_ENUM)[number];

export const APPOINTMENT_STATUS_ENUM = [
  'booked',
  'checked_in',
  'cancelled',
  'rescheduled',
  'completed',
  'no_show',
  'expired',
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUS_ENUM)[number];

export const TOKEN_SOURCE_ENUM = ['walk_in', 'appointment', 'transfer'] as const;
export type TokenSource = (typeof TOKEN_SOURCE_ENUM)[number];

export const ORDERING_MODE_ENUM = ['fifo', 'appointment_priority', 'weighted_priority'] as const;
export type OrderingMode = (typeof ORDERING_MODE_ENUM)[number];

export const DST_AMBIGUOUS_POLICY_ENUM = [
  'first_occurrence_only',
  'exclude_ambiguous',
] as const;
export type DstAmbiguousPolicy = (typeof DST_AMBIGUOUS_POLICY_ENUM)[number];

export const COUNTER_STATUS_ENUM = ['closed', 'open', 'paused'] as const;
export type CounterStatus = (typeof COUNTER_STATUS_ENUM)[number];

export const QUEUE_SESSION_STATUS_ENUM = ['open', 'paused', 'closed'] as const;
export type QueueSessionStatus = (typeof QUEUE_SESSION_STATUS_ENUM)[number];

export const ORG_STATUS_ENUM = ['active', 'suspended', 'archived'] as const;
export type OrgStatus = (typeof ORG_STATUS_ENUM)[number];

export const BRANCH_STATUS_ENUM = ['active', 'inactive', 'maintenance'] as const;
export type BranchStatus = (typeof BRANCH_STATUS_ENUM)[number];

export const MEMBERSHIP_STATUS_ENUM = ['active', 'revoked'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUS_ENUM)[number];

export const USER_STATUS_ENUM = ['active', 'disabled'] as const;
export type UserStatus = (typeof USER_STATUS_ENUM)[number];

export const NOTIFICATION_CHANNEL_ENUM = ['in_app', 'email'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNEL_ENUM)[number];

export const NOTIFICATION_STATUS_ENUM = ['pending', 'sent', 'read', 'failed'] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUS_ENUM)[number];

export const OUTBOX_STATUS_ENUM = ['pending', 'processing', 'published', 'failed'] as const;
export type OutboxStatus = (typeof OUTBOX_STATUS_ENUM)[number];

export const SSE_EVENT_TYPES = [
  'queue.token_created',
  'queue.token_called',
  'queue.token_serving',
  'queue.token_completed',
  'queue.queue_reordered',
  'queue.counter_status_changed',
  'queue.snapshot',
] as const;
export type SseEventType = (typeof SSE_EVENT_TYPES)[number];

export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_CURSOR: 'INVALID_CURSOR',
  INVALID_TIMEZONE: 'INVALID_TIMEZONE',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  REFRESH_REUSED: 'REFRESH_REUSED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  FORBIDDEN: 'FORBIDDEN',
  ROLE_REQUIRED: 'ROLE_REQUIRED',
  CSRF_ORIGIN_MISMATCH: 'CSRF_ORIGIN_MISMATCH',
  PUBLIC_WALK_IN_DISABLED: 'PUBLIC_WALK_IN_DISABLED',
  NOT_FOUND: 'NOT_FOUND',
  EMAIL_EXISTS: 'EMAIL_EXISTS',
  INVITATION_INVALID: 'INVITATION_INVALID',
  INVITATION_EXPIRED: 'INVITATION_EXPIRED',
  INVITATION_ALREADY_ACCEPTED: 'INVITATION_ALREADY_ACCEPTED',
  SLOT_FULL: 'SLOT_FULL',
  INVALID_TRANSITION: 'INVALID_TRANSITION',
  QUEUE_FULL: 'QUEUE_FULL',
  QUEUE_CLOSED: 'QUEUE_CLOSED',
  DAILY_CAPACITY_REACHED: 'DAILY_CAPACITY_REACHED',
  COUNTER_NOT_OPEN: 'COUNTER_NOT_OPEN',
  COUNTER_BUSY: 'COUNTER_BUSY',
  NO_SERVICES_ASSIGNED: 'NO_SERVICES_ASSIGNED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  CUTOFF_EXCEEDED: 'CUTOFF_EXCEEDED',
  GRACE_PERIOD_ACTIVE: 'GRACE_PERIOD_ACTIVE',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  REQUEUE_LIMIT_REACHED: 'REQUEUE_LIMIT_REACHED',
  RATE_LIMITED: 'RATE_LIMITED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
