import {
  ERROR_CODES,
  type ActorRole,
  type DstAmbiguousPolicy,
  type OrderingMode,
  type PublicTokenStatus,
  type SseFramePayload,
  type TokenSource,
  type TokenStatus,
  validateAppointmentTransition,
  validateTokenTransition,
} from '@queueos/contracts';
import { and, asc, desc, eq, inArray, isNull, or, gt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  appointments,
  branches,
  counterServices,
  counters,
  customers,
  holidays,
  operatingHours,
  outboxEvents,
  queueEvents,
  queuePolicies,
  queueSessions,
  services,
  slotBuckets,
  sseEvents,
  tokens,
} from '../db/schema/index.js';
import { assertTransitionOk } from './auth-helpers.js';
import {
  computeBusinessDate,
  computePublicTokenExpiry,
  generateDstSafeSlots,
  getWeekdayForIsoDate,
} from './dst-slots.js';
import { AppError } from './errors.js';
import { withIdempotency, type DbTx, type IdempotentExecutionResult } from './idempotency.js';
import {
  generateConfirmationCode,
  generatePublicToken,
  hashPublicToken,
} from './public-token.js';
import type { EmittedSseEvent } from './sse-publish.js';

export interface ResolvedPolicy {
  id: string;
  ruleVersion: number;
  orderingMode: OrderingMode;
  appointmentPriorityBoost: number;
  accessibilityPriorityBoost: number;
  maxQueueCapacity: number | null;
  allowPublicWalkIn: boolean;
  allowRequeueOnNotReady: boolean;
  maxRequeueCount: number;
  noShowGraceSeconds: number;
  checkinEarlyMinutes: number;
  checkinLateGraceMinutes: number;
  cancelCutoffMinutes: number;
  rescheduleCutoffMinutes: number;
  dstAmbiguousPolicy: DstAmbiguousPolicy;
  transferPolicyJson: { allowCrossService: boolean; preservePriority: boolean };
  slaTargetWaitMinutes: number;
}

const DEFAULT_POLICY: ResolvedPolicy = {
  id: '00000000-0000-0000-0000-000000000000',
  ruleVersion: 1,
  orderingMode: 'appointment_priority',
  appointmentPriorityBoost: 20,
  accessibilityPriorityBoost: 30,
  maxQueueCapacity: null,
  allowPublicWalkIn: false,
  allowRequeueOnNotReady: true,
  maxRequeueCount: 1,
  noShowGraceSeconds: 180,
  checkinEarlyMinutes: 30,
  checkinLateGraceMinutes: 15,
  cancelCutoffMinutes: 60,
  rescheduleCutoffMinutes: 60,
  dstAmbiguousPolicy: 'first_occurrence_only',
  transferPolicyJson: { allowCrossService: true, preservePriority: true },
  slaTargetWaitMinutes: 20,
};

export function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof e.code === 'string') return e.code;
  if (e.cause && typeof e.cause.code === 'string') return e.cause.code;
  return undefined;
}

export function computeEstimatedWait(params: {
  eligibleAhead: number;
  avgDurationMinutes: number;
  activeCounters: number;
  status?: TokenStatus;
}): {
  estimatedWaitMinutes: number | null;
  isEstimate: true;
  estimateReason: PublicTokenStatus['estimateReason'];
} {
  if (params.status === 'called' || params.status === 'serving') {
    return {
      estimatedWaitMinutes: 0,
      isEstimate: true,
      estimateReason: params.activeCounters <= 0 ? 'no_active_counters' : 'configured_average',
    };
  }
  if (params.activeCounters <= 0) {
    return {
      estimatedWaitMinutes: null,
      isEstimate: true,
      estimateReason: 'no_active_counters',
    };
  }
  return {
    estimatedWaitMinutes: Math.ceil(
      (Math.max(0, params.eligibleAhead) * params.avgDurationMinutes) / params.activeCounters,
    ),
    isEstimate: true,
    estimateReason: 'configured_average',
  };
}

export function hasAccessibilityFlag(flags: Record<string, boolean> | undefined): boolean {
  if (!flags) return false;
  return Object.values(flags).some((v) => v === true);
}

export function computeTokenPriority(params: {
  orderingMode: OrderingMode;
  source: TokenSource;
  accessibilityFlags?: Record<string, boolean>;
  policy: Pick<ResolvedPolicy, 'appointmentPriorityBoost' | 'accessibilityPriorityBoost'>;
  staffOverrideBoost?: number;
}): {
  priority: number;
  priorityReason: string;
  appointmentBoost: number;
  accessibilityBoost: number;
  staffOverrideBoost: number;
} {
  const override = params.staffOverrideBoost ?? 0;
  if (params.orderingMode === 'fifo') {
    return {
      priority: override,
      priorityReason: override > 0 ? 'staff_override' : 'fifo',
      appointmentBoost: 0,
      accessibilityBoost: 0,
      staffOverrideBoost: override,
    };
  }
  const appointmentBoost =
    params.source === 'appointment' ? params.policy.appointmentPriorityBoost : 0;
  const accessibilityBoost = hasAccessibilityFlag(params.accessibilityFlags)
    ? params.policy.accessibilityPriorityBoost
    : 0;

  let priorityReason = 'fifo';
  if (override > 0) priorityReason = 'staff_override';
  else if (accessibilityBoost > 0) priorityReason = 'accessibility';
  else if (appointmentBoost > 0) priorityReason = 'appointment';

  return {
    priority: appointmentBoost + accessibilityBoost + override,
    priorityReason,
    appointmentBoost,
    accessibilityBoost,
    staffOverrideBoost: override,
  };
}

export interface SelectionExplanation {
  tokenId: string;
  displayCode: string;
  reason: string;
  ruleVersion: number;
  factors: {
    orderingMode: OrderingMode;
    basePriority: number;
    appointmentBoost: number;
    accessibilityBoost: number;
    staffOverrideBoost: number;
    computedPriority: number;
    preferredCounterMatched: boolean;
    waitingSeconds: number;
    tieBreaker: 'created_at_asc_id_asc';
  };
}

/**
 * Builds deterministic call-next explanation payload for auditability.
 */
export function buildSelectionExplanation(params: {
  tokenId: string;
  displayCode: string;
  source: TokenSource;
  storedPriority: number;
  priorityReason: string;
  preferredCounterId: string | null;
  counterId: string;
  createdAt: Date;
  now: Date;
  policy: ResolvedPolicy;
}): SelectionExplanation {
  const preferredCounterMatched = params.preferredCounterId === params.counterId;
  const waitingSeconds = Math.max(0, Math.floor((params.now.getTime() - params.createdAt.getTime()) / 1000));
  const appointmentBoost =
    params.policy.orderingMode !== 'fifo' && params.source === 'appointment'
      ? params.policy.appointmentPriorityBoost
      : 0;
  const accessibilityBoost =
    params.policy.orderingMode !== 'fifo' && params.priorityReason === 'accessibility'
      ? params.policy.accessibilityPriorityBoost
      : 0;
  const agingBoost =
    params.policy.orderingMode === 'weighted_priority'
      ? Math.min(25, Math.floor(waitingSeconds / 600) * 5)
      : 0;
  const staffOverrideBoost = Math.max(0, params.storedPriority - appointmentBoost - accessibilityBoost);
  const computedPriority = params.storedPriority + agingBoost;

  let reason = 'fifo';
  if (params.policy.orderingMode !== 'fifo') {
    if (preferredCounterMatched) reason = 'preferred_counter_then_priority';
    else if (staffOverrideBoost > 0) reason = 'staff_override_then_fifo';
    else if (accessibilityBoost > 0) reason = 'accessibility_priority_then_fifo';
    else if (appointmentBoost > 0) reason = 'appointment_priority_then_fifo';
  }

  return {
    tokenId: params.tokenId,
    displayCode: params.displayCode,
    reason,
    ruleVersion: params.policy.ruleVersion,
    factors: {
      orderingMode: params.policy.orderingMode,
      basePriority: 0,
      appointmentBoost,
      accessibilityBoost,
      staffOverrideBoost,
      computedPriority,
      preferredCounterMatched,
      waitingSeconds,
      tieBreaker: 'created_at_asc_id_asc',
    },
  };
}

export async function resolveQueuePolicy(
  tx: DbTx | Database,
  branchId: string,
  serviceId: string | null,
): Promise<ResolvedPolicy> {
  const rows = await tx
    .select()
    .from(queuePolicies)
    .where(
      and(
        eq(queuePolicies.branchId, branchId),
        eq(queuePolicies.active, true),
        serviceId
          ? or(eq(queuePolicies.serviceId, serviceId), isNull(queuePolicies.serviceId))
          : isNull(queuePolicies.serviceId),
      ),
    );

  const specific = serviceId ? rows.find((r) => r.serviceId === serviceId) : undefined;
  const fallback = rows.find((r) => r.serviceId === null);
  const chosen = specific ?? fallback;
  if (!chosen) return DEFAULT_POLICY;

  return {
    id: chosen.id,
    ruleVersion: chosen.ruleVersion,
    orderingMode: chosen.orderingMode as OrderingMode,
    appointmentPriorityBoost: chosen.appointmentPriorityBoost,
    accessibilityPriorityBoost: chosen.accessibilityPriorityBoost,
    maxQueueCapacity: chosen.maxQueueCapacity,
    allowPublicWalkIn: chosen.allowPublicWalkIn,
    allowRequeueOnNotReady: chosen.allowRequeueOnNotReady,
    maxRequeueCount: chosen.maxRequeueCount,
    noShowGraceSeconds: chosen.noShowGraceSeconds,
    checkinEarlyMinutes: chosen.checkinEarlyMinutes,
    checkinLateGraceMinutes: chosen.checkinLateGraceMinutes,
    cancelCutoffMinutes: chosen.cancelCutoffMinutes,
    rescheduleCutoffMinutes: chosen.rescheduleCutoffMinutes,
    dstAmbiguousPolicy: chosen.dstAmbiguousPolicy as DstAmbiguousPolicy,
    transferPolicyJson: chosen.transferPolicyJson,
    slaTargetWaitMinutes: chosen.slaTargetWaitMinutes,
  };
}

async function countActiveCountersForService(
  tx: DbTx | Database,
  branchId: string,
  serviceId: string,
): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(counters)
    .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
    .where(
      and(
        eq(counters.branchId, branchId),
        eq(counters.status, 'open'),
        eq(counters.active, true),
        isNull(counters.deletedAt),
        eq(counterServices.serviceId, serviceId),
      ),
    );
  return row?.count ?? 0;
}

async function countWaitingInSession(tx: DbTx | Database, queueSessionId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(tokens)
    .where(and(eq(tokens.queueSessionId, queueSessionId), eq(tokens.status, 'waiting')));
  return row?.count ?? 0;
}

export async function countTokensAhead(
  tx: DbTx | Database,
  params: {
    queueSessionId: string;
    priority: number;
    createdAt: Date;
    tokenId: string;
    orderingMode?: OrderingMode;
    now?: Date;
  },
): Promise<number> {
  const now = params.now ?? new Date();
  if (params.orderingMode === 'weighted_priority') {
    const waitSec = Math.max(0, Math.floor((now.getTime() - params.createdAt.getTime()) / 1000));
    const selfEffective = params.priority + Math.min(25, Math.floor(waitSec / 600) * 5);
    const effectiveExpr = sql<number>`(${tokens.priority} + LEAST(25, FLOOR(GREATEST(0, EXTRACT(EPOCH FROM (${now.toISOString()}::timestamptz - ${tokens.createdAt}))) / 600) * 5))`;
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(tokens)
      .where(
        and(
          eq(tokens.queueSessionId, params.queueSessionId),
          eq(tokens.status, 'waiting'),
          or(
            sql`${effectiveExpr} > ${selfEffective}`,
            and(
              sql`${effectiveExpr} = ${selfEffective}`,
              sql`${tokens.createdAt} < ${params.createdAt}`,
            ),
            and(
              sql`${effectiveExpr} = ${selfEffective}`,
              eq(tokens.createdAt, params.createdAt),
              sql`${tokens.id} < ${params.tokenId}`,
            ),
          ),
        ),
      );
    return row?.count ?? 0;
  }

  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(tokens)
    .where(
      and(
        eq(tokens.queueSessionId, params.queueSessionId),
        eq(tokens.status, 'waiting'),
        or(
          gt(tokens.priority, params.priority),
          and(eq(tokens.priority, params.priority), sql`${tokens.createdAt} < ${params.createdAt}`),
          and(
            eq(tokens.priority, params.priority),
            eq(tokens.createdAt, params.createdAt),
            sql`${tokens.id} < ${params.tokenId}`,
          ),
        ),
      ),
    );
  return row?.count ?? 0;
}

