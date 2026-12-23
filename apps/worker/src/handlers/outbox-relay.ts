import type { Logger } from 'pino';
import { type PgPoolLike, withTransaction } from '../db.js';
import { persistToDlq, redactErrorMessage, type RedisDlqClient } from '../dlq.js';
import type { AnalyticsJobData } from './analytics.js';
import type { NotificationJobData } from './notifications.js';
import type { ReminderJobData } from './reminders.js';

export const DEFAULT_OUTBOX_BATCH_SIZE = 100;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_PROCESSING_LEASE_MS = 30_000;
export const DEFAULT_APPOINTMENT_REMINDER_LEAD_MINUTES = 60;

export interface OutboxEventRow {
  id: string;
  organisation_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload_json: Record<string, unknown>;
  attempts: number;
}

export interface RedisOutboxClient extends RedisDlqClient {
  publish(channel: string, message: string): Promise<number>;
}

export interface OutboxTargetQueues {
  notifications: {
    add(name: string, data: NotificationJobData, opts?: { jobId?: string }): Promise<unknown>;
  };
  reminders: {
    add(
      name: string,
      data: ReminderJobData,
      opts?: { jobId?: string; delay?: number },
    ): Promise<unknown>;
  };
  analytics?: {
    add(name: string, data: AnalyticsJobData, opts?: { jobId?: string }): Promise<unknown>;
  };
}

export interface OutboxDispatchPlan {
  sse?: {
    channel: string;
    message: string;
  };
  notification?: {
    jobId: string;
    data: NotificationJobData;
  };
  reminders: Array<{
    jobId: string;
    delayMs?: number;
    data: ReminderJobData;
  }>;
  analytics?: {
    jobId: string;
    data: AnalyticsJobData;
  };
}

const NOTIFICATION_EVENT_TYPES = new Set([
  'appointment.booked',
  'appointment.confirmation',
  'appointment.reminder',
  'appointment.cancelled',
  'appointment.rescheduled',
  'appointment.expired',
  'token.created',
  'token.checked_in',
  'token.called',
  'token.no_show',
  'token.cancelled',
  'token.transferred',
  'queue.upcoming_turn',
  'membership.invited',
]);

/**
 * Computes exponential backoff delay in milliseconds (`1s -> 2s -> 4s -> 8s -> 16s`).
 */
export function computeOutboxBackoffMs(attempt: number): number {
  const clamped = Math.max(1, attempt);
  return 1000 * 2 ** (clamped - 1);
}

function getString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function parseInstantMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Maps an `outbox_events` row into Redis SSE pub/sub and idempotent BullMQ downstream jobs.
 */
