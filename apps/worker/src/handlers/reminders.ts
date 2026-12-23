import type { AppEnv } from '@queueos/config';
import type { Logger } from 'pino';
import type { PgPoolLike } from '../db.js';
import { processNotificationJob, type MailTransporter } from './notifications.js';

export const DEFAULT_QUEUE_TURN_THRESHOLD = 3;

export interface ReminderJobData {
  kind?: 'appointment_reminder' | 'queue_turn_reminder';
  outboxEventId?: string;
  organisationId: string;
  appointmentId?: string;
  tokenId?: string;
  threshold?: number;
  windowKey?: string;
  payload?: Record<string, unknown>;
}

export interface RedisDedupClient {
  set(
    key: string,
    value: string,
    expiryMode: 'EX',
    time: number,
    setMode: 'NX',
  ): Promise<'OK' | null>;
}

/**
 * Builds a deterministic deduplication key for appointment or queue-turn reminders.
 */
export function buildReminderDedupKey(
  kind: 'appointment' | 'queue_turn',
  targetId: string,
  qualifier = 'default',
): string {
  return `reminder:${kind}:${targetId}:${qualifier}`;
}

/**
 * Evaluates whether a waiting token is close enough to the front to emit an upcoming-turn reminder.
 */
export function shouldSendQueueTurnReminder(
  positionAhead: number,
  threshold = DEFAULT_QUEUE_TURN_THRESHOLD,
): boolean {
  return positionAhead >= 0 && positionAhead <= threshold;
}

/**
 * Formats an instant into local `YYYY-MM-DD HH:mm (offset)` using the branch's IANA timezone,
 * preserving accurate local wall-clock time across DST transitions.
 */
export function formatSlotTimeInTimezone(
  instant: Date,
  timeZone: string,
  utcOffset?: string,
): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(instant);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const hour = get('hour') === '24' ? '00' : get('hour');
    const local = `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`;
    return utcOffset ? `${local} (${utcOffset})` : local;
  } catch {
    const iso = instant.toISOString();
    return utcOffset ? `${iso} (${utcOffset})` : iso;
  }
}

export interface ReminderResult {
  skipped: boolean;
  reason?: string;
  dedupKey?: string;
  emailSent: boolean;
  inAppCreated: boolean;
}

/**
 * Sends idempotent appointment reminders (only when still `booked`) and upcoming queue-turn reminders
 * after verifying active customer/tenant membership and dedup keys.
 */