async function resolveOrCreateCustomer(
  tx: DbTx,
  params: {
    organisationId: string;
    userId: string | null;
    name: string;
    phoneOrEmail?: string;
    accessibilityFlags?: Record<string, boolean>;
  },
): Promise<string> {
  const contact = params.phoneOrEmail?.trim() || null;

  if (params.userId) {
    const [existing] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(
        and(
          eq(customers.organisationId, params.organisationId),
          eq(customers.userId, params.userId),
          isNull(customers.deletedAt),
        ),
      )
      .limit(1);

    if (existing) {
      await tx
        .update(customers)
        .set({
          name: params.name,
          ...(contact ? { phoneOrEmail: contact } : {}),
          ...(params.accessibilityFlags ? { accessibilityFlagsJson: params.accessibilityFlags } : {}),
          updatedAt: new Date(),
        })
        .where(eq(customers.id, existing.id));
      return existing.id;
    }
  } else if (contact) {
    const [existingVisitor] = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(
        and(
          eq(customers.organisationId, params.organisationId),
          isNull(customers.userId),
          eq(customers.phoneOrEmail, contact),
          isNull(customers.deletedAt),
        ),
      )
      .limit(1);

    if (existingVisitor) {
      await tx
        .update(customers)
        .set({
          name: params.name,
          ...(params.accessibilityFlags ? { accessibilityFlagsJson: params.accessibilityFlags } : {}),
          updatedAt: new Date(),
        })
        .where(eq(customers.id, existingVisitor.id));
      return existingVisitor.id;
    }
  }

  const [created] = await tx
    .insert(customers)
    .values({
      organisationId: params.organisationId,
      userId: params.userId,
      name: params.name,
      phoneOrEmail: contact,
      accessibilityFlagsJson: params.accessibilityFlags ?? {},
    })
    .returning({ id: customers.id });

  return created!.id;
}

export async function validateAndResolveBookableSlot(
  tx: DbTx | Database,
  params: {
    branchId: string;
    organisationId: string;
    branchTimezone: string;
    serviceId: string;
    slotDurationMinutes: number;
    slotCapacity: number;
    capacityPerDay: number | null;
    slotStartIso: string;
    dstAmbiguousPolicy: DstAmbiguousPolicy;
    excludeAppointmentId?: string;
    now: Date;
  },
): Promise<{
  slotStart: Date;
  slotEnd: Date;
  slotUtcOffset: string;
  slotStartLocal: string;
  businessDate: string;
}> {
  const slotStartDate = new Date(params.slotStartIso);
  if (Number.isNaN(slotStartDate.getTime())) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid slotStartUtc timestamp');
  }
  if (slotStartDate.getTime() <= params.now.getTime()) {
    throw new AppError(409, ERROR_CODES.CUTOFF_EXCEEDED, 'Cannot book a slot in the past');
  }

  const businessDate = computeBusinessDate(slotStartDate, params.branchTimezone);
  const weekday = getWeekdayForIsoDate(businessDate);

  const [hoursRow] = await tx
    .select()
    .from(operatingHours)
    .where(and(eq(operatingHours.branchId, params.branchId), eq(operatingHours.weekday, weekday)))
    .limit(1);

  const holidayRows = await tx
    .select()
    .from(holidays)
    .where(
      and(
        eq(holidays.organisationId, params.organisationId),
        eq(holidays.holidayDate, businessDate),
        or(eq(holidays.branchId, params.branchId), isNull(holidays.branchId)),
      ),
    );

  const generated = generateDstSafeSlots({
    date: businessDate,
    timeZone: params.branchTimezone,
    slotDurationMinutes: params.slotDurationMinutes,
    operatingHours: hoursRow
      ? {
          isClosed: hoursRow.isClosed,
          opensAt: hoursRow.opensAt,
          closesAt: hoursRow.closesAt,
          breakPeriods: hoursRow.breakPeriodsJson,
        }
      : null,
    holidays: holidayRows.map((h) => ({
      isFullDay: h.isFullDay,
      closedFrom: h.closedFrom,
      closedUntil: h.closedUntil,
    })),
    dstAmbiguousPolicy: params.dstAmbiguousPolicy,
    now: params.now,
    filterPast: true,
  });

  const targetMs = slotStartDate.getTime();
  const matched = generated.find((s) => Date.parse(s.slotStartUtc) === targetMs);
  if (!matched) {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Requested slotStartUtc is outside branch operating hours or invalid on DST calendar',
      { businessDate, slotStartUtc: params.slotStartIso },
    );
  }

  if (params.capacityPerDay !== null) {
    const capacityLockKey = `${params.branchId}:${params.serviceId}:${businessDate}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${capacityLockKey}))`);

    const [dayCount] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(appointments)
      .where(
        and(
          eq(appointments.branchId, params.branchId),
          eq(appointments.serviceId, params.serviceId),
          eq(appointments.businessDate, businessDate),
          inArray(appointments.status, ['booked', 'checked_in', 'completed']),
          ...(params.excludeAppointmentId
            ? [sql`${appointments.id} <> ${params.excludeAppointmentId}`]
            : []),
        ),
      );
    if ((dayCount?.count ?? 0) >= params.capacityPerDay) {
      throw new AppError(
        409,
        ERROR_CODES.DAILY_CAPACITY_REACHED,
        'Daily appointment capacity reached for this service',
      );
    }
  }

  return {
    slotStart: new Date(matched.slotStartUtc),
    slotEnd: new Date(matched.slotEndUtc),
    slotUtcOffset: matched.utcOffset,
    slotStartLocal: `${businessDate} ${matched.slotStartLocal.slice(11, 16)} (${matched.utcOffset})`,
    businessDate,
  };
}

async function lockAndGetLazySession(
  tx: DbTx,
  params: {
    organisationId: string;
    branchId: string;
    serviceId: string;
    businessDate: string;
    ruleVersion: number;
  },
) {
  await tx
    .insert(queueSessions)
    .values({
      organisationId: params.organisationId,
      branchId: params.branchId,
      serviceId: params.serviceId,
      businessDate: params.businessDate,
      status: 'open',
      ruleVersion: params.ruleVersion,
    })
    .onConflictDoNothing();

  const [session] = await tx
    .select()
    .from(queueSessions)
    .where(
      and(
        eq(queueSessions.branchId, params.branchId),
        eq(queueSessions.serviceId, params.serviceId),
        eq(queueSessions.businessDate, params.businessDate),
      ),
    )
    .for('update')
    .limit(1);

  if (!session) {
    throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Unable to lock queue session');
  }
  return session;
}

async function appendSseEvent(
  tx: DbTx,
  params: {
    organisationId: string;
    branchId: string;
    queueSessionId: string;
    queueSequence: number;
    eventType: SseFramePayload['eventType'];
    payload: Omit<SseFramePayload, 'eventType' | 'queueSessionId' | 'sequence'>;
  },
): Promise<EmittedSseEvent> {
  const fullPayload: SseFramePayload = {
    eventType: params.eventType,
    queueSessionId: params.queueSessionId,
    sequence: params.queueSequence,
    ...params.payload,
  };

  await tx.insert(sseEvents).values({
    organisationId: params.organisationId,
    branchId: params.branchId,
    queueSessionId: params.queueSessionId,
    queueSequence: params.queueSequence,
    eventType: params.eventType,
    payloadJson: fullPayload,
  });

  return {
    queueSessionId: params.queueSessionId,
    queueSequence: params.queueSequence,
    eventType: params.eventType,
    payload: fullPayload,
  };
}

/**
 * Books an appointment atomically using slot_buckets FOR UPDATE + GiST overlap guard.
 */
export async function bookAppointmentTx(
  db: Database,
  params: {
    scopeKey: string;
    method: string;
    path: string;
    idempotencyKey: string;
    rawBody: unknown;
    organisationScopeId: string | null;
    actorUserId: string | null;
    customerUserId?: string | null;
    branchId: string;
    serviceId: string;
    slotStartUtc: string;
    customer: {
      name: string;
      phoneOrEmail?: string;
      accessibilityFlags: Record<string, boolean>;
    };
    webOrigin: string;
    publicTokenSecret: string;
    now?: Date;
  },
): Promise<IdempotentExecutionResult<Record<string, unknown>>> {
  const now = params.now ?? new Date();

  return withIdempotency(
    db,
    {
      scopeKey: params.scopeKey,
      method: params.method,
      path: params.path,
      idempotencyKey: params.idempotencyKey,
      rawBody: params.rawBody,
    },
    async (tx) => {
      const [branch] = await tx
        .select()
        .from(branches)
        .where(and(eq(branches.id, params.branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch || branch.status !== 'active') {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      if (params.organisationScopeId && branch.organisationId !== params.organisationScopeId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      const [service] = await tx
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, params.serviceId),
            eq(services.organisationId, branch.organisationId),
            isNull(services.deletedAt),
          ),
        )
        .limit(1);

      if (!service || !service.active) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
      }

      const policy = await resolveQueuePolicy(tx, branch.id, service.id);
      const slot = await validateAndResolveBookableSlot(tx, {
        branchId: branch.id,
        organisationId: branch.organisationId,
        branchTimezone: branch.timezone,
        serviceId: service.id,
        slotDurationMinutes: service.slotDurationMinutes,
        slotCapacity: service.slotCapacity,
        capacityPerDay: service.capacityPerDay,
        slotStartIso: params.slotStartUtc,
        dstAmbiguousPolicy: policy.dstAmbiguousPolicy,
        now,
      });

      // Canonical lock order: slot_buckets FOR UPDATE before appointments
      await tx
        .insert(slotBuckets)
        .values({
          organisationId: branch.organisationId,
          branchId: branch.id,
          serviceId: service.id,
          slotStart: slot.slotStart,
          slotEnd: slot.slotEnd,
          capacity: service.slotCapacity,
          bookedCount: 0,
        })
        .onConflictDoNothing();

      const [bucket] = await tx
        .select()
        .from(slotBuckets)
        .where(
          and(
            eq(slotBuckets.branchId, branch.id),
            eq(slotBuckets.serviceId, service.id),
            eq(slotBuckets.slotStart, slot.slotStart),
          ),
        )
        .for('update')
        .limit(1);

      if (!bucket || bucket.bookedCount >= bucket.capacity) {
        throw new AppError(409, ERROR_CODES.SLOT_FULL, 'Selected appointment slot is full', {
          slotStartUtc: slot.slotStart.toISOString(),
        });
      }

      await tx
        .update(slotBuckets)
        .set({ bookedCount: bucket.bookedCount + 1, updatedAt: now })
        .where(eq(slotBuckets.id, bucket.id));

      const resolvedCustomerUserId =
        params.customerUserId !== undefined ? params.customerUserId : params.actorUserId;
      const customerId = await resolveOrCreateCustomer(tx, {
        organisationId: branch.organisationId,
        userId: resolvedCustomerUserId,
        name: params.customer.name,
        phoneOrEmail: params.customer.phoneOrEmail,
        accessibilityFlags: params.customer.accessibilityFlags,
      });

      const confirmationCode = generateConfirmationCode();
      const rawManageToken = generatePublicToken();
      const manageTokenHash = hashPublicToken(rawManageToken, params.publicTokenSecret);

      let insertedAppointmentId: string;
      try {
        const [inserted] = await tx
          .insert(appointments)
          .values({
            organisationId: branch.organisationId,
            branchId: branch.id,
            serviceId: service.id,
            customerId,
            slotBucketId: bucket.id,
            slotStart: slot.slotStart,
            slotEnd: slot.slotEnd,
            slotUtcOffset: slot.slotUtcOffset,
            businessDate: slot.businessDate,
            slotCapacitySnapshot: bucket.capacity,
            status: 'booked',
            confirmationCode,
            idempotencyKey: params.idempotencyKey,
            publicManageTokenHash: manageTokenHash,
          })
          .returning({ id: appointments.id });
        insertedAppointmentId = inserted!.id;
      } catch (err) {
        const pgCode = getPgErrorCode(err);
        if (pgCode === '23P01' || pgCode === '23505' || pgCode === '23514') {
          throw new AppError(409, ERROR_CODES.SLOT_FULL, 'Selected appointment slot is full', {
            slotStartUtc: slot.slotStart.toISOString(),
          });
        }
        throw err;
      }

      await tx.insert(outboxEvents).values({
        organisationId: branch.organisationId,
        eventType: 'appointment.booked',
        aggregateType: 'appointment',
        aggregateId: insertedAppointmentId,
        payloadJson: {
          appointmentId: insertedAppointmentId,
          branchId: branch.id,
          serviceId: service.id,
          branchName: branch.name,
          serviceName: service.name,
          customerId,
          userId: resolvedCustomerUserId,
          slotStartUtc: slot.slotStart.toISOString(),
          slotStartLocal: slot.slotStartLocal,
          confirmationCode,
          publishSse: false,
        },
      });

      const manageUrl = `${params.webOrigin.replace(/\/+$/, '')}/manage/${rawManageToken}`;
      return {
        status: 201,
        body: {
          appointmentId: insertedAppointmentId,
          status: 'booked',
          confirmationCode,
          branchTimezone: branch.timezone,
          businessDate: slot.businessDate,
          slotStartUtc: slot.slotStart.toISOString(),
          slotEndUtc: slot.slotEnd.toISOString(),
          slotUtcOffset: slot.slotUtcOffset,
          manageUrl,
        },
      };
    },
  );
}