export function routeOutboxEvent(
  event: OutboxEventRow,
  options: { now?: Date; reminderLeadMinutes?: number } = {},
): OutboxDispatchPlan {
  const now = options.now ?? new Date();
  const payload = event.payload_json ?? {};
  const branchId = getString(payload, 'branchId');
  const queueSessionId = getString(payload, 'queueSessionId');
  const userId = getString(payload, 'userId') ?? null;
  const customerId = getString(payload, 'customerId') ?? null;
  const recipientEmail = getString(payload, 'email') ?? null;

  const plan: OutboxDispatchPlan = {
    reminders: [],
  };

  if (payload.publishSse !== false && queueSessionId && payload.ssePayload) {
    const sseObj =
      typeof payload.ssePayload === 'string'
        ? (JSON.parse(payload.ssePayload) as Record<string, unknown>)
        : (payload.ssePayload as Record<string, unknown>);
    const seq =
      typeof sseObj.sequence === 'number'
        ? sseObj.sequence
        : typeof payload.queueSequence === 'number'
          ? payload.queueSequence
          : 0;
    const eventType =
      typeof sseObj.eventType === 'string' ? sseObj.eventType : 'queue.queue_reordered';
    plan.sse = {
      channel: `queueos:sse:${queueSessionId}`,
      message: JSON.stringify({
        id: `${queueSessionId}:${seq}`,
        eventType,
        payload: sseObj,
      }),
    };
  }

  if (
    payload.notify !== false &&
    NOTIFICATION_EVENT_TYPES.has(event.event_type) &&
    (userId !== null || customerId !== null || recipientEmail !== null)
  ) {
    plan.notification = {
      jobId: event.id,
      data: {
        outboxEventId: event.id,
        organisationId: event.organisation_id,
        eventType: event.event_type,
        aggregateType: event.aggregate_type,
        aggregateId: event.aggregate_id,
        userId,
        customerId,
        payload,
      },
    };
  }

  if (event.event_type === 'appointment.booked' || event.event_type === 'appointment.rescheduled') {
    const appointmentId = getString(payload, 'appointmentId') ?? event.aggregate_id;
    const slotStartMs = parseInstantMs(payload.slotStart ?? payload.slotStartUtc);
    const explicitReminderMs = parseInstantMs(payload.reminderAt);
    const leadMinutes =
      typeof options.reminderLeadMinutes === 'number'
        ? options.reminderLeadMinutes
        : DEFAULT_APPOINTMENT_REMINDER_LEAD_MINUTES;

    let reminderTargetMs: number | null = explicitReminderMs;
    if (reminderTargetMs === null && slotStartMs !== null) {
      reminderTargetMs = slotStartMs - leadMinutes * 60_000;
    }

    if (reminderTargetMs !== null && (slotStartMs === null || slotStartMs > now.getTime())) {
      const delayMs = Math.max(0, reminderTargetMs - now.getTime());
      plan.reminders.push({
        jobId: `reminder_${event.id}`,
        delayMs,
        data: {
          kind: 'appointment_reminder',
          outboxEventId: event.id,
          organisationId: event.organisation_id,
          appointmentId,
          windowKey:
            typeof payload.slotStartUtc === 'string'
              ? payload.slotStartUtc
              : typeof payload.slotStart === 'string'
                ? payload.slotStart
                : 'upcoming',
          payload,
        },
      });
    }
  }

  const upcomingTurnTokenId =
    getString(payload, 'upcomingTurnTokenId') ??
    (event.event_type === 'queue.upcoming_turn'
      ? getString(payload, 'tokenId') ?? event.aggregate_id
      : undefined);

  if (upcomingTurnTokenId) {
    plan.reminders.push({
      jobId: `turn-reminder_${event.id}`,
      data: {
        kind: 'queue_turn_reminder',
        outboxEventId: event.id,
        organisationId: event.organisation_id,
        tokenId: upcomingTurnTokenId,
        payload,
      },
    });
  }

  if (payload.triggerAnalytics === true && branchId) {
    plan.analytics = {
      jobId: `analytics_${event.id}`,
      data: {
        organisationId: event.organisation_id,
        branchId,
        ...(getString(payload, 'businessDate')
          ? { businessDate: getString(payload, 'businessDate') }
          : {}),
      },
    };
  }

  return plan;
}

export interface OutboxRelayResult {
  claimed: number;
  published: number;
  retried: number;
  deadLettered: number;
}

/**
 * Claims pending/retryable rows from `outbox_events` (`FOR UPDATE SKIP LOCKED`), publishes SSE
 * updates to Redis Pub/Sub, enqueues downstream BullMQ jobs idempotently, and handles
 * exponential backoff + DLQ capture on exhausted attempts.
 */
