import { z } from 'zod';
import {
  APPOINTMENT_STATUS_ENUM,
  BRANCH_STATUS_ENUM,
  COUNTER_STATUS_ENUM,
  DST_AMBIGUOUS_POLICY_ENUM,
  MEMBERSHIP_STATUS_ENUM,
  NOTIFICATION_CHANNEL_ENUM,
  NOTIFICATION_STATUS_ENUM,
  ORDERING_MODE_ENUM,
  ORG_STATUS_ENUM,
  ROLE_ENUM,
  SSE_EVENT_TYPES,
  TOKEN_SOURCE_ENUM,
  TOKEN_STATUS_ENUM,
} from './enums.js';

function isValidIanaTimezone(tz: string): boolean {
  if (!tz || (tz !== 'UTC' && !tz.includes('/'))) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const ianaTimezoneSchema = z
  .string()
  .min(1)
  .refine((tz) => isValidIanaTimezone(tz), {
    message: 'Invalid IANA timezone',
  });

export const uuidSchema = z.string().uuid();

export const slugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9-]+$/, 'Slug must contain lowercase letters, numbers, or hyphens only');

export const hhmmSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM 24-hour time');

export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date')
  .refine((val) => {
    const [y, m, d] = val.split('-').map(Number);
    if (!y || !m || !d) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    );
  }, 'Invalid calendar date');

// Error Envelope & Pagination
export const errorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.unknown()).default({}),
    requestId: z.string(),
  }),
});
export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

export const paginationQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const pageMetaSchema = z.object({
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

export function paginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z.object({
    data: z.array(itemSchema),
    page: pageMetaSchema,
  });
}

// Auth DTOs
export const registerRequestSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(8).max(128),
    fullName: z.string().trim().min(2).max(120),
    organisationSlug: slugSchema.optional(),
  })
  .strict();
export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254),
    password: z.string().min(1).max(128),
  })
  .strict();
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const acceptInvitationRequestSchema = z
  .object({
    token: z.string().min(16).max(256),
    fullName: z.string().trim().min(2).max(120).optional(),
    password: z.string().min(8).max(128).optional(),
  })
  .strict();
export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

export const membershipSummarySchema = z.object({
  id: uuidSchema,
  organisationId: uuidSchema,
  organisationSlug: z.string(),
  organisationName: z.string(),
  branchId: uuidSchema.nullable(),
  role: z.enum(ROLE_ENUM),
  status: z.enum(MEMBERSHIP_STATUS_ENUM),
});
export type MembershipSummary = z.infer<typeof membershipSummarySchema>;

export const authUserSchema = z.object({
  id: uuidSchema,
  email: z.string().email(),
  fullName: z.string(),
  isPlatformAdmin: z.boolean(),
});
export type AuthUser = z.infer<typeof authUserSchema>;

export const authResponseSchema = z.object({
  accessToken: z.string(),
  user: authUserSchema,
  memberships: z.array(membershipSummarySchema),
});
export type AuthResponse = z.infer<typeof authResponseSchema>;

export const meResponseSchema = z.object({
  user: authUserSchema,
  memberships: z.array(membershipSummarySchema),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

// Organisations, Branches, Services, Counters
export const createOrganisationSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    slug: slugSchema,
    timezone: ianaTimezoneSchema.default('UTC'),
  })
  .strict();

export const updateOrganisationSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    timezone: ianaTimezoneSchema.optional(),
    status: z.enum(ORG_STATUS_ENUM).optional(),
  })
  .strict();

export const createBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    slug: slugSchema,
    address: z.string().trim().max(300).nullable().optional(),
    timezone: ianaTimezoneSchema,
  })
  .strict();

export const updateBranchSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    address: z.string().trim().max(300).nullable().optional(),
    timezone: ianaTimezoneSchema.optional(),
    status: z.enum(BRANCH_STATUS_ENUM).optional(),
  })
  .strict();