/**
 * Cancels an appointment atomically (releases slot_bucket and any linked booked/waiting token).
 */
export async function cancelAppointmentTx(
  db: Database,
  params: {
    appointmentId?: string;
    publicManageTokenHash?: string;
    organisationScopeId?: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    reason?: string;
    now?: Date;
  },
): Promise<{
  appointmentId: string;
  status: 'cancelled';
  emittedEvents: EmittedSseEvent[];
}> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [peek] = await tx
      .select({
        id: appointments.id,
        organisationId: appointments.organisationId,
        branchId: appointments.branchId,
        serviceId: appointments.serviceId,
        slotBucketId: appointments.slotBucketId,
        customerId: appointments.customerId,
      })
      .from(appointments)
      .where(
        params.appointmentId
          ? eq(appointments.id, params.appointmentId)
          : eq(appointments.publicManageTokenHash, params.publicManageTokenHash!),
      )
      .limit(1);

    if (!peek) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    }
    if (params.organisationScopeId && peek.organisationId !== params.organisationScopeId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    }

    // Canonical lock order: slot_buckets -> appointments -> queue_sessions -> tokens
    await tx
      .select({ id: slotBuckets.id })
      .from(slotBuckets)
      .where(eq(slotBuckets.id, peek.slotBucketId))
      .for('update')
      .limit(1);

    const [appt] = await tx
      .select()
      .from(appointments)
      .where(eq(appointments.id, peek.id))
      .for('update')
      .limit(1);

    if (!appt) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    }

    let isOwner = params.actorRole !== 'customer';
    let custUserId: string | null = null;
    {
      const [cust] = await tx
        .select({ userId: customers.userId })
        .from(customers)
        .where(eq(customers.id, appt.customerId))
        .limit(1);
      custUserId = cust?.userId ?? null;
      if (params.actorRole === 'customer') {
        isOwner = Boolean(params.actorUserId && custUserId === params.actorUserId);
      }
    }

    const policy = await resolveQueuePolicy(tx, appt.branchId, appt.serviceId);
    const check = validateAppointmentTransition({
      from: appt.status as 'booked',
      to: 'cancelled',
      actorRole: params.actorRole,
      isOwner,
      slotStartMs: appt.slotStart.getTime(),
      nowMs: now.getTime(),
      policy: { cancelCutoffMinutes: policy.cancelCutoffMinutes },
    });
    assertTransitionOk(check);

    await tx
      .update(appointments)
      .set({ status: 'cancelled', version: appt.version + 1, updatedAt: now })
      .where(eq(appointments.id, appt.id));

    await tx
      .update(slotBuckets)
      .set({
        bookedCount: sql`GREATEST(0, ${slotBuckets.bookedCount} - 1)`,
        updatedAt: now,
      })
      .where(eq(slotBuckets.id, appt.slotBucketId));

    const emittedEvents: EmittedSseEvent[] = [];

    const [linkedToken] = await tx
      .select({ id: tokens.id, queueSessionId: tokens.queueSessionId })
      .from(tokens)
      .where(and(eq(tokens.appointmentId, appt.id), sql`${tokens.status} <> 'cancelled'`))
      .limit(1);

    if (linkedToken) {
      const [session] = await tx
        .select()
        .from(queueSessions)
        .where(eq(queueSessions.id, linkedToken.queueSessionId))
        .for('update')
        .limit(1);

      const [tok] = await tx
        .select()
        .from(tokens)
        .where(eq(tokens.id, linkedToken.id))
        .for('update')
        .limit(1);

      if (session && tok && (tok.status === 'booked' || tok.status === 'waiting')) {
        const nextSeq = session.lastEventSequence + 1;
        await tx
          .update(queueSessions)
          .set({ lastEventSequence: nextSeq, updatedAt: now })
          .where(eq(queueSessions.id, session.id));

        await tx
          .update(tokens)
          .set({ status: 'cancelled', version: tok.version + 1, updatedAt: now })
          .where(eq(tokens.id, tok.id));

        const [maxEvent] = await tx
          .select({ maxSeq: sql<number>`COALESCE(MAX(${queueEvents.sequence}), 0)::int` })
          .from(queueEvents)
          .where(eq(queueEvents.tokenId, tok.id));

        await tx.insert(queueEvents).values({
          organisationId: tok.organisationId,
          queueSessionId: session.id,
          tokenId: tok.id,
          eventType: 'token.cancelled',
          actorId: params.actorUserId,
          actorRole: params.actorRole,
          fromStatus: tok.status,
          toStatus: 'cancelled',
          reason: params.reason ?? 'Appointment cancelled',
          metadataJson: { displayCode: tok.displayCode },
          sequence: (maxEvent?.maxSeq ?? 0) + 1,
        });

        const waitingCount = await countWaitingInSession(tx, session.id);
        const activeCounters = await countActiveCountersForService(tx, tok.branchId, tok.serviceId);
        const [svc] = await tx
          .select({ averageDurationMinutes: services.averageDurationMinutes })
          .from(services)
          .where(eq(services.id, tok.serviceId))
          .limit(1);
        const est = computeEstimatedWait({
          eligibleAhead: waitingCount,
          avgDurationMinutes: svc?.averageDurationMinutes ?? 15,
          activeCounters,
        });

        emittedEvents.push(
          await appendSseEvent(tx, {
            organisationId: tok.organisationId,
            branchId: tok.branchId,
            queueSessionId: session.id,
            queueSequence: nextSeq,
            eventType: 'queue.queue_reordered',
            payload: {
              displayCode: tok.displayCode,
              status: 'cancelled',
              waitingCount,
              activeCounters,
              estimatedWaitMinutes: est.estimatedWaitMinutes,
              isEstimate: true,
              occurredAt: now.toISOString(),
            },
          }),
        );
      }
    }

    const [branchMeta] = await tx
      .select({ name: branches.name })
      .from(branches)
      .where(eq(branches.id, appt.branchId))
      .limit(1);
    const [serviceMeta] = await tx
      .select({ name: services.name })
      .from(services)
      .where(eq(services.id, appt.serviceId))
      .limit(1);

    await tx.insert(outboxEvents).values({
      organisationId: appt.organisationId,
      eventType: 'appointment.cancelled',
      aggregateType: 'appointment',
      aggregateId: appt.id,
      payloadJson: {
        appointmentId: appt.id,
        branchId: appt.branchId,
        serviceId: appt.serviceId,
        branchName: branchMeta?.name ?? '',
        serviceName: serviceMeta?.name ?? '',
        customerId: appt.customerId,
        userId: custUserId ?? params.actorUserId,
        confirmationCode: appt.confirmationCode,
        slotStartUtc: appt.slotStart.toISOString(),
        reason: params.reason ?? null,
        publishSse: false,
      },
    });

    return { appointmentId: appt.id, status: 'cancelled' as const, emittedEvents };
  });
}

/**
 * Reschedules an appointment atomically (releases old bucket + claims new bucket in canonical lock order).
 */