export async function processReminderJob(
  pool: PgPoolLike,
  redis: RedisDedupClient | null,
  mailer: MailTransporter,
  env: Pick<AppEnv, 'SMTP_FROM'>,
  data: ReminderJobData,
  options: { now?: Date; logger?: Logger } = {},
): Promise<ReminderResult> {
  const now = options.now ?? new Date();
  const payload = data.payload ?? {};
  const appointmentId =
    data.appointmentId ??
    (typeof payload.appointmentId === 'string' ? payload.appointmentId : undefined);
  const tokenId =
    data.tokenId ?? (typeof payload.tokenId === 'string' ? payload.tokenId : undefined);

  const kind: 'appointment_reminder' | 'queue_turn_reminder' =
    data.kind ?? (appointmentId ? 'appointment_reminder' : 'queue_turn_reminder');

  if (kind === 'appointment_reminder' && appointmentId) {
    const apptRes = await pool.query<{
      id: string;
      organisation_id: string;
      customer_id: string;
      status: string;
      confirmation_code: string;
      slot_start: Date;
      slot_utc_offset: string;
      branch_name: string;
      branch_timezone: string;
      service_name: string;
    }>(
      `SELECT
         a.id,
         a.organisation_id,
         a.customer_id,
         a.status,
         a.confirmation_code,
         a.slot_start,
         a.slot_utc_offset,
         b.name AS branch_name,
         b.timezone AS branch_timezone,
         s.name AS service_name
       FROM appointments a
       INNER JOIN branches b ON b.id = a.branch_id
       INNER JOIN services s ON s.id = a.service_id
       WHERE a.id = $1 AND a.organisation_id = $2
       LIMIT 1`,
      [appointmentId, data.organisationId],
    );

    const appt = apptRes.rows[0];
    if (!appt) {
      return { skipped: true, reason: 'appointment_not_found', emailSent: false, inAppCreated: false };
    }
    if (appt.status !== 'booked') {
      return { skipped: true, reason: 'appointment_not_booked', emailSent: false, inAppCreated: false };
    }

    const dedupKey = buildReminderDedupKey('appointment', appt.id, data.windowKey ?? 'upcoming');
    if (redis) {
      const acquired = await redis.set(`queueos:dedup:${dedupKey}`, '1', 'EX', 86_400, 'NX');
      if (acquired !== 'OK') {
        return { skipped: true, reason: 'duplicate_reminder', dedupKey, emailSent: false, inAppCreated: false };
      }
    }

    const delivered = await processNotificationJob(
      pool,
      mailer,
      env,
      {
        outboxEventId: data.outboxEventId,
        organisationId: appt.organisation_id,
        eventType: 'appointment.reminder',
        templateKey: 'appointment.reminder',
        aggregateType: 'appointment',
        aggregateId: appt.id,
        customerId: appt.customer_id,
        dedupKey,
        payload: {
          ...payload,
          appointmentId: appt.id,
          confirmationCode: appt.confirmation_code,
          branchName: appt.branch_name,
          serviceName: appt.service_name,
          slotStartLocal:
            typeof payload.slotStartLocal === 'string'
              ? payload.slotStartLocal
              : formatSlotTimeInTimezone(
                  new Date(appt.slot_start),
                  appt.branch_timezone ?? 'UTC',
                  appt.slot_utc_offset,
                ),
        },
      },
      { now, logger: options.logger },
    );

    return {
      skipped: delivered.skipped,
      reason: delivered.reason,
      dedupKey,
      emailSent: delivered.emailSent,
      inAppCreated: delivered.inAppCreated,
    };
  }

  if (kind === 'queue_turn_reminder' && tokenId) {
    const tokRes = await pool.query<{
      id: string;
      organisation_id: string;
      queue_session_id: string;
      customer_id: string | null;
      display_code: string;
      status: string;
      priority: number;
      created_at: Date;
      branch_name: string;
      service_name: string;
    }>(
      `SELECT
         t.id,
         t.organisation_id,
         t.queue_session_id,
         t.customer_id,
         t.display_code,
         t.status,
         t.priority,
         t.created_at,
         b.name AS branch_name,
         s.name AS service_name
       FROM tokens t
       INNER JOIN branches b ON b.id = t.branch_id
       INNER JOIN services s ON s.id = t.service_id
       WHERE t.id = $1 AND t.organisation_id = $2
       LIMIT 1`,
      [tokenId, data.organisationId],
    );

    const tok = tokRes.rows[0];
    if (!tok) {
      return { skipped: true, reason: 'token_not_found', emailSent: false, inAppCreated: false };
    }
    if (tok.status !== 'waiting') {
      return { skipped: true, reason: 'token_not_waiting', emailSent: false, inAppCreated: false };
    }

    const aheadRes = await pool.query<{ ahead_count: string }>(
      `SELECT COUNT(*)::text AS ahead_count
       FROM tokens
       WHERE queue_session_id = $1
         AND status = 'waiting'
         AND (
           priority > $2
           OR (priority = $2 AND (created_at < $3 OR (created_at = $3 AND id < $4)))
         )`,
      [tok.queue_session_id, tok.priority, tok.created_at, tok.id],
    );
    const positionAhead = Number(aheadRes.rows[0]?.ahead_count ?? 0);
    const threshold = data.threshold ?? DEFAULT_QUEUE_TURN_THRESHOLD;

    if (!shouldSendQueueTurnReminder(positionAhead, threshold)) {
      return { skipped: true, reason: 'above_turn_threshold', emailSent: false, inAppCreated: false };
    }

    const dedupKey = buildReminderDedupKey('queue_turn', tok.id, `pos-${threshold}`);
    if (redis) {
      const acquired = await redis.set(`queueos:dedup:${dedupKey}`, '1', 'EX', 86_400, 'NX');
      if (acquired !== 'OK') {
        return { skipped: true, reason: 'duplicate_reminder', dedupKey, emailSent: false, inAppCreated: false };
      }
    }

    const delivered = await processNotificationJob(
      pool,
      mailer,
      env,
      {
        outboxEventId: data.outboxEventId,
        organisationId: tok.organisation_id,
        eventType: 'queue.upcoming_turn',
        templateKey: 'queue.upcoming_turn',
        aggregateType: 'token',
        aggregateId: tok.id,
        customerId: tok.customer_id,
        dedupKey,
        payload: {
          ...payload,
          tokenId: tok.id,
          displayCode: tok.display_code,
          positionAhead,
          branchName: tok.branch_name,
          serviceName: tok.service_name,
        },
      },
      { now, logger: options.logger },
    );

    return {
      skipped: delivered.skipped,
      reason: delivered.reason,
      dedupKey,
      emailSent: delivered.emailSent,
      inAppCreated: delivered.inAppCreated,
    };
  }

  return { skipped: true, reason: 'missing_target_id', emailSent: false, inAppCreated: false };
}