export const createServiceSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,12}$/),
    tokenPrefix: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,4}$/),
    averageDurationMinutes: z.number().int().min(1).max(480),
    slotDurationMinutes: z.number().int().min(5).max(480),
    slotCapacity: z.number().int().min(1).max(100).default(1),
    capacityPerDay: z.number().int().min(1).max(10000).nullable().optional(),
    priorityConfigJson: z.record(z.unknown()).default({}),
  })
  .strict();

export const updateServiceSchema = createServiceSchema.partial().extend({
  active: z.boolean().optional(),
});

export const createCounterSchema = z
  .object({
    branchId: uuidSchema,
    name: z.string().trim().min(1).max(80),
    counterNumber: z.number().int().min(1).max(999),
    serviceIds: z.array(uuidSchema).default([]),
  })
  .strict();

export const updateCounterSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    status: z.enum(COUNTER_STATUS_ENUM).optional(),
    active: z.boolean().optional(),
    assignedUserId: uuidSchema.nullable().optional(),
    serviceIds: z.array(uuidSchema).optional(),
  })
  .strict();

// Operating Hours, Holidays, Queue Policies
export const breakPeriodSchema = z
  .object({
    start: hhmmSchema,
    end: hhmmSchema,
  })
  .strict()
  .refine((b) => b.end > b.start, { message: 'Break end must be after start' });

export const operatingHourEntrySchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    isClosed: z.boolean(),
    opensAt: hhmmSchema.nullable().optional(),
    closesAt: hhmmSchema.nullable().optional(),
    breakPeriods: z.array(breakPeriodSchema).default([]),
  })
  .strict()
  .refine(
    (entry) => entry.isClosed || (entry.opensAt != null && entry.closesAt != null && entry.closesAt > entry.opensAt),
    { message: 'Open days require opensAt and closesAt with closesAt > opensAt' },
  );

export const putOperatingHoursSchema = z
  .object({
    hours: z.array(operatingHourEntrySchema).min(1).max(7),
  })
  .strict();

export const createHolidaySchema = z
  .object({
    branchId: uuidSchema.nullable().optional(),
    holidayDate: isoDateSchema,
    name: z.string().trim().min(2).max(120),
    isFullDay: z.boolean().default(true),
    closedFrom: hhmmSchema.nullable().optional(),
    closedUntil: hhmmSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (h) => h.isFullDay || (h.closedFrom != null && h.closedUntil != null && h.closedUntil > h.closedFrom),
    { message: 'Partial-day holidays require closedFrom and closedUntil' },
  );

export const updateQueuePolicySchema = z
  .object({
    orderingMode: z.enum(ORDERING_MODE_ENUM).optional(),
    appointmentPriorityBoost: z.number().int().min(0).max(500).optional(),
    accessibilityPriorityBoost: z.number().int().min(0).max(500).optional(),
    maxQueueCapacity: z.number().int().min(1).nullable().optional(),
    allowPublicWalkIn: z.boolean().optional(),
    allowRequeueOnNotReady: z.boolean().optional(),
    maxRequeueCount: z.number().int().min(0).max(10).optional(),
    noShowGraceSeconds: z.number().int().min(0).max(3600).optional(),
    checkinEarlyMinutes: z.number().int().min(0).max(240).optional(),
    checkinLateGraceMinutes: z.number().int().min(0).max(240).optional(),
    cancelCutoffMinutes: z.number().int().min(0).max(1440).optional(),
    rescheduleCutoffMinutes: z.number().int().min(0).max(1440).optional(),
    dstAmbiguousPolicy: z.enum(DST_AMBIGUOUS_POLICY_ENUM).optional(),
    transferPolicyJson: z
      .object({
        allowCrossService: z.boolean(),
        preservePriority: z.boolean(),
      })
      .strict()
      .optional(),
    slaTargetWaitMinutes: z.number().int().min(1).max(480).optional(),
  })
  .strict();

// Availability, Appointments, Walk-Ins, Check-in, Call-Next, Transfer
export const availabilityQuerySchema = z.object({
  branchId: uuidSchema,
  serviceId: uuidSchema,
  date: isoDateSchema,
});

export const availabilitySlotSchema = z.object({
  slotStartUtc: z.string().datetime(),
  slotEndUtc: z.string().datetime(),
  slotStartLocal: z.string(),
  utcOffset: z.string(),
  dstAdjusted: z.boolean(),
  capacity: z.number().int().min(1),
  remaining: z.number().int().min(0),
  available: z.boolean(),
});

export const customerInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    phoneOrEmail: z.string().trim().min(3).max(254).optional(),
    accessibilityFlags: z.record(z.boolean()).default({}),
  })
  .strict();