export async function rescheduleAppointmentTx(
  db: Database,
  params: {
    scopeKey: string;
    method: string;
    path: string;
    idempotencyKey: string;
    rawBody: unknown;
    appointmentId?: string;
    publicManageTokenHash?: string;
    organisationScopeId?: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    newSlotStartUtc: string;
    reason?: string;
    webOrigin: string;
    publicTokenSecret: string;
    now?: Date;
  },
): Promise<IdempotentExecutionResult<Record<string, unknown>>> {
  const now = params.now ?? new Date();

  return withIdempotency(
    db,
    {
      scopeKey: params.scopeKey,
      method: params.method,
      path: params.path,
      idempotencyKey: params.idempotencyKey,
      rawBody: params.rawBody,
    },
    async (tx) => {
      const [peek] = await tx
        .select()
        .from(appointments)
        .where(
          params.appointmentId
            ? eq(appointments.id, params.appointmentId)
            : eq(appointments.publicManageTokenHash, params.publicManageTokenHash!),
        )
        .limit(1);

      if (!peek) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }
      if (params.organisationScopeId && peek.organisationId !== params.organisationScopeId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      const [branch] = await tx
        .select()
        .from(branches)
        .where(and(eq(branches.id, peek.branchId), isNull(branches.deletedAt)))
        .limit(1);

      const [service] = await tx
        .select()
        .from(services)
        .where(and(eq(services.id, peek.serviceId), isNull(services.deletedAt)))
        .limit(1);

      if (!branch || branch.status !== 'active' || !service || !service.active) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch or service unavailable');
      }

      const policy = await resolveQueuePolicy(tx, branch.id, service.id);
      const newSlot = await validateAndResolveBookableSlot(tx, {
        branchId: branch.id,
        organisationId: branch.organisationId,
        branchTimezone: branch.timezone,
        serviceId: service.id,
        slotDurationMinutes: service.slotDurationMinutes,
        slotCapacity: service.slotCapacity,
        capacityPerDay: service.capacityPerDay,
        slotStartIso: params.newSlotStartUtc,
        dstAmbiguousPolicy: policy.dstAmbiguousPolicy,
        excludeAppointmentId: peek.id,
        now,
      });

      await tx
        .insert(slotBuckets)
        .values({
          organisationId: branch.organisationId,
          branchId: branch.id,
          serviceId: service.id,
          slotStart: newSlot.slotStart,
          slotEnd: newSlot.slotEnd,
          capacity: service.slotCapacity,
          bookedCount: 0,
        })
        .onConflictDoNothing();

      // Lock both slot_buckets in ascending id order to prevent deadlock
      const [newBucketMeta] = await tx
        .select({ id: slotBuckets.id })
        .from(slotBuckets)
        .where(
          and(
            eq(slotBuckets.branchId, branch.id),
            eq(slotBuckets.serviceId, service.id),
            eq(slotBuckets.slotStart, newSlot.slotStart),
          ),
        )
        .limit(1);

      if (!newBucketMeta) {
        throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Slot bucket creation failed');
      }

      const orderedBucketIds =
        peek.slotBucketId === newBucketMeta.id
          ? [peek.slotBucketId]
          : [peek.slotBucketId, newBucketMeta.id].sort();

      const lockedBuckets = new Map<string, typeof slotBuckets.$inferSelect>();
      for (const bId of orderedBucketIds) {
        const [b] = await tx
          .select()
          .from(slotBuckets)
          .where(eq(slotBuckets.id, bId))
          .for('update')
          .limit(1);
        if (b) lockedBuckets.set(b.id, b);
      }

      const oldBucket = lockedBuckets.get(peek.slotBucketId);
      const newBucket = lockedBuckets.get(newBucketMeta.id);
      if (!oldBucket || !newBucket) {
        throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Failed to lock slot buckets');
      }

      // Now lock old appointment row
      const [appt] = await tx
        .select()
        .from(appointments)
        .where(eq(appointments.id, peek.id))
        .for('update')
        .limit(1);

      if (!appt) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
      }

      let isOwner = params.actorRole !== 'customer';
      let custUserId: string | null = null;
      {
        const [cust] = await tx
          .select({ userId: customers.userId })
          .from(customers)
          .where(eq(customers.id, appt.customerId))
          .limit(1);
        custUserId = cust?.userId ?? null;
        if (params.actorRole === 'customer') {
          isOwner = Boolean(params.actorUserId && custUserId === params.actorUserId);
        }
      }

      const transition = validateAppointmentTransition({
        from: appt.status as 'booked',
        to: 'rescheduled',
        actorRole: params.actorRole,
        isOwner,
        slotStartMs: appt.slotStart.getTime(),
        nowMs: now.getTime(),
        policy: { rescheduleCutoffMinutes: policy.rescheduleCutoffMinutes },
      });
      assertTransitionOk(transition);

      if (oldBucket.id !== newBucket.id && newBucket.bookedCount >= newBucket.capacity) {
        throw new AppError(409, ERROR_CODES.SLOT_FULL, 'Target appointment slot is full', {
          slotStartUtc: newSlot.slotStart.toISOString(),
        });
      }

      await tx
        .update(appointments)
        .set({ status: 'rescheduled', version: appt.version + 1, updatedAt: now })
        .where(eq(appointments.id, appt.id));

      if (oldBucket.id !== newBucket.id) {
        await tx
          .update(slotBuckets)
          .set({ bookedCount: sql`GREATEST(0, ${slotBuckets.bookedCount} - 1)`, updatedAt: now })
          .where(eq(slotBuckets.id, oldBucket.id));

        await tx
          .update(slotBuckets)
          .set({ bookedCount: newBucket.bookedCount + 1, updatedAt: now })
          .where(eq(slotBuckets.id, newBucket.id));
      }

      const newConfirmationCode = generateConfirmationCode();
      const rawNewManageToken = generatePublicToken();
      const newManageHash = hashPublicToken(rawNewManageToken, params.publicTokenSecret);
      const manageUrl = `${params.webOrigin.replace(/\/+$/, '')}/manage/${rawNewManageToken}`;

      let newAppointmentId: string;
      try {
        const [inserted] = await tx
          .insert(appointments)
          .values({
            organisationId: appt.organisationId,
            branchId: appt.branchId,
            serviceId: appt.serviceId,
            customerId: appt.customerId,
            slotBucketId: newBucket.id,
            slotStart: newSlot.slotStart,
            slotEnd: newSlot.slotEnd,
            slotUtcOffset: newSlot.slotUtcOffset,
            businessDate: newSlot.businessDate,
            slotCapacitySnapshot: newBucket.capacity,
            status: 'booked',
            confirmationCode: newConfirmationCode,
            rescheduledFromId: appt.id,
            idempotencyKey: params.idempotencyKey,
            publicManageTokenHash: newManageHash,
          })
          .returning({ id: appointments.id });
        newAppointmentId = inserted!.id;
      } catch (err) {
        const pgCode = getPgErrorCode(err);
        if (pgCode === '23P01' || pgCode === '23505' || pgCode === '23514') {
          throw new AppError(409, ERROR_CODES.SLOT_FULL, 'Target appointment slot is full', {
            slotStartUtc: newSlot.slotStart.toISOString(),
          });
        }
        throw err;
      }

      await tx.insert(outboxEvents).values({
        organisationId: appt.organisationId,
        eventType: 'appointment.rescheduled',
        aggregateType: 'appointment',
        aggregateId: newAppointmentId,
        payloadJson: {
          appointmentId: newAppointmentId,
          previousAppointmentId: appt.id,
          newAppointmentId,
          branchId: appt.branchId,
          serviceId: appt.serviceId,
          branchName: branch.name,
          serviceName: service.name,
          customerId: appt.customerId,
          userId: custUserId ?? params.actorUserId,
          confirmationCode: newConfirmationCode,
          slotStartUtc: newSlot.slotStart.toISOString(),
          slotStartLocal: newSlot.slotStartLocal,
          newSlotStartUtc: newSlot.slotStart.toISOString(),
          reason: params.reason ?? null,
          publishSse: false,
        },
      });

      return {
        status: 200,
        body: {
          previousAppointmentId: appt.id,
          previousStatus: 'rescheduled',
          manageUrl,
          appointment: {
            appointmentId: newAppointmentId,
            status: 'booked',
            confirmationCode: newConfirmationCode,
            slotStartUtc: newSlot.slotStart.toISOString(),
            slotEndUtc: newSlot.slotEnd.toISOString(),
            slotUtcOffset: newSlot.slotUtcOffset,
            manageUrl,
          },
        },
      };
    },
  );
}

/**
 * Issues a walk-in token with atomic lazy `queue_sessions` creation & row-locked sequence allocation.
 */
export async function createWalkInTx(
  db: Database,
  params: {
    scopeKey: string;
    method: string;
    path: string;
    idempotencyKey: string;
    rawBody: unknown;
    organisationScopeId: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    customerUserId?: string | null;
    branchId: string;
    serviceId: string;
    customer: {
      name: string;
      phoneOrEmail?: string;
      accessibilityFlags: Record<string, boolean>;
    };
    webOrigin: string;
    publicTokenSecret: string;
    now?: Date;
  },
): Promise<{
  result: IdempotentExecutionResult<Record<string, unknown>>;
  emittedEvents: EmittedSseEvent[];
}> {
  const now = params.now ?? new Date();
  const emittedEvents: EmittedSseEvent[] = [];

  const result = await withIdempotency(
    db,
    {
      scopeKey: params.scopeKey,
      method: params.method,
      path: params.path,
      idempotencyKey: params.idempotencyKey,
      rawBody: params.rawBody,
    },
    async (tx) => {
      const [branch] = await tx
        .select()
        .from(branches)
        .where(and(eq(branches.id, params.branchId), isNull(branches.deletedAt)))
        .limit(1);

      if (!branch || branch.status !== 'active') {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }
      if (params.organisationScopeId && branch.organisationId !== params.organisationScopeId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch not found');
      }

      const [service] = await tx
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, params.serviceId),
            eq(services.organisationId, branch.organisationId),
            isNull(services.deletedAt),
          ),
        )
        .limit(1);

      if (!service || !service.active) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Service not found');
      }

      const policy = await resolveQueuePolicy(tx, branch.id, service.id);
      const businessDate = computeBusinessDate(now, branch.timezone);

      const policyCheck = validateTokenTransition({
        from: null,
        to: 'waiting',
        actorRole: params.actorRole,
        policy: { allowPublicWalkIn: policy.allowPublicWalkIn },
      });
      assertTransitionOk(policyCheck);

      // Canonical lock order: queue_sessions FOR UPDATE
      const session = await lockAndGetLazySession(tx, {
        organisationId: branch.organisationId,
        branchId: branch.id,
        serviceId: service.id,
        businessDate,
        ruleVersion: policy.ruleVersion,
      });

      const sessionCheck = validateTokenTransition({
        from: null,
        to: 'waiting',
        actorRole: params.actorRole,
        queueSessionStatus: session.status as 'open' | 'paused' | 'closed',
        policy: { allowPublicWalkIn: policy.allowPublicWalkIn },
      });
      assertTransitionOk(sessionCheck);

      if (service.capacityPerDay !== null && session.currentSequence >= service.capacityPerDay) {
        throw new AppError(
          409,
          ERROR_CODES.DAILY_CAPACITY_REACHED,
          'Daily service capacity reached',
        );
      }

      const waitingBefore = await countWaitingInSession(tx, session.id);
      if (policy.maxQueueCapacity !== null && waitingBefore >= policy.maxQueueCapacity) {
        throw new AppError(409, ERROR_CODES.QUEUE_FULL, 'Queue is at maximum waiting capacity');
      }

      const resolvedCustomerUserId =
        params.customerUserId !== undefined
          ? params.customerUserId
          : (params.actorRole === 'customer' ? params.actorUserId : null);
      const customerId = await resolveOrCreateCustomer(tx, {
        organisationId: branch.organisationId,
        userId: resolvedCustomerUserId,
        name: params.customer.name,
        phoneOrEmail: params.customer.phoneOrEmail,
        accessibilityFlags: params.customer.accessibilityFlags,
      });

      const nextTokenNum = session.currentSequence + 1;
      const nextEventSeq = session.lastEventSequence + 1;

      await tx
        .update(queueSessions)
        .set({
          currentSequence: nextTokenNum,
          lastEventSequence: nextEventSeq,
          updatedAt: now,
        })
        .where(eq(queueSessions.id, session.id));

      const displayCode = `${service.tokenPrefix}-${String(nextTokenNum).padStart(3, '0')}`;
      const prio = computeTokenPriority({
        orderingMode: policy.orderingMode,
        source: 'walk_in',
        accessibilityFlags: params.customer.accessibilityFlags,
        policy,
      });

      const rawPublicToken = generatePublicToken();
      const publicHash = hashPublicToken(rawPublicToken, params.publicTokenSecret);
      const publicTokenExpiresAt = computePublicTokenExpiry(businessDate, branch.timezone);

      const [createdToken] = await tx
        .insert(tokens)
        .values({
          organisationId: branch.organisationId,
          branchId: branch.id,
          serviceId: service.id,
          queueSessionId: session.id,
          customerId,
          tokenNumber: nextTokenNum,
          tokenPrefix: service.tokenPrefix,
          displayCode,
          source: 'walk_in',
          priority: prio.priority,
          priorityReason: prio.priorityReason,
          status: 'waiting',
          publicStatusTokenHash: publicHash,
          publicTokenExpiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const token = createdToken!;

      await tx.insert(queueEvents).values({
        organisationId: branch.organisationId,
        queueSessionId: session.id,
        tokenId: token.id,
        eventType: 'token.created',
        actorId: params.actorUserId,
        actorRole: params.actorRole,
        fromStatus: null,
        toStatus: 'waiting',
        reason: 'Walk-in token created',
        metadataJson: { displayCode, priority: prio.priority, priorityReason: prio.priorityReason },
        sequence: 1,
      });

      const positionAhead = await countTokensAhead(tx, {
        queueSessionId: session.id,
        priority: token.priority,
        createdAt: token.createdAt,
        tokenId: token.id,
        orderingMode: policy.orderingMode,
        now,
      });
      const activeCounters = await countActiveCountersForService(tx, branch.id, service.id);
      const estimate = computeEstimatedWait({
        eligibleAhead: positionAhead,
        avgDurationMinutes: service.averageDurationMinutes,
        activeCounters,
      });

      const waitingAfter = waitingBefore + 1;
      const queueEst = computeEstimatedWait({
        eligibleAhead: waitingAfter,
        avgDurationMinutes: service.averageDurationMinutes,
        activeCounters,
      });

      emittedEvents.push(
        await appendSseEvent(tx, {
          organisationId: branch.organisationId,
          branchId: branch.id,
          queueSessionId: session.id,
          queueSequence: nextEventSeq,
          eventType: 'queue.token_created',
          payload: {
            displayCode,
            status: 'waiting',
            waitingCount: waitingAfter,
            activeCounters,
            estimatedWaitMinutes: queueEst.estimatedWaitMinutes,
            isEstimate: true,
            occurredAt: now.toISOString(),
          },
        }),
      );

      await tx.insert(outboxEvents).values({
        organisationId: branch.organisationId,
        eventType: 'token.created',
        aggregateType: 'token',
        aggregateId: token.id,
        payloadJson: {
          tokenId: token.id,
          queueSessionId: session.id,
          displayCode,
          branchId: branch.id,
          serviceId: service.id,
          branchName: branch.name,
          serviceName: service.name,
          customerId,
          userId: resolvedCustomerUserId,
          publishSse: false,
        },
      });

      return {
        status: 201,
        body: {
          tokenId: token.id,
          queueSessionId: session.id,
          displayCode,
          tokenNumber: nextTokenNum,
          status: 'waiting',
          positionAhead,
          estimatedWaitMinutes: estimate.estimatedWaitMinutes,
          isEstimate: true,
          estimateReason: estimate.estimateReason,
          publicTrackingUrl: `${params.webOrigin.replace(/\/+$/, '')}/track/${rawPublicToken}`,
          publicStatusExpiresAt: publicTokenExpiresAt.toISOString(),
        },
      };
    },
  );

  return { result, emittedEvents: result.replayed ? [] : emittedEvents };
}

/**
 * Checks in an appointment atomically (booked -> checked_in -> waiting) and allocates a token.
 */
