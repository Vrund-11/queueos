import type { AppEnv } from '@queueos/config';
import type { Logger } from 'pino';
import { deterministicUuid, type PgPoolLike } from '../db.js';

export interface MailTransporter {
  sendMail(mailOptions: {
    from: string;
    to: string;
    subject: string;
    text: string;
  }): Promise<unknown>;
}

export interface NotificationCopy {
  templateKey: string;
  subject: string;
  body: string;
  sendEmail: boolean;
  sendInApp: boolean;
}

export interface NotificationJobData {
  outboxEventId?: string;
  organisationId: string;
  eventType: string;
  aggregateType?: string;
  aggregateId?: string;
  userId?: string | null;
  customerId?: string | null;
  templateKey?: string;
  dedupKey?: string;
  payload: Record<string, unknown>;
}

function strField(payload: Record<string, unknown>, key: string, fallback = ''): string {
  const value = payload[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

/**
 * Generates deterministic, PII-minimized notification subject/body and channel routing.
 */
export function buildNotificationCopy(input: {
  eventType: string;
  templateKey?: string;
  payload: Record<string, unknown>;
}): NotificationCopy {
  const templateKey = input.templateKey ?? input.eventType;
  const payload = input.payload;
  const branchName = strField(payload, 'branchName', 'QueueOS Branch');
  const serviceName = strField(payload, 'serviceName', 'Service');
  const confirmationCode = strField(payload, 'confirmationCode');
  const displayCode = strField(payload, 'displayCode');
  const counterName = strField(payload, 'counterName', 'your assigned counter');
  const slotStartLocal = strField(payload, 'slotStartLocal');
  const reason = strField(payload, 'reason');

  switch (templateKey) {
    case 'appointment.booked':
    case 'appointment.confirmation':
      return {
        templateKey: 'appointment.confirmation',
        subject: confirmationCode
          ? `Appointment Confirmed (${confirmationCode})`
          : 'Appointment Confirmed',
        body: [
          `Your ${serviceName} appointment at ${branchName} is confirmed.`,
          confirmationCode ? `Confirmation code: ${confirmationCode}.` : '',
          slotStartLocal ? `Scheduled time: ${slotStartLocal}.` : '',
        ]
          .filter(Boolean)
          .join(' '),
        sendEmail: true,
        sendInApp: true,
      };

    case 'appointment.reminder':
      return {
        templateKey: 'appointment.reminder',
        subject: confirmationCode
          ? `Appointment Reminder (${confirmationCode})`
          : 'Upcoming Appointment Reminder',
        body: [
          `Reminder: You have an upcoming ${serviceName} appointment at ${branchName}.`,
          slotStartLocal ? `Scheduled time: ${slotStartLocal}.` : '',
          confirmationCode ? `Confirmation code: ${confirmationCode}.` : '',
        ]
          .filter(Boolean)
          .join(' '),
        sendEmail: true,
        sendInApp: true,
      };

    case 'appointment.cancelled':
      return {
        templateKey: 'appointment.cancelled',
        subject: confirmationCode
          ? `Appointment Cancelled (${confirmationCode})`
          : 'Appointment Cancelled',
        body: [
          `Your ${serviceName} appointment at ${branchName} was cancelled.`,
          reason ? `Reason: ${reason}.` : '',
        ]
          .filter(Boolean)
          .join(' '),
        sendEmail: true,
        sendInApp: true,
      };

    case 'appointment.rescheduled':
      return {
        templateKey: 'appointment.rescheduled',
        subject: confirmationCode
          ? `Appointment Rescheduled (${confirmationCode})`
          : 'Appointment Rescheduled',
        body: [
          `Your ${serviceName} appointment at ${branchName} has been rescheduled.`,
          slotStartLocal ? `New time: ${slotStartLocal}.` : '',
        ]
          .filter(Boolean)
          .join(' '),
        sendEmail: true,
        sendInApp: true,
      };

    case 'appointment.expired':
      return {
        templateKey: 'appointment.expired',
        subject: confirmationCode
          ? `Appointment Expired (${confirmationCode})`
          : 'Appointment Expired',
        body: `Your ${serviceName} appointment at ${branchName} expired because the check-in grace window elapsed.`,
        sendEmail: true,
        sendInApp: true,
      };

    case 'token.created':
    case 'token.checked_in':
      return {
        templateKey: input.eventType,
        subject: displayCode ? `Queue Token Issued (${displayCode})` : 'Queue Token Issued',
        body: `Token ${displayCode || 'issued'} is in the ${serviceName} queue at ${branchName}.`,
        sendEmail: true,
        sendInApp: true,
      };

    case 'token.called':
      return {
        templateKey: 'token.called',
        subject: displayCode ? `Now Calling Token ${displayCode}` : 'Your Token Is Called',
        body: `Token ${displayCode || ''} is now being called to ${counterName} at ${branchName}.`.trim(),
        sendEmail: true,
        sendInApp: true,
      };

    case 'queue.upcoming_turn':
      return {
        templateKey: 'queue.upcoming_turn',
        subject: displayCode
          ? `Your Turn Is Coming Up (${displayCode})`
          : 'Your Turn Is Coming Up',
        body: `Token ${displayCode || ''} is approaching the front of the ${serviceName} queue at ${branchName}.`.trim(),
        sendEmail: true,
        sendInApp: true,
      };

    case 'token.no_show':
      return {
        templateKey: 'token.no_show',
        subject: displayCode ? `Token Marked No-Show (${displayCode})` : 'Token Marked No-Show',
        body: `Token ${displayCode || ''} at ${branchName} was marked as no-show.`,
        sendEmail: true,
        sendInApp: true,
      };

    case 'token.cancelled':
      return {
        templateKey: 'token.cancelled',
        subject: displayCode ? `Queue Token Cancelled (${displayCode})` : 'Queue Token Cancelled',
        body: `Token ${displayCode || ''} at ${branchName} was cancelled.`,
        sendEmail: true,
        sendInApp: true,
      };

    case 'token.transferred':
      return {
        templateKey: 'token.transferred',
        subject: displayCode
          ? `Queue Token Transferred (${displayCode})`
          : 'Queue Token Transferred',
        body: `Token ${displayCode || ''} at ${branchName} was transferred to ${serviceName}.`,
        sendEmail: true,
        sendInApp: true,
      };

    case 'membership.invited': {
      const role = strField(payload, 'role', 'staff');
      const acceptUrl = strField(payload, 'acceptUrl');
      const orgName = strField(payload, 'organisationName', 'QueueOS');
      return {
        templateKey: 'membership.invited',
        subject: `Staff Invitation to ${orgName}`,
        body: [
          `You have been invited to join ${orgName} as ${role}.`,
          acceptUrl ? `Accept your invitation: ${acceptUrl}` : '',
        ]
          .filter(Boolean)
          .join(' '),
        sendEmail: true,
        sendInApp: false,
      };
    }

    default:
      return {
        templateKey,
        subject: `QueueOS Notification (${templateKey})`,
        body: `Update for ${serviceName} at ${branchName}.`,
        sendEmail: false,
        sendInApp: true,
      };
  }
}

export interface RecipientResolution {
  active: boolean;
  reason?: string;
  userId: string | null;
  customerId: string | null;
  email: string | null;
}

function extractEmail(contact: string | null | undefined): string | null {
  if (!contact) return null;
  const trimmed = contact.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : null;
}

/**
 * Verifies organisation, user, and tenant membership status before delivering notifications.
 */
export async function resolveNotificationRecipient(
  pool: PgPoolLike,
  params: {
    organisationId: string;
    userId?: string | null;
    customerId?: string | null;
    email?: string | null;
  },
): Promise<RecipientResolution> {
  const orgRes = await pool.query<{ status: string; deleted_at: Date | null }>(
    `SELECT status, deleted_at
     FROM organisations
     WHERE id = $1
     LIMIT 1`,
    [params.organisationId],
  );
  const org = orgRes.rows[0];
  if (!org || org.status !== 'active' || org.deleted_at !== null) {
    return {
      active: false,
      reason: 'inactive_organisation',
      userId: null,
      customerId: null,
      email: null,
    };
  }

  let resolvedUserId = params.userId ?? null;
  let resolvedEmail: string | null = null;

  if (params.customerId) {
    const custRes = await pool.query<{
      id: string;
      user_id: string | null;
      phone_or_email: string | null;
      deleted_at: Date | null;
    }>(
      `SELECT id, user_id, phone_or_email, deleted_at
       FROM customers
       WHERE id = $1 AND organisation_id = $2
       LIMIT 1`,
      [params.customerId, params.organisationId],
    );
    const cust = custRes.rows[0];
    if (!cust || cust.deleted_at !== null) {
      return {
        active: false,
        reason: 'inactive_customer',
        userId: null,
        customerId: params.customerId,
        email: null,
      };
    }
    resolvedEmail = extractEmail(cust.phone_or_email);
    if (!resolvedUserId && cust.user_id) {
      resolvedUserId = cust.user_id;
    }
  }

  if (resolvedUserId) {
    const userRes = await pool.query<{
      id: string;
      email: string;
      status: string;
      deleted_at: Date | null;
    }>(
      `SELECT id, email, status, deleted_at
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [resolvedUserId],
    );
    const user = userRes.rows[0];
    if (!user || user.status !== 'active' || user.deleted_at !== null) {
      return {
        active: false,
        reason: 'inactive_user',
        userId: resolvedUserId,
        customerId: params.customerId ?? null,
        email: null,
      };
    }

    const memRes = await pool.query<{ status: string }>(
      `SELECT status
       FROM memberships
       WHERE user_id = $1 AND organisation_id = $2`,
      [resolvedUserId, params.organisationId],
    );
    const hasActiveMembership = memRes.rows.some((m) => m.status === 'active');
    if (!hasActiveMembership) {
      return {
        active: false,
        reason: 'inactive_membership',
        userId: resolvedUserId,
        customerId: params.customerId ?? null,
        email: null,
      };
    }

    resolvedEmail = resolvedEmail ?? extractEmail(user.email);
  } else if (!params.customerId && params.email) {
    resolvedEmail = extractEmail(params.email);
    if (!resolvedEmail) {
      return {
        active: false,
        reason: 'invalid_email',
        userId: null,
        customerId: null,
        email: null,
      };
    }
  }

  return {
    active: true,
    userId: resolvedUserId,
    customerId: params.customerId ?? null,
    email: resolvedEmail,
  };
}

export interface NotificationDeliveryResult {
  skipped: boolean;
  reason?: string;
  inAppCreated: boolean;
  emailSent: boolean;
}

/**
 * Processes a notification job: verifies active tenant membership, writes deduped in-app row,
 * and delivers Mailpit SMTP email idempotently.
 */
export async function processNotificationJob(
  pool: PgPoolLike,
  mailer: MailTransporter,
  env: Pick<AppEnv, 'SMTP_FROM'>,
  data: NotificationJobData,
  options: { now?: Date; logger?: Logger } = {},
): Promise<NotificationDeliveryResult> {
  const now = options.now ?? new Date();
  const payloadUserId =
    data.userId ?? (typeof data.payload.userId === 'string' ? data.payload.userId : null);
  const payloadCustomerId =
    data.customerId ??
    (typeof data.payload.customerId === 'string' ? data.payload.customerId : null);
  const payloadEmail =
    typeof data.payload.email === 'string' ? data.payload.email : null;

  if (!payloadUserId && !payloadCustomerId && !payloadEmail) {
    return {
      skipped: true,
      reason: 'no_recipient',
      inAppCreated: false,
      emailSent: false,
    };
  }

  const recipient = await resolveNotificationRecipient(pool, {
    organisationId: data.organisationId,
    userId: payloadUserId,
    customerId: payloadCustomerId,
    email: payloadEmail,
  });

  if (!recipient.active) {
    options.logger?.info(
      {
        organisationId: data.organisationId,
        eventType: data.eventType,
        reason: recipient.reason,
      },
      'Skipped notification for inactive tenant membership or recipient',
    );
    return {
      skipped: true,
      reason: recipient.reason,
      inAppCreated: false,
      emailSent: false,
    };
  }

  const copy = buildNotificationCopy({
    eventType: data.eventType,
    templateKey: data.templateKey,
    payload: data.payload,
  });

  const baseDedup =
    data.dedupKey ?? data.outboxEventId ?? `${data.eventType}:${data.aggregateId ?? 'none'}`;

  let inAppCreated = false;
  if (copy.sendInApp && recipient.userId) {
    const inAppDedupUuid = deterministicUuid(`${baseDedup}:in_app`);
    const insertRes = await pool.query<{ id: string }>(
      `INSERT INTO notifications (
         organisation_id,
         user_id,
         customer_id,
         outbox_event_id,
         channel,
         template_key,
         subject,
         body,
         status,
         sent_at,
         created_at,
         updated_at
       )
       VALUES ($1, $2, $3, $4, 'in_app', $5, $6, $7, 'sent', $8, $8, $8)
       ON CONFLICT (outbox_event_id) DO NOTHING
       RETURNING id`,
      [
        data.organisationId,
        recipient.userId,
        recipient.customerId,
        inAppDedupUuid,
        copy.templateKey,
        copy.subject,
        copy.body,
        now,
      ],
    );
    inAppCreated = insertRes.rows.length > 0;
  }

  let emailSent = false;
  if (copy.sendEmail && recipient.email) {
    const emailDedupUuid = deterministicUuid(`${baseDedup}:email`);

    const existingRes = await pool.query<{ status: string }>(
      `SELECT status
       FROM notifications
       WHERE outbox_event_id = $1
       LIMIT 1`,
      [emailDedupUuid],
    );

    if (existingRes.rows[0]?.status === 'sent') {
      return {
        skipped: false,
        inAppCreated,
        emailSent: false,
      };
    }

    if (existingRes.rows.length === 0) {
      await pool.query(
        `INSERT INTO notifications (
           organisation_id,
           user_id,
           customer_id,
           outbox_event_id,
           channel,
           template_key,
           subject,
           body,
           status,
           created_at,
           updated_at
         )
         VALUES ($1, $2, $3, $4, 'email', $5, $6, $7, 'pending', $8, $8)
         ON CONFLICT (outbox_event_id) DO NOTHING`,
        [
          data.organisationId,
          recipient.userId,
          recipient.customerId,
          emailDedupUuid,
          copy.templateKey,
          copy.subject,
          copy.body,
          now,
        ],
      );
    }

    try {
      await mailer.sendMail({
        from: env.SMTP_FROM,
        to: recipient.email,
        subject: copy.subject,
        text: copy.body,
      });
      await pool.query(
        `UPDATE notifications
         SET status = 'sent',
             sent_at = $2,
             updated_at = $2
         WHERE outbox_event_id = $1`,
        [emailDedupUuid, now],
      );
      emailSent = true;
    } catch (err) {
      await pool
        .query(
          `UPDATE notifications
           SET status = 'failed',
               updated_at = $2
           WHERE outbox_event_id = $1`,
          [emailDedupUuid, now],
        )
        .catch(() => undefined);
      throw err;
    }
  }

  return {
    skipped: false,
    inAppCreated,
    emailSent,
  };
}