export async function processOutboxRelayBatch(
  deps: {
    pool: PgPoolLike;
    redis: RedisOutboxClient;
    queues: OutboxTargetQueues;
    logger?: Logger;
  },
  options: {
    now?: Date;
    batchSize?: number;
    maxAttempts?: number;
    reminderLeadMinutes?: number;
  } = {},
): Promise<OutboxRelayResult> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_OUTBOX_BATCH_SIZE;
  const maxAttempts = options.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS;
  const leaseUntil = new Date(now.getTime() + OUTBOX_PROCESSING_LEASE_MS);

  const claimedRows = await withTransaction(deps.pool, async (client) => {
    const selected = await client.query<OutboxEventRow>(
      `SELECT
         id,
         organisation_id,
         event_type,
         aggregate_type,
         aggregate_id,
         payload_json,
         attempts
       FROM outbox_events
       WHERE (
         status IN ('pending', 'failed')
         OR (status = 'processing' AND available_at <= $1)
       )
         AND attempts < $2
         AND available_at <= $1
       ORDER BY created_at ASC, id ASC
       LIMIT $3
       FOR UPDATE SKIP LOCKED`,
      [now, maxAttempts, batchSize],
    );

    if (selected.rows.length === 0) {
      return [];
    }

    const ids = selected.rows.map((r) => r.id);
    await client.query(
      `UPDATE outbox_events
       SET status = 'processing',
           available_at = $2
       WHERE id = ANY($1::uuid[])`,
      [ids, leaseUntil],
    );

    return selected.rows;
  });

  if (claimedRows.length === 0) {
    return { claimed: 0, published: 0, retried: 0, deadLettered: 0 };
  }

  let published = 0;
  let retried = 0;
  let deadLettered = 0;

  for (const event of claimedRows) {
    try {
      const plan = routeOutboxEvent(event, {
        now,
        reminderLeadMinutes: options.reminderLeadMinutes,
      });

      if (plan.sse) {
        await deps.redis.publish(plan.sse.channel, plan.sse.message);
      }

      if (plan.notification) {
        await deps.queues.notifications.add(event.event_type, plan.notification.data, {
          jobId: plan.notification.jobId,
        });
      }

      for (const rem of plan.reminders) {
        await deps.queues.reminders.add(
          rem.data.kind ?? 'reminder',
          rem.data,
          {
            jobId: rem.jobId,
            ...(rem.delayMs !== undefined && rem.delayMs > 0 ? { delay: rem.delayMs } : {}),
          },
        );
      }

      if (plan.analytics && deps.queues.analytics) {
        await deps.queues.analytics.add('analytics-rollup', plan.analytics.data, {
          jobId: plan.analytics.jobId,
        });
      }

      await deps.pool.query(
        `UPDATE outbox_events
         SET status = 'published',
             published_at = $2,
             last_error = NULL
         WHERE id = $1`,
        [event.id, now],
      );
      published += 1;
    } catch (err) {
      const nextAttempts = event.attempts + 1;
      const redactedError = redactErrorMessage(err);
      const exhausted = nextAttempts >= maxAttempts;

      if (exhausted) {
        await deps.pool.query(
          `UPDATE outbox_events
           SET status = 'failed',
               attempts = $2,
               last_error = $3
           WHERE id = $1`,
          [event.id, nextAttempts, redactedError],
        );

        await persistToDlq(deps.redis, {
          source: 'outbox-relay',
          queue: 'outbox-relay',
          jobId: event.id,
          eventType: event.event_type,
          organisationId: event.organisation_id,
          attempts: nextAttempts,
          error: err,
          payload: event.payload_json,
          failedAt: now,
        }).catch((dlqErr) => {
          deps.logger?.error(
            { err: dlqErr, outboxEventId: event.id },
            'Failed to persist exhausted outbox event to DLQ',
          );
        });

        deps.logger?.error(
          {
            outboxEventId: event.id,
            eventType: event.event_type,
            attempts: nextAttempts,
            error: redactedError,
          },
          'Outbox event exhausted retries and moved to DLQ',
        );
        deadLettered += 1;
      } else {
        const nextAvailableAt = new Date(now.getTime() + computeOutboxBackoffMs(nextAttempts));
        await deps.pool.query(
          `UPDATE outbox_events
           SET status = 'failed',
               attempts = $2,
               last_error = $3,
               available_at = $4
           WHERE id = $1`,
          [event.id, nextAttempts, redactedError, nextAvailableAt],
        );

        deps.logger?.warn(
          {
            outboxEventId: event.id,
            eventType: event.event_type,
            attempts: nextAttempts,
            nextAvailableAt: nextAvailableAt.toISOString(),
            error: redactedError,
          },
          'Outbox dispatch failed; scheduled retry with exponential backoff',
        );
        retried += 1;
      }
    }
  }

  return {
    claimed: claimedRows.length,
    published,
    retried,
    deadLettered,
  };
}