export async function checkInAppointmentTx(
  db: Database,
  params: {
    organisationScopeId: string | null;
    queueSessionScopeId?: string;
    tokenIdScope?: string;
    appointmentId?: string;
    confirmationCode?: string;
    actorRole: ActorRole;
    actorUserId: string | null;
    overrideReason?: string;
    webOrigin: string;
    publicTokenSecret: string;
    now?: Date;
  },
): Promise<{
  body: Record<string, unknown>;
  emittedEvents: EmittedSseEvent[];
}> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    let resolvedApptId = params.appointmentId;
    if (!resolvedApptId && params.tokenIdScope) {
      const [tokRow] = await tx
        .select({ appointmentId: tokens.appointmentId, organisationId: tokens.organisationId })
        .from(tokens)
        .where(eq(tokens.id, params.tokenIdScope))
        .limit(1);
      if (!tokRow || !tokRow.appointmentId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token appointment not found');
      }
      if (params.organisationScopeId && tokRow.organisationId !== params.organisationScopeId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }
      resolvedApptId = tokRow.appointmentId;
    }

    const [peekAppt] = await tx
      .select({ id: appointments.id, organisationId: appointments.organisationId })
      .from(appointments)
      .where(
        resolvedApptId
          ? eq(appointments.id, resolvedApptId)
          : and(
              ...(params.organisationScopeId
                ? [eq(appointments.organisationId, params.organisationScopeId)]
                : []),
              eq(appointments.confirmationCode, params.confirmationCode!),
            ),
      )
      .limit(1);

    if (!peekAppt) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    }
    if (params.organisationScopeId && peekAppt.organisationId !== params.organisationScopeId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    }

    // Canonical lock order: appointments -> queue_sessions -> tokens
    const [appt] = await tx
      .select()
      .from(appointments)
      .where(eq(appointments.id, peekAppt.id))
      .for('update')
      .limit(1);

    if (!appt) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Appointment not found');
    }

    const [branch] = await tx
      .select()
      .from(branches)
      .where(and(eq(branches.id, appt.branchId), isNull(branches.deletedAt)))
      .limit(1);

    const [service] = await tx
      .select()
      .from(services)
      .where(and(eq(services.id, appt.serviceId), isNull(services.deletedAt)))
      .limit(1);

    if (!branch || !service) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Branch or service not found');
    }

    const [cust] = await tx
      .select()
      .from(customers)
      .where(eq(customers.id, appt.customerId))
      .limit(1);

    const isOwner =
      params.actorRole === 'customer'
        ? Boolean(params.actorUserId && cust?.userId === params.actorUserId)
        : true;

    const policy = await resolveQueuePolicy(tx, branch.id, service.id);

    const apptCheck = validateAppointmentTransition({
      from: appt.status as 'booked',
      to: 'checked_in',
      actorRole: params.actorRole,
      isOwner,
      slotStartMs: appt.slotStart.getTime(),
      slotEndMs: appt.slotEnd.getTime(),
      nowMs: now.getTime(),
    });
    assertTransitionOk(apptCheck);

    const tokenWindowCheck = validateTokenTransition({
      from: 'booked',
      to: 'checked_in',
      actorRole: params.actorRole,
      isOwner,
      slotStartMs: appt.slotStart.getTime(),
      slotEndMs: appt.slotEnd.getTime(),
      nowMs: now.getTime(),
      overrideReason: params.overrideReason,
      policy: {
        checkinEarlyMinutes: policy.checkinEarlyMinutes,
        checkinLateGraceMinutes: policy.checkinLateGraceMinutes,
      },
    });
    assertTransitionOk(tokenWindowCheck);

    const session = await lockAndGetLazySession(tx, {
      organisationId: branch.organisationId,
      branchId: branch.id,
      serviceId: service.id,
      businessDate: appt.businessDate,
      ruleVersion: policy.ruleVersion,
    });

    if (params.queueSessionScopeId && session.id !== params.queueSessionScopeId) {
      throw new AppError(
        409,
        ERROR_CODES.INVALID_TRANSITION,
        'Appointment does not belong to the requested queue session',
      );
    }

    if (session.status !== 'open') {
      throw new AppError(409, ERROR_CODES.QUEUE_CLOSED, 'Queue session is not open');
    }

    await tx
      .update(appointments)
      .set({ status: 'checked_in', version: appt.version + 1, updatedAt: now })
      .where(eq(appointments.id, appt.id));

    const nextTokenNum = session.currentSequence + 1;
    const nextEventSeq = session.lastEventSequence + 1;

    await tx
      .update(queueSessions)
      .set({
        currentSequence: nextTokenNum,
        lastEventSequence: nextEventSeq,
        updatedAt: now,
      })
      .where(eq(queueSessions.id, session.id));

    const displayCode = `${service.tokenPrefix}-${String(nextTokenNum).padStart(3, '0')}`;
    const prio = computeTokenPriority({
      orderingMode: policy.orderingMode,
      source: 'appointment',
      accessibilityFlags: cust?.accessibilityFlagsJson,
      policy,
    });

    const rawPublicToken = generatePublicToken();
    const publicHash = hashPublicToken(rawPublicToken, params.publicTokenSecret);
    const publicTokenExpiresAt = computePublicTokenExpiry(appt.businessDate, branch.timezone);

    const [existingBookedToken] = await tx
      .select()
      .from(tokens)
      .where(and(eq(tokens.appointmentId, appt.id), eq(tokens.status, 'booked')))
      .for('update')
      .limit(1);

    let token: typeof tokens.$inferSelect;
    let baseSeq = 0;

    if (existingBookedToken) {
      const [maxEv] = await tx
        .select({ maxSeq: sql<number>`COALESCE(MAX(${queueEvents.sequence}), 0)::int` })
        .from(queueEvents)
        .where(eq(queueEvents.tokenId, existingBookedToken.id));
      baseSeq = maxEv?.maxSeq ?? 0;

      const [updatedToken] = await tx
        .update(tokens)
        .set({
          queueSessionId: session.id,
          tokenNumber: nextTokenNum,
          tokenPrefix: service.tokenPrefix,
          displayCode,
          priority: prio.priority,
          priorityReason: prio.priorityReason,
          status: 'waiting',
          publicStatusTokenHash: publicHash,
          publicTokenExpiresAt,
          checkedInAt: now,
          version: existingBookedToken.version + 1,
          updatedAt: now,
        })
        .where(eq(tokens.id, existingBookedToken.id))
        .returning();
      token = updatedToken!;
    } else {
      const [createdToken] = await tx
        .insert(tokens)
        .values({
          organisationId: branch.organisationId,
          branchId: branch.id,
          serviceId: service.id,
          queueSessionId: session.id,
          appointmentId: appt.id,
          customerId: appt.customerId,
          tokenNumber: nextTokenNum,
          tokenPrefix: service.tokenPrefix,
          displayCode,
          source: 'appointment',
          priority: prio.priority,
          priorityReason: prio.priorityReason,
          status: 'waiting',
          publicStatusTokenHash: publicHash,
          publicTokenExpiresAt,
          checkedInAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      token = createdToken!;
    }

    // Record two immutable audit events: booked -> checked_in, checked_in -> waiting
    await tx.insert(queueEvents).values([
      {
        organisationId: branch.organisationId,
        queueSessionId: session.id,
        tokenId: token.id,
        eventType: 'token.checked_in',
        actorId: params.actorUserId,
        actorRole: params.actorRole,
        fromStatus: 'booked',
        toStatus: 'checked_in',
        reason: params.overrideReason ?? 'Appointment check-in',
        metadataJson: { displayCode, appointmentId: appt.id },
        sequence: baseSeq + 1,
      },
      {
        organisationId: branch.organisationId,
        queueSessionId: session.id,
        tokenId: token.id,
        eventType: 'token.waiting',
        actorId: params.actorUserId,
        actorRole: params.actorRole,
        fromStatus: 'checked_in',
        toStatus: 'waiting',
        reason: 'Entered callable queue',
        metadataJson: { displayCode, priority: prio.priority },
        sequence: baseSeq + 2,
      },
    ]);

    const positionAhead = await countTokensAhead(tx, {
      queueSessionId: session.id,
      priority: token.priority,
      createdAt: token.createdAt,
      tokenId: token.id,
      orderingMode: policy.orderingMode,
      now,
    });
    const waitingCount = await countWaitingInSession(tx, session.id);
    const activeCounters = await countActiveCountersForService(tx, branch.id, service.id);
    const estimate = computeEstimatedWait({
      eligibleAhead: positionAhead,
      avgDurationMinutes: service.averageDurationMinutes,
      activeCounters,
    });
    const queueEst = computeEstimatedWait({
      eligibleAhead: waitingCount,
      avgDurationMinutes: service.averageDurationMinutes,
      activeCounters,
    });

    const emittedEvents = [
      await appendSseEvent(tx, {
        organisationId: branch.organisationId,
        branchId: branch.id,
        queueSessionId: session.id,
        queueSequence: nextEventSeq,
        eventType: 'queue.token_created',
        payload: {
          displayCode,
          status: 'waiting',
          waitingCount,
          activeCounters,
          estimatedWaitMinutes: queueEst.estimatedWaitMinutes,
          isEstimate: true,
          occurredAt: now.toISOString(),
        },
      }),
    ];

    await tx.insert(outboxEvents).values({
      organisationId: branch.organisationId,
      eventType: 'token.checked_in',
      aggregateType: 'token',
      aggregateId: token.id,
      payloadJson: {
        tokenId: token.id,
        appointmentId: appt.id,
        queueSessionId: session.id,
        displayCode,
        confirmationCode: appt.confirmationCode,
        branchId: branch.id,
        serviceId: service.id,
        branchName: branch.name,
        serviceName: service.name,
        customerId: appt.customerId,
        userId: cust?.userId ?? params.actorUserId,
        publishSse: false,
      },
    });

    return {
      body: {
        tokenId: token.id,
        appointmentId: appt.id,
        queueSessionId: session.id,
        displayCode,
        tokenNumber: nextTokenNum,
        status: 'waiting',
        positionAhead,
        estimatedWaitMinutes: estimate.estimatedWaitMinutes,
        isEstimate: true,
        estimateReason: estimate.estimateReason,
        publicTrackingUrl: `${params.webOrigin.replace(/\/+$/, '')}/track/${rawPublicToken}`,
        publicStatusExpiresAt: publicTokenExpiresAt.toISOString(),
      },
      emittedEvents,
    };
  });
}

/**
 * Deadlock-free atomic call-next with peek top-5 + queue_session lock + token SKIP LOCKED.
 */