export const createAppointmentSchema = z
  .object({
    branchId: uuidSchema,
    serviceId: uuidSchema,
    slotStartUtc: z.string().datetime(),
    customer: customerInputSchema,
  })
  .strict();

export const cancelAppointmentSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

export const rescheduleAppointmentSchema = z
  .object({
    newSlotStartUtc: z.string().datetime(),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

export const createWalkInSchema = z
  .object({
    branchId: uuidSchema,
    serviceId: uuidSchema,
    customer: customerInputSchema,
  })
  .strict();

export const checkInSchema = z
  .object({
    appointmentId: uuidSchema.optional(),
    confirmationCode: z.string().trim().min(4).max(32).optional(),
  })
  .strict()
  .refine((v) => v.appointmentId != null || v.confirmationCode != null, {
    message: 'appointmentId or confirmationCode is required',
  });

export const callNextResponseSchema = z.object({
  token: z
    .object({
      id: uuidSchema,
      displayCode: z.string(),
      serviceCode: z.string(),
      source: z.enum(TOKEN_SOURCE_ENUM),
      status: z.enum(TOKEN_STATUS_ENUM),
      counterId: uuidSchema,
      counterName: z.string(),
      calledAt: z.string().datetime(),
      version: z.number().int().min(1),
    })
    .nullable(),
  reason: z.string().optional(),
  selection: z
    .object({
      tokenId: uuidSchema,
      reason: z.string(),
      ruleVersion: z.number().int(),
      factors: z.object({
        orderingMode: z.enum(ORDERING_MODE_ENUM),
        basePriority: z.number().int(),
        appointmentBoost: z.number().int(),
        accessibilityBoost: z.number().int(),
        staffOverrideBoost: z.number().int(),
        computedPriority: z.number().int(),
        preferredCounterMatched: z.boolean(),
        waitingSeconds: z.number().int().min(0),
        tieBreaker: z.string(),
      }),
    })
    .optional(),
});

export const transferTokenSchema = z
  .object({
    targetServiceId: uuidSchema,
    targetCounterId: uuidSchema.nullable().optional(),
    reason: z.string().trim().min(2).max(300),
  })
  .strict();

// Public Status (Strictly Zero-PII Allowlist!)
export const publicTokenStatusSchema = z
  .object({
    displayCode: z.string(),
    serviceName: z.string(),
    branchName: z.string(),
    status: z.enum(TOKEN_STATUS_ENUM),
    positionAhead: z.number().int().min(0),
    estimatedWaitMinutes: z.number().int().min(0).nullable(),
    isEstimate: z.literal(true),
    estimateReason: z.enum(['configured_average', 'rolling_average', 'no_active_counters']),
    activeCounters: z.number().int().min(0),
    counterName: z.string().nullable(),
    queueSessionId: uuidSchema,
    lastEventId: z.string(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type PublicTokenStatus = z.infer<typeof publicTokenStatusSchema>;

export const publicDisplayBoardSchema = z
  .object({
    branchId: uuidSchema,
    branchName: z.string(),
    updatedAt: z.string().datetime(),
    nowServing: z.array(
      z.object({
        displayCode: z.string(),
        counterName: z.string(),
        serviceName: z.string(),
      }),
    ),
    nowCalling: z.array(
      z.object({
        displayCode: z.string(),
        counterName: z.string(),
        serviceName: z.string(),
      }),
    ),
    services: z.array(
      z.object({
        serviceId: uuidSchema,
        serviceName: z.string(),
        waitingCount: z.number().int().min(0),
        activeCounters: z.number().int().min(0),
        estimatedWaitMinutes: z.number().int().min(0).nullable(),
        isEstimate: z.literal(true),
        upNext: z.array(z.string()).default([]),
      }),
    ),
    queueSessionIds: z.array(uuidSchema).default([]),
  })
  .strict();

// Analytics, Notifications, SSE Frames
export const analyticsRangeQuerySchema = z
  .object({
    branchId: uuidSchema,
    from: isoDateSchema,
    to: isoDateSchema,
  })
  .refine((q) => q.from <= q.to, {
    message: '`from` date must be on or before `to` date',
    path: ['to'],
  })
  .refine(
    (q) => {
      const fromMs = Date.parse(`${q.from}T00:00:00Z`);
      const toMs = Date.parse(`${q.to}T00:00:00Z`);
      return (toMs - fromMs) / 86_400_000 <= 92;
    },
    {
      message: 'Analytics date range cannot exceed 92 days',
      path: ['to'],
    },
  );

export const waitTimeAnalyticsSchema = z.object({
  branchId: uuidSchema,
  from: isoDateSchema,
  to: isoDateSchema,
  averageWaitMinutes: z.number().nullable(),
  averageServiceMinutes: z.number().nullable(),
  slaComplianceRate: z.number().min(0).max(1).nullable(),
  totalServed: z.number().int().min(0),
  hourly: z.array(
    z.object({
      hour: z.string(),
      waitingCount: z.number().int().min(0),
      completedCount: z.number().int().min(0),
    }),
  ),
});

export const noShowAnalyticsSchema = z.object({
  branchId: uuidSchema,
  from: isoDateSchema,
  to: isoDateSchema,
  totalAppointments: z.number().int().min(0),
  noShowCount: z.number().int().min(0),
  noShowRate: z.number().min(0).max(1).nullable(),
  appointmentUtilisationRate: z.number().min(0).max(1).nullable(),
  counterThroughput: z.array(
    z.object({
      counterId: uuidSchema,
      counterName: z.string(),
      servedCount: z.number().int().min(0),
    }),
  ),
});

export const notificationSchema = z.object({
  id: uuidSchema,
  channel: z.enum(NOTIFICATION_CHANNEL_ENUM),
  templateKey: z.string(),
  subject: z.string(),
  body: z.string(),
  status: z.enum(NOTIFICATION_STATUS_ENUM),
  sentAt: z.string().datetime().nullable(),
  readAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
});

export const sseFramePayloadSchema = z
  .object({
    eventType: z.enum(SSE_EVENT_TYPES),
    queueSessionId: uuidSchema,
    sequence: z.number().int().min(0),
    displayCode: z.string().optional(),
    status: z.enum(TOKEN_STATUS_ENUM).optional(),
    counterName: z.string().nullable().optional(),
    waitingCount: z.number().int().min(0).optional(),
    activeCounters: z.number().int().min(0).optional(),
    estimatedWaitMinutes: z.number().int().min(0).nullable().optional(),
    isEstimate: z.literal(true).optional(),
    reason: z.string().optional(),
    nowServing: z
      .array(z.object({ displayCode: z.string(), counterName: z.string() }))
      .optional(),
    nowCalling: z
      .array(z.object({ displayCode: z.string(), counterName: z.string() }))
      .optional(),
    occurredAt: z.string().datetime().optional(),
  })
  .strict();
export type SseFramePayload = z.infer<typeof sseFramePayloadSchema>;

export const appointmentSummarySchema = z.object({
  id: uuidSchema,
  branchId: uuidSchema,
  branchName: z.string().optional(),
  branchTimezone: z.string().optional(),
  serviceId: uuidSchema,
  serviceName: z.string().optional(),
  slotStartUtc: z.string().datetime(),
  slotEndUtc: z.string().datetime(),
  slotUtcOffset: z.string(),
  businessDate: isoDateSchema,
  status: z.enum(APPOINTMENT_STATUS_ENUM),
  confirmationCode: z.string(),
  queueSessionId: uuidSchema.nullable().optional(),
});

export const overrideSlotBucketSchema = z
  .object({
    branchId: uuidSchema,
    serviceId: uuidSchema,
    slotStartUtc: z.string().datetime(),
    capacity: z.number().int().min(1).max(500),
  })
  .strict();