export async function callNextTx(
  db: Database,
  params: {
    counterId: string;
    organisationScopeId: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    now?: Date;
  },
): Promise<{
  body: Record<string, unknown>;
  emittedEvents: EmittedSseEvent[];
}> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [counter] = await tx
      .select()
      .from(counters)
      .where(and(eq(counters.id, params.counterId), isNull(counters.deletedAt)))
      .for('update')
      .limit(1);

    if (!counter) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
    }
    if (params.organisationScopeId && counter.organisationId !== params.organisationScopeId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
    }

    const preCheck = validateTokenTransition({
      from: 'waiting',
      to: 'called',
      actorRole: params.actorRole,
      counterStatus: (counter.active ? counter.status : 'closed') as 'open' | 'closed' | 'paused',
      counterHasActiveToken: counter.activeTokenId !== null,
      counterSupportsService: true,
    });
    assertTransitionOk(preCheck);

    const svcMappings = await tx
      .select({ serviceId: counterServices.serviceId })
      .from(counterServices)
      .where(eq(counterServices.counterId, counter.id));

    const serviceIds = svcMappings.map((m) => m.serviceId);
    if (serviceIds.length === 0) {
      throw new AppError(
        409,
        ERROR_CODES.NO_SERVICES_ASSIGNED,
        'Counter has no services assigned',
      );
    }

    const branchPolicy = await resolveQueuePolicy(tx, counter.branchId, null);

    // Up to 3 attempts to claim one of the top 5 eligible waiting tokens without deadlock
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const effectivePriorityExpr =
        branchPolicy.orderingMode === 'weighted_priority'
          ? sql<number>`(${tokens.priority} + LEAST(25, FLOOR(GREATEST(0, EXTRACT(EPOCH FROM (${now.toISOString()}::timestamptz - ${tokens.createdAt}))) / 600) * 5))`
          : tokens.priority;

      const candidates = await tx
        .select({
          id: tokens.id,
          queueSessionId: tokens.queueSessionId,
          serviceId: tokens.serviceId,
        })
        .from(tokens)
        .where(
          and(
            eq(tokens.branchId, counter.branchId),
            inArray(tokens.serviceId, serviceIds),
            eq(tokens.status, 'waiting'),
            or(isNull(tokens.expiresAt), gt(tokens.expiresAt, now)),
            or(isNull(tokens.preferredCounterId), eq(tokens.preferredCounterId, counter.id)),
          ),
        )
        .orderBy(
          sql`(${tokens.preferredCounterId} = ${counter.id}) DESC NULLS LAST`,
          desc(effectivePriorityExpr),
          asc(tokens.createdAt),
          asc(tokens.id),
        )
        .limit(5);

      if (candidates.length === 0) {
        return {
          body: { token: null, reason: 'no_eligible_token' },
          emittedEvents: [],
        };
      }

      for (const candidate of candidates) {
        const claimed = await tx.transaction(async (sp) => {
          const [session] = await sp
            .select()
            .from(queueSessions)
            .where(eq(queueSessions.id, candidate.queueSessionId))
            .for('update')
            .limit(1);

          if (!session || session.status !== 'open') {
            return null;
          }

          const [tok] = await sp
            .select()
            .from(tokens)
            .where(
              and(
                eq(tokens.id, candidate.id),
                eq(tokens.status, 'waiting'),
                or(isNull(tokens.preferredCounterId), eq(tokens.preferredCounterId, counter.id)),
              ),
            )
            .for('update', { skipLocked: true })
            .limit(1);

          if (!tok) {
            return null;
          }

          const [svc] = await sp
            .select()
            .from(services)
            .where(eq(services.id, tok.serviceId))
            .limit(1);

          const svcPolicy = await resolveQueuePolicy(sp, counter.branchId, tok.serviceId);
          const explanation = buildSelectionExplanation({
            tokenId: tok.id,
            displayCode: tok.displayCode,
            source: tok.source as TokenSource,
            storedPriority: tok.priority,
            priorityReason: tok.priorityReason,
            preferredCounterId: tok.preferredCounterId,
            counterId: counter.id,
            createdAt: tok.createdAt,
            now,
            policy: { ...svcPolicy, ruleVersion: session.ruleVersion },
          });

          const nextEventSeq = session.lastEventSequence + 1;
          await sp
            .update(queueSessions)
            .set({ lastEventSequence: nextEventSeq, updatedAt: now })
            .where(eq(queueSessions.id, session.id));

          const nextVersion = tok.version + 1;
          await sp
            .update(tokens)
            .set({
              status: 'called',
              counterId: counter.id,
              calledAt: now,
              version: nextVersion,
              selectionExplanationJson: explanation as unknown as Record<string, unknown>,
              updatedAt: now,
            })
            .where(eq(tokens.id, tok.id));

          await sp
            .update(counters)
            .set({ activeTokenId: tok.id, updatedAt: now })
            .where(eq(counters.id, counter.id));

          const [maxEvent] = await sp
            .select({ maxSeq: sql<number>`COALESCE(MAX(${queueEvents.sequence}), 0)::int` })
            .from(queueEvents)
            .where(eq(queueEvents.tokenId, tok.id));

          await sp.insert(queueEvents).values({
            organisationId: tok.organisationId,
            queueSessionId: session.id,
            tokenId: tok.id,
            eventType: 'token.called',
            actorId: params.actorUserId,
            actorRole: params.actorRole,
            counterId: counter.id,
            fromStatus: 'waiting',
            toStatus: 'called',
            reason: explanation.reason,
            metadataJson: {
              displayCode: tok.displayCode,
              counterName: counter.name,
              ruleVersion: explanation.ruleVersion,
            },
            sequence: (maxEvent?.maxSeq ?? 0) + 1,
          });

          const waitingCount = await countWaitingInSession(sp, session.id);
          const activeCounters = await countActiveCountersForService(sp, counter.branchId, tok.serviceId);
          const est = computeEstimatedWait({
            eligibleAhead: waitingCount,
            avgDurationMinutes: svc?.averageDurationMinutes ?? 15,
            activeCounters,
          });

          const sseEv = await appendSseEvent(sp, {
            organisationId: tok.organisationId,
            branchId: counter.branchId,
            queueSessionId: session.id,
            queueSequence: nextEventSeq,
            eventType: 'queue.token_called',
            payload: {
              displayCode: tok.displayCode,
              status: 'called',
              counterName: counter.name,
              waitingCount,
              activeCounters,
              estimatedWaitMinutes: est.estimatedWaitMinutes,
              isEstimate: true,
              occurredAt: now.toISOString(),
            },
          });

          const [branchMeta] = await sp
            .select({ name: branches.name })
            .from(branches)
            .where(eq(branches.id, counter.branchId))
            .limit(1);

          let custUserId: string | null = null;
          if (tok.customerId) {
            const [custMeta] = await sp
              .select({ userId: customers.userId })
              .from(customers)
              .where(eq(customers.id, tok.customerId))
              .limit(1);
            custUserId = custMeta?.userId ?? null;
          }

          const upcomingCandidates = await sp
            .select({ id: tokens.id })
            .from(tokens)
            .where(and(eq(tokens.queueSessionId, session.id), eq(tokens.status, 'waiting')))
            .orderBy(desc(tokens.priority), asc(tokens.createdAt), asc(tokens.id))
            .limit(4);
          const upcomingTurnTokenId =
            upcomingCandidates.length >= 4
              ? upcomingCandidates[3]?.id
              : upcomingCandidates[0]?.id;

          await sp.insert(outboxEvents).values({
            organisationId: tok.organisationId,
            eventType: 'token.called',
            aggregateType: 'token',
            aggregateId: tok.id,
            payloadJson: {
              tokenId: tok.id,
              counterId: counter.id,
              counterName: counter.name,
              displayCode: tok.displayCode,
              queueSessionId: session.id,
              branchId: counter.branchId,
              serviceId: tok.serviceId,
              branchName: branchMeta?.name ?? '',
              serviceName: svc?.name ?? '',
              customerId: tok.customerId,
              userId: custUserId,
              ...(upcomingTurnTokenId ? { upcomingTurnTokenId } : {}),
              publishSse: false,
            },
          });

          return {
            body: {
              token: {
                id: tok.id,
                displayCode: tok.displayCode,
                serviceCode: svc?.code ?? '',
                source: tok.source,
                status: 'called',
                counterId: counter.id,
                counterName: counter.name,
                calledAt: now.toISOString(),
                version: nextVersion,
              },
              selection: explanation,
            },
            emittedEvents: [sseEv],
          };
        });

        if (claimed) {
          return claimed;
        }
      }
    }

    return {
      body: { token: null, reason: 'no_eligible_token' },
      emittedEvents: [],
    };
  });
}

/**
 * Transitions an existing token (`start`, `complete`, `no-show`, `requeue`, `abandon`, `cancel`).
 * Enforces canonical lock order: appointments -> counters -> queue_sessions -> tokens.
 */
export async function transitionTokenTx(
  db: Database,
  params: {
    tokenId: string;
    targetStatus: 'serving' | 'completed' | 'no_show' | 'waiting' | 'abandoned' | 'cancelled';
    organisationScopeId: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    reason?: string;
    overrideReason?: string;
    expectedVersion?: number;
    now?: Date;
  },
): Promise<{
  token: Record<string, unknown>;
  emittedEvents: EmittedSseEvent[];
  organisationId: string;
  branchId: string;
  businessDate: string;
}> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [peek] = await tx
      .select({
        id: tokens.id,
        organisationId: tokens.organisationId,
        appointmentId: tokens.appointmentId,
        counterId: tokens.counterId,
        queueSessionId: tokens.queueSessionId,
      })
      .from(tokens)
      .where(eq(tokens.id, params.tokenId))
      .limit(1);

    if (!peek) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
    }
    if (params.organisationScopeId && peek.organisationId !== params.organisationScopeId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
    }

    // Canonical lock order: appointments -> counters -> queue_sessions -> tokens
    if (peek.appointmentId) {
      await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(eq(appointments.id, peek.appointmentId))
        .for('update')
        .limit(1);
    }

    let lockedCounter: typeof counters.$inferSelect | undefined;
    if (peek.counterId) {
      const [c] = await tx
        .select()
        .from(counters)
        .where(eq(counters.id, peek.counterId))
        .for('update')
        .limit(1);
      lockedCounter = c;
    }

    const [session] = await tx
      .select()
      .from(queueSessions)
      .where(eq(queueSessions.id, peek.queueSessionId))
      .for('update')
      .limit(1);

    const [tok] = await tx
      .select()
      .from(tokens)
      .where(eq(tokens.id, peek.id))
      .for('update')
      .limit(1);

    if (!tok || !session) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
    }

    if (params.expectedVersion !== undefined && tok.version !== params.expectedVersion) {
      throw new AppError(409, ERROR_CODES.VERSION_CONFLICT, 'Token version mismatch', {
        expectedVersion: params.expectedVersion,
        actualVersion: tok.version,
      });
    }

    const policy = await resolveQueuePolicy(tx, tok.branchId, tok.serviceId);

    let isOwner = params.actorRole !== 'customer';
    let custUserId: string | null = null;
    if (tok.customerId) {
      const [cust] = await tx
        .select({ userId: customers.userId })
        .from(customers)
        .where(eq(customers.id, tok.customerId))
        .limit(1);
      custUserId = cust?.userId ?? null;
      if (params.actorRole === 'customer') {
        isOwner = Boolean(params.actorUserId && custUserId === params.actorUserId);
      }
    } else if (params.actorRole === 'customer') {
      isOwner = false;
    }

    const actorOwnsCounter =
      lockedCounter?.assignedUserId != null && params.actorUserId !== null
        ? lockedCounter.assignedUserId === params.actorUserId
        : true;

    const validation = validateTokenTransition({
      from: tok.status as TokenStatus,
      to: params.targetStatus,
      actorRole: params.actorRole,
      isOwner,
      actorOwnsCounter,
      requeueCount: tok.requeueCount,
      calledAtMs: tok.calledAt ? tok.calledAt.getTime() : null,
      nowMs: now.getTime(),
      overrideReason: params.overrideReason ?? params.reason,
      policy: {
        allowRequeueOnNotReady: policy.allowRequeueOnNotReady,
        maxRequeueCount: policy.maxRequeueCount,
        noShowGraceSeconds: policy.noShowGraceSeconds,
      },
    });
    assertTransitionOk(validation);

    const clearCounter =
      params.targetStatus === 'completed' ||
      params.targetStatus === 'no_show' ||
      params.targetStatus === 'waiting' ||
      params.targetStatus === 'abandoned' ||
      params.targetStatus === 'cancelled';

    const nextVersion = tok.version + 1;
    const nextRequeueCount =
      params.targetStatus === 'waiting' ? tok.requeueCount + 1 : tok.requeueCount;

    const [updatedToken] = await tx
      .update(tokens)
      .set({
        status: params.targetStatus,
        version: nextVersion,
        requeueCount: nextRequeueCount,
        ...(params.targetStatus === 'serving' ? { servingAt: now } : {}),
        ...(params.targetStatus === 'completed' ? { completedAt: now } : {}),
        ...(clearCounter && params.targetStatus === 'waiting' ? { counterId: null, calledAt: null } : {}),
        updatedAt: now,
      })
      .where(eq(tokens.id, tok.id))
      .returning();

    if (clearCounter && lockedCounter && lockedCounter.activeTokenId === tok.id) {
      await tx
        .update(counters)
        .set({ activeTokenId: null, updatedAt: now })
        .where(eq(counters.id, lockedCounter.id));
    }

    if (tok.appointmentId) {
      if (params.targetStatus === 'completed' || params.targetStatus === 'no_show') {
        await tx
          .update(appointments)
          .set({
            status: params.targetStatus,
            version: sql`${appointments.version} + 1`,
            updatedAt: now,
          })
          .where(eq(appointments.id, tok.appointmentId));
      } else if (params.targetStatus === 'cancelled') {
        const [appt] = await tx
          .select()
          .from(appointments)
          .where(eq(appointments.id, tok.appointmentId))
          .limit(1);
        if (appt && appt.status === 'booked') {
          await tx
            .update(appointments)
            .set({ status: 'cancelled', version: appt.version + 1, updatedAt: now })
            .where(eq(appointments.id, appt.id));
        }
      }
    }

    const eventTypeMap: Record<typeof params.targetStatus, string> = {
      serving: 'token.serving',
      completed: 'token.completed',
      no_show: 'token.no_show',
      waiting: 'token.requeued',
      abandoned: 'token.abandoned',
      cancelled: 'token.cancelled',
    };

    const sseTypeMap: Record<typeof params.targetStatus, SseFramePayload['eventType']> = {
      serving: 'queue.token_serving',
      completed: 'queue.token_completed',
      no_show: 'queue.queue_reordered',
      waiting: 'queue.queue_reordered',
      abandoned: 'queue.queue_reordered',
      cancelled: 'queue.queue_reordered',
    };

    const [maxEvent] = await tx
      .select({ maxSeq: sql<number>`COALESCE(MAX(${queueEvents.sequence}), 0)::int` })
      .from(queueEvents)
      .where(eq(queueEvents.tokenId, tok.id));

    await tx.insert(queueEvents).values({
      organisationId: tok.organisationId,
      queueSessionId: session.id,
      tokenId: tok.id,
      eventType: eventTypeMap[params.targetStatus],
      actorId: params.actorUserId,
      actorRole: params.actorRole,
      counterId: lockedCounter?.id ?? tok.counterId,
      fromStatus: tok.status,
      toStatus: params.targetStatus,
      reason: params.reason ?? params.overrideReason ?? null,
      metadataJson: { displayCode: tok.displayCode },
      sequence: (maxEvent?.maxSeq ?? 0) + 1,
    });

    const nextEventSeq = session.lastEventSequence + 1;
    await tx
      .update(queueSessions)
      .set({ lastEventSequence: nextEventSeq, updatedAt: now })
      .where(eq(queueSessions.id, session.id));

    const waitingCount = await countWaitingInSession(tx, session.id);
    const activeCounters = await countActiveCountersForService(tx, tok.branchId, tok.serviceId);
    const [branchMeta] = await tx
      .select({ name: branches.name })
      .from(branches)
      .where(eq(branches.id, tok.branchId))
      .limit(1);
    const [svc] = await tx
      .select({ name: services.name, averageDurationMinutes: services.averageDurationMinutes })
      .from(services)
      .where(eq(services.id, tok.serviceId))
      .limit(1);
    const est = computeEstimatedWait({
      eligibleAhead: waitingCount,
      avgDurationMinutes: svc?.averageDurationMinutes ?? 15,
      activeCounters,
    });

    const sseEv = await appendSseEvent(tx, {
      organisationId: tok.organisationId,
      branchId: tok.branchId,
      queueSessionId: session.id,
      queueSequence: nextEventSeq,
      eventType: sseTypeMap[params.targetStatus],
      payload: {
        displayCode: tok.displayCode,
        status: params.targetStatus,
        counterName: lockedCounter?.name ?? null,
        waitingCount,
        activeCounters,
        estimatedWaitMinutes: est.estimatedWaitMinutes,
        isEstimate: true,
        occurredAt: now.toISOString(),
      },
    });

    await tx.insert(outboxEvents).values({
      organisationId: tok.organisationId,
      eventType: eventTypeMap[params.targetStatus],
      aggregateType: 'token',
      aggregateId: tok.id,
      payloadJson: {
        tokenId: tok.id,
        queueSessionId: session.id,
        displayCode: tok.displayCode,
        fromStatus: tok.status,
        toStatus: params.targetStatus,
        branchId: tok.branchId,
        serviceId: tok.serviceId,
        branchName: branchMeta?.name ?? '',
        serviceName: svc?.name ?? '',
        customerId: tok.customerId,
        userId: custUserId,
        reason: params.reason ?? params.overrideReason ?? null,
        publishSse: false,
      },
    });

    return {
      token: {
        id: updatedToken!.id,
        displayCode: updatedToken!.displayCode,
        status: updatedToken!.status,
        counterId: updatedToken!.counterId,
        version: updatedToken!.version,
        requeueCount: updatedToken!.requeueCount,
      },
      emittedEvents: [sseEv],
      organisationId: tok.organisationId,
      branchId: tok.branchId,
      businessDate: session.businessDate,
    };
  });
}

/**
 * Transfers a waiting token to a target service/counter atomically with ascending session lock order.
 */
export async function transferTokenTx(
  db: Database,
  params: {
    scopeKey: string;
    method: string;
    path: string;
    idempotencyKey: string;
    rawBody: unknown;
    tokenId: string;
    organisationScopeId: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    targetServiceId: string;
    targetCounterId: string | null;
    reason: string;
    webOrigin: string;
    publicTokenSecret: string;
    now?: Date;
  },
): Promise<{
  result: IdempotentExecutionResult<Record<string, unknown>>;
  emittedEvents: EmittedSseEvent[];
}> {
  const now = params.now ?? new Date();
  const emittedEvents: EmittedSseEvent[] = [];

  const result = await withIdempotency(
    db,
    {
      scopeKey: params.scopeKey,
      method: params.method,
      path: params.path,
      idempotencyKey: params.idempotencyKey,
      rawBody: params.rawBody,
    },
    async (tx) => {
      const [peek] = await tx
        .select()
        .from(tokens)
        .where(eq(tokens.id, params.tokenId))
        .limit(1);

      if (!peek) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }
      if (params.organisationScopeId && peek.organisationId !== params.organisationScopeId) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const [targetService] = await tx
        .select()
        .from(services)
        .where(
          and(
            eq(services.id, params.targetServiceId),
            eq(services.organisationId, peek.organisationId),
            isNull(services.deletedAt),
          ),
        )
        .limit(1);

      if (!targetService || !targetService.active) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Target service not found');
      }

      if (params.targetCounterId) {
        const [targetCounter] = await tx
          .select()
          .from(counters)
          .where(
            and(
              eq(counters.id, params.targetCounterId),
              eq(counters.branchId, peek.branchId),
              eq(counters.active, true),
              isNull(counters.deletedAt),
            ),
          )
          .limit(1);
        if (!targetCounter) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Target counter not found');
        }
        const [compat] = await tx
          .select({ counterId: counterServices.counterId })
          .from(counterServices)
          .where(
            and(
              eq(counterServices.counterId, targetCounter.id),
              eq(counterServices.serviceId, targetService.id),
            ),
          )
          .limit(1);
        if (!compat) {
          throw new AppError(
            409,
            ERROR_CODES.NO_SERVICES_ASSIGNED,
            'Target counter is not assigned to the target service',
          );
        }
      }

      const [branch] = await tx
        .select()
        .from(branches)
        .where(eq(branches.id, peek.branchId))
        .limit(1);
      const businessDate = computeBusinessDate(now, branch?.timezone ?? 'UTC');

      const sourcePolicy = await resolveQueuePolicy(tx, peek.branchId, peek.serviceId);
      const targetPolicy = await resolveQueuePolicy(tx, peek.branchId, targetService.id);

      const isCrossService = targetService.id !== peek.serviceId;

      // Ensure target session exists before ascending UUID lock acquisition
      let targetSessionId = peek.queueSessionId;
      if (isCrossService) {
        await tx
          .insert(queueSessions)
          .values({
            organisationId: peek.organisationId,
            branchId: peek.branchId,
            serviceId: targetService.id,
            businessDate,
            status: 'open',
            ruleVersion: targetPolicy.ruleVersion,
          })
          .onConflictDoNothing();

        const [ts] = await tx
          .select({ id: queueSessions.id })
          .from(queueSessions)
          .where(
            and(
              eq(queueSessions.branchId, peek.branchId),
              eq(queueSessions.serviceId, targetService.id),
              eq(queueSessions.businessDate, businessDate),
            ),
          )
          .limit(1);
        targetSessionId = ts!.id;
      }

      const sessionIdsOrdered =
        peek.queueSessionId === targetSessionId
          ? [peek.queueSessionId]
          : [peek.queueSessionId, targetSessionId].sort();

      const lockedSessions = new Map<string, typeof queueSessions.$inferSelect>();
      for (const sId of sessionIdsOrdered) {
        const [s] = await tx
          .select()
          .from(queueSessions)
          .where(eq(queueSessions.id, sId))
          .for('update')
          .limit(1);
        if (s) lockedSessions.set(s.id, s);
      }

      const sourceSession = lockedSessions.get(peek.queueSessionId);
      const targetSession = lockedSessions.get(targetSessionId);
      if (!sourceSession || !targetSession) {
        throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Failed to lock queue sessions');
      }
      if (targetSession.status !== 'open') {
        throw new AppError(409, ERROR_CODES.QUEUE_CLOSED, 'Target queue session is not open');
      }

      const [sourceToken] = await tx
        .select()
        .from(tokens)
        .where(eq(tokens.id, peek.id))
        .for('update')
        .limit(1);

      if (!sourceToken) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
      }

      const check = validateTokenTransition({
        from: sourceToken.status as TokenStatus,
        to: 'transferred',
        actorRole: params.actorRole,
        isCrossServiceTransfer: isCrossService,
        policy: {
          allowCrossServiceTransfer: sourcePolicy.transferPolicyJson.allowCrossService,
        },
      });
      assertTransitionOk(check);

      await tx
        .update(tokens)
        .set({
          status: 'transferred',
          version: sourceToken.version + 1,
          updatedAt: now,
        })
        .where(eq(tokens.id, sourceToken.id));

      if (
        targetService.capacityPerDay !== null &&
        targetSession.currentSequence >= targetService.capacityPerDay
      ) {
        throw new AppError(
          409,
          ERROR_CODES.DAILY_CAPACITY_REACHED,
          'Target service daily capacity reached',
        );
      }

      const targetWaitingBefore = await countWaitingInSession(tx, targetSession.id);
      if (
        targetPolicy.maxQueueCapacity !== null &&
        targetWaitingBefore >= targetPolicy.maxQueueCapacity
      ) {
        throw new AppError(
          409,
          ERROR_CODES.QUEUE_FULL,
          'Target queue is at maximum waiting capacity',
        );
      }

      const nextTargetTokenNum = targetSession.currentSequence + 1;
      const nextTargetEventSeq =
        targetSession.id === sourceSession.id
          ? sourceSession.lastEventSequence + 2
          : targetSession.lastEventSequence + 1;
      const nextSourceEventSeq = sourceSession.lastEventSequence + 1;

      if (targetSession.id === sourceSession.id) {
        await tx
          .update(queueSessions)
          .set({
            currentSequence: nextTargetTokenNum,
            lastEventSequence: nextTargetEventSeq,
            updatedAt: now,
          })
          .where(eq(queueSessions.id, sourceSession.id));
      } else {
        await tx
          .update(queueSessions)
          .set({ lastEventSequence: nextSourceEventSeq, updatedAt: now })
          .where(eq(queueSessions.id, sourceSession.id));

        await tx
          .update(queueSessions)
          .set({
            currentSequence: nextTargetTokenNum,
            lastEventSequence: nextTargetEventSeq,
            updatedAt: now,
          })
          .where(eq(queueSessions.id, targetSession.id));
      }

      const preservePriority = sourcePolicy.transferPolicyJson.preservePriority;
      const childPriority = preservePriority ? sourceToken.priority : 0;
      const childPriorityReason = preservePriority ? sourceToken.priorityReason : 'fifo';
      const childDisplayCode = `${targetService.tokenPrefix}-${String(nextTargetTokenNum).padStart(3, '0')}`;
      const rawChildPublicToken = generatePublicToken();
      const childPublicHash = hashPublicToken(rawChildPublicToken, params.publicTokenSecret);
      const childPublicExpiry = computePublicTokenExpiry(
        targetSession.businessDate,
        branch?.timezone ?? 'UTC',
      );

      const [childToken] = await tx
        .insert(tokens)
        .values({
          organisationId: sourceToken.organisationId,
          branchId: sourceToken.branchId,
          serviceId: targetService.id,
          queueSessionId: targetSession.id,
          appointmentId: null,
          customerId: sourceToken.customerId,
          transferredFromTokenId: sourceToken.id,
          preferredCounterId: params.targetCounterId,
          tokenNumber: nextTargetTokenNum,
          tokenPrefix: targetService.tokenPrefix,
          displayCode: childDisplayCode,
          source: 'transfer',
          priority: childPriority,
          priorityReason: childPriorityReason,
          status: 'waiting',
          publicStatusTokenHash: childPublicHash,
          publicTokenExpiresAt: childPublicExpiry,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const [maxSourceEvent] = await tx
        .select({ maxSeq: sql<number>`COALESCE(MAX(${queueEvents.sequence}), 0)::int` })
        .from(queueEvents)
        .where(eq(queueEvents.tokenId, sourceToken.id));

      await tx.insert(queueEvents).values([
        {
          organisationId: sourceToken.organisationId,
          queueSessionId: sourceSession.id,
          tokenId: sourceToken.id,
          eventType: 'token.transferred',
          actorId: params.actorUserId,
          actorRole: params.actorRole,
          fromStatus: 'waiting',
          toStatus: 'transferred',
          reason: params.reason,
          metadataJson: {
            displayCode: sourceToken.displayCode,
            childTokenId: childToken!.id,
            childDisplayCode,
            targetServiceId: targetService.id,
          },
          sequence: (maxSourceEvent?.maxSeq ?? 0) + 1,
        },
        {
          organisationId: sourceToken.organisationId,
          queueSessionId: targetSession.id,
          tokenId: childToken!.id,
          eventType: 'token.created',
          actorId: params.actorUserId,
          actorRole: params.actorRole,
          fromStatus: null,
          toStatus: 'waiting',
          reason: `Transferred from ${sourceToken.displayCode}: ${params.reason}`,
          metadataJson: {
            displayCode: childDisplayCode,
            transferredFromTokenId: sourceToken.id,
          },
          sequence: 1,
        },
      ]);

      const sourceWaiting = await countWaitingInSession(tx, sourceSession.id);
      const sourceActiveCounters = await countActiveCountersForService(
        tx,
        sourceToken.branchId,
        sourceToken.serviceId,
      );
      emittedEvents.push(
        await appendSseEvent(tx, {
          organisationId: sourceToken.organisationId,
          branchId: sourceToken.branchId,
          queueSessionId: sourceSession.id,
          queueSequence: nextSourceEventSeq,
          eventType: 'queue.queue_reordered',
          payload: {
            displayCode: sourceToken.displayCode,
            status: 'transferred',
            waitingCount: sourceWaiting,
            activeCounters: sourceActiveCounters,
            isEstimate: true,
            occurredAt: now.toISOString(),
          },
        }),
      );

      const targetWaiting = await countWaitingInSession(tx, targetSession.id);
      const targetActiveCounters = await countActiveCountersForService(
        tx,
        sourceToken.branchId,
        targetService.id,
      );
      const targetEst = computeEstimatedWait({
        eligibleAhead: targetWaiting,
        avgDurationMinutes: targetService.averageDurationMinutes,
        activeCounters: targetActiveCounters,
      });

      emittedEvents.push(
        await appendSseEvent(tx, {
          organisationId: sourceToken.organisationId,
          branchId: sourceToken.branchId,
          queueSessionId: targetSession.id,
          queueSequence: nextTargetEventSeq,
          eventType: 'queue.token_created',
          payload: {
            displayCode: childDisplayCode,
            status: 'waiting',
            waitingCount: targetWaiting,
            activeCounters: targetActiveCounters,
            estimatedWaitMinutes: targetEst.estimatedWaitMinutes,
            isEstimate: true,
            occurredAt: now.toISOString(),
          },
        }),
      );

      let custUserId: string | null = null;
      if (sourceToken.customerId) {
        const [custMeta] = await tx
          .select({ userId: customers.userId })
          .from(customers)
          .where(eq(customers.id, sourceToken.customerId))
          .limit(1);
        custUserId = custMeta?.userId ?? null;
      }

      await tx.insert(outboxEvents).values({
        organisationId: sourceToken.organisationId,
        eventType: 'token.transferred',
        aggregateType: 'token',
        aggregateId: childToken!.id,
        payloadJson: {
          sourceTokenId: sourceToken.id,
          childTokenId: childToken!.id,
          tokenId: childToken!.id,
          displayCode: childDisplayCode,
          targetServiceId: targetService.id,
          targetCounterId: params.targetCounterId,
          branchId: sourceToken.branchId,
          serviceId: targetService.id,
          branchName: branch?.name ?? '',
          serviceName: targetService.name,
          queueSessionId: targetSession.id,
          customerId: sourceToken.customerId,
          userId: custUserId,
          reason: params.reason,
          publishSse: false,
        },
      });

      return {
        status: 200,
        body: {
          sourceTokenId: sourceToken.id,
          sourceStatus: 'transferred',
          token: {
            id: childToken!.id,
            queueSessionId: targetSession.id,
            displayCode: childDisplayCode,
            status: 'waiting',
            serviceId: targetService.id,
            preferredCounterId: params.targetCounterId,
            publicTrackingUrl: `${params.webOrigin.replace(/\/+$/, '')}/track/${rawChildPublicToken}`,
          },
        },
      };
    },
  );

  return { result, emittedEvents: result.replayed ? [] : emittedEvents };
}

/**
 * Overrides token priority (`branch_manager`, `org_admin`) with mandatory audit reason.
 */
export async function overrideTokenPriorityTx(
  db: Database,
  params: {
    tokenId: string;
    organisationScopeId: string | null;
    actorRole: ActorRole;
    actorUserId: string | null;
    boost: number;
    reason: string;
    now?: Date;
  },
): Promise<{ token: Record<string, unknown>; emittedEvents: EmittedSseEvent[] }> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [peek] = await tx
      .select({ id: tokens.id, organisationId: tokens.organisationId, queueSessionId: tokens.queueSessionId })
      .from(tokens)
      .where(eq(tokens.id, params.tokenId))
      .limit(1);

    if (!peek) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
    }
    if (params.organisationScopeId && peek.organisationId !== params.organisationScopeId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
    }

    const [session] = await tx
      .select()
      .from(queueSessions)
      .where(eq(queueSessions.id, peek.queueSessionId))
      .for('update')
      .limit(1);

    const [tok] = await tx
      .select()
      .from(tokens)
      .where(eq(tokens.id, peek.id))
      .for('update')
      .limit(1);

    if (!tok || !session) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Token not found');
    }
    if (tok.status !== 'waiting') {
      throw new AppError(
        409,
        ERROR_CODES.INVALID_TRANSITION,
        `Cannot override priority when token is '${tok.status}'`,
        { currentStatus: tok.status },
      );
    }

    const newPriority = tok.priority + params.boost;
    const nextVersion = tok.version + 1;
    await tx
      .update(tokens)
      .set({
        priority: newPriority,
        priorityReason: 'staff_override',
        version: nextVersion,
        updatedAt: now,
      })
      .where(eq(tokens.id, tok.id));

    const [maxEvent] = await tx
      .select({ maxSeq: sql<number>`COALESCE(MAX(${queueEvents.sequence}), 0)::int` })
      .from(queueEvents)
      .where(eq(queueEvents.tokenId, tok.id));

    await tx.insert(queueEvents).values({
      organisationId: tok.organisationId,
      queueSessionId: session.id,
      tokenId: tok.id,
      eventType: 'token.priority_overridden',
      actorId: params.actorUserId,
      actorRole: params.actorRole,
      fromStatus: 'waiting',
      toStatus: 'waiting',
      reason: params.reason,
      metadataJson: { previousPriority: tok.priority, newPriority, boost: params.boost },
      sequence: (maxEvent?.maxSeq ?? 0) + 1,
    });

    const nextEventSeq = session.lastEventSequence + 1;
    await tx
      .update(queueSessions)
      .set({ lastEventSequence: nextEventSeq, updatedAt: now })
      .where(eq(queueSessions.id, session.id));

    const waitingCount = await countWaitingInSession(tx, session.id);
    const activeCounters = await countActiveCountersForService(tx, tok.branchId, tok.serviceId);
    const sseEv = await appendSseEvent(tx, {
      organisationId: tok.organisationId,
      branchId: tok.branchId,
      queueSessionId: session.id,
      queueSequence: nextEventSeq,
      eventType: 'queue.queue_reordered',
      payload: {
        displayCode: tok.displayCode,
        status: 'waiting',
        waitingCount,
        activeCounters,
        isEstimate: true,
        occurredAt: now.toISOString(),
      },
    });

    return {
      token: {
        id: tok.id,
        displayCode: tok.displayCode,
        priority: newPriority,
        priorityReason: 'staff_override',
        version: nextVersion,
      },
      emittedEvents: [sseEv],
    };
  });
}

/**
 * Transitions a counter (`open`, `pause`, `close`) and emits SSE counter status events.
 */
export async function updateCounterStatusTx(
  db: Database,
  params: {
    counterId: string;
    targetStatus: 'open' | 'paused' | 'closed';
    organisationScopeId: string | null;
    actorUserId: string | null;
    now?: Date;
  },
): Promise<{ counter: Record<string, unknown>; emittedEvents: EmittedSseEvent[] }> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [counter] = await tx
      .select()
      .from(counters)
      .where(and(eq(counters.id, params.counterId), isNull(counters.deletedAt)))
      .for('update')
      .limit(1);

    if (!counter) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
    }
    if (params.organisationScopeId && counter.organisationId !== params.organisationScopeId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Counter not found');
    }
    if (!counter.active) {
      throw new AppError(409, ERROR_CODES.COUNTER_NOT_OPEN, 'Counter is inactive');
    }
    if (params.targetStatus === 'closed' && counter.activeTokenId !== null) {
      throw new AppError(
        409,
        ERROR_CODES.COUNTER_BUSY,
        'Cannot close counter while holding an active token',
        { activeTokenId: counter.activeTokenId },
      );
    }

    const [updated] = await tx
      .update(counters)
      .set({
        status: params.targetStatus,
        ...(params.targetStatus === 'open' ? { openedAt: now } : {}),
        ...(params.targetStatus === 'open' && !counter.assignedUserId && params.actorUserId
          ? { assignedUserId: params.actorUserId }
          : {}),
        updatedAt: now,
      })
      .where(eq(counters.id, counter.id))
      .returning();

    const [branch] = await tx
      .select({ timezone: branches.timezone })
      .from(branches)
      .where(eq(branches.id, counter.branchId))
      .limit(1);
    const businessDate = computeBusinessDate(now, branch?.timezone ?? 'UTC');

    const mappedServices = await tx
      .select({ serviceId: counterServices.serviceId })
      .from(counterServices)
      .where(eq(counterServices.counterId, counter.id));

    const emittedEvents: EmittedSseEvent[] = [];
    if (mappedServices.length > 0) {
      const sessions = await tx
        .select()
        .from(queueSessions)
        .where(
          and(
            eq(queueSessions.branchId, counter.branchId),
            eq(queueSessions.businessDate, businessDate),
            inArray(
              queueSessions.serviceId,
              mappedServices.map((m) => m.serviceId),
            ),
          ),
        )
        .orderBy(asc(queueSessions.id))
        .for('update');

      for (const s of sessions) {
        const nextSeq = s.lastEventSequence + 1;
        await tx
          .update(queueSessions)
          .set({ lastEventSequence: nextSeq, updatedAt: now })
          .where(eq(queueSessions.id, s.id));

        const activeCounters = await countActiveCountersForService(tx, counter.branchId, s.serviceId);
        const waitingCount = await countWaitingInSession(tx, s.id);
        const [svc] = await tx
          .select({ averageDurationMinutes: services.averageDurationMinutes })
          .from(services)
          .where(eq(services.id, s.serviceId))
          .limit(1);
        const est = computeEstimatedWait({
          eligibleAhead: waitingCount,
          avgDurationMinutes: svc?.averageDurationMinutes ?? 15,
          activeCounters,
        });

        emittedEvents.push(
          await appendSseEvent(tx, {
            organisationId: counter.organisationId,
            branchId: counter.branchId,
            queueSessionId: s.id,
            queueSequence: nextSeq,
            eventType: 'queue.counter_status_changed',
            payload: {
              counterName: counter.name,
              waitingCount,
              activeCounters,
              estimatedWaitMinutes: est.estimatedWaitMinutes,
              isEstimate: true,
              occurredAt: now.toISOString(),
            },
          }),
        );
      }
    }

    return {
      counter: {
        id: updated!.id,
        branchId: updated!.branchId,
        name: updated!.name,
        counterNumber: updated!.counterNumber,
        status: updated!.status,
        activeTokenId: updated!.activeTokenId,
        assignedUserId: updated!.assignedUserId,
        openedAt: updated!.openedAt?.toISOString() ?? null,
      },
      emittedEvents,
    };
  });
}
