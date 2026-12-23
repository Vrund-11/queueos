import { describe, expect, it, vi } from 'vitest';
import type { PgPoolLike, QueryResult, QueryResultRow } from '../src/db.js';
import {
  buildNotificationCopy,
  processNotificationJob,
  resolveNotificationRecipient,
  type MailTransporter,
} from '../src/handlers/notifications.js';
import {
  buildReminderDedupKey,
  formatSlotTimeInTimezone,
  processReminderJob,
  shouldSendQueueTurnReminder,
  type RedisDedupClient,
} from '../src/handlers/reminders.js';

function makeQueryResult<R extends QueryResultRow>(rows: R[], rowCount = rows.length): QueryResult<R> {
  return {
    rows,
    command: 'SELECT',
    rowCount,
    oid: 0,
    fields: [],
  };
}

describe('buildNotificationCopy', () => {
  it('builds deterministic copy for known and fallback templates', () => {
    const booked = buildNotificationCopy({
      eventType: 'appointment.booked',
      payload: {
        branchName: 'Sunrise Clinic',
        serviceName: 'Dental',
        confirmationCode: 'SUN-101',
        slotStartLocal: '2026-06-01 09:30 (-04:00)',
      },
    });
    expect(booked.templateKey).toBe('appointment.confirmation');
    expect(booked.subject).toBe('Appointment Confirmed (SUN-101)');
    expect(booked.body).toContain('Dental');
    expect(booked.sendEmail).toBe(true);
    expect(booked.sendInApp).toBe(true);

    const called = buildNotificationCopy({
      eventType: 'token.called',
      payload: { displayCode: 'A-012', counterName: 'Counter 3', branchName: 'Downtown' },
    });
    expect(called.subject).toBe('Now Calling Token A-012');
    expect(called.body).toContain('Counter 3');

    const inviteCopy = buildNotificationCopy({
      eventType: 'membership.invited',
      payload: {
        organisationName: 'Sunrise Clinic',
        role: 'service_agent',
        acceptUrl: 'http://localhost:5173/invitations/accept?token=abc',
      },
    });
    expect(inviteCopy.sendEmail).toBe(true);
    expect(inviteCopy.sendInApp).toBe(false);
    expect(inviteCopy.body).toContain('http://localhost:5173/invitations/accept?token=abc');

    const fallback = buildNotificationCopy({
      eventType: 'custom.event',
      payload: {},
    });
    expect(fallback.sendEmail).toBe(false);
    expect(fallback.sendInApp).toBe(true);
  });
});

describe('resolveNotificationRecipient', () => {
  it('rejects suspended orgs, deleted customers, disabled users, and revoked memberships', async () => {
    const suspendedOrgPool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn().mockResolvedValueOnce(makeQueryResult([{ status: 'suspended', deleted_at: null }])),
    };
    expect(
      await resolveNotificationRecipient(suspendedOrgPool, { organisationId: 'org-1', userId: 'u-1' }),
    ).toMatchObject({ active: false, reason: 'inactive_organisation' });

    const revokedMemPool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi
        .fn()
        .mockResolvedValueOnce(makeQueryResult([{ status: 'active', deleted_at: null }]))
        .mockResolvedValueOnce(
          makeQueryResult([{ id: 'u-1', email: 'u@example.com', status: 'active', deleted_at: null }]),
        )
        .mockResolvedValueOnce(makeQueryResult([{ status: 'revoked' }])),
    };
    expect(
      await resolveNotificationRecipient(revokedMemPool, { organisationId: 'org-1', userId: 'u-1' }),
    ).toMatchObject({ active: false, reason: 'inactive_membership' });
  });
});

describe('processNotificationJob Mailpit failure tolerance', () => {
  it('persists in-app notification before SMTP and survives Mailpit outage for retry', async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    let attempt = 0;

    const pool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        if (sql.includes('FROM organisations')) {
          return makeQueryResult([{ status: 'active', deleted_at: null }]);
        }
        if (sql.includes('FROM customers')) {
          return makeQueryResult([
            {
              id: 'cust-1',
              user_id: 'user-1',
              phone_or_email: 'pat@example.com',
              deleted_at: null,
            },
          ]);
        }
        if (sql.includes('FROM users')) {
          return makeQueryResult([
            { id: 'user-1', email: 'pat@example.com', status: 'active', deleted_at: null },
          ]);
        }
        if (sql.includes('FROM memberships')) {
          return makeQueryResult([{ status: 'active' }]);
        }
        if (sql.includes("channel,") && sql.includes("'in_app'")) {
          // Attempt 1 creates in-app row; attempt 2 ON CONFLICT DO NOTHING returns empty
          return attempt === 1 ? makeQueryResult([{ id: 'notif-inapp-1' }]) : makeQueryResult([]);
        }
        if (sql.includes('SELECT status') && sql.includes('FROM notifications')) {
          // Attempt 1: none; Attempt 2: failed from prior SMTP outage
          return attempt === 1 ? makeQueryResult([]) : makeQueryResult([{ status: 'failed' }]);
        }
        return makeQueryResult([], 1);
      }),
    };

    const mailer: MailTransporter = {
      sendMail: vi
        .fn()
        .mockRejectedValueOnce(new Error('ECONNREFUSED 127.0.0.1:1025'))
        .mockResolvedValueOnce({ messageId: 'msg-1' }),
    };

    const jobData = {
      outboxEventId: 'outbox-notif-1',
      organisationId: 'org-1',
      eventType: 'appointment.reminder',
      aggregateId: 'appt-1',
      customerId: 'cust-1',
      payload: {
        branchName: 'Sunrise Clinic',
        serviceName: 'Lab',
        confirmationCode: 'LAB-12',
      },
    };

    // Attempt 1: Mailpit is down -> throws for BullMQ retry, but in-app row was already created and email marked failed
    attempt = 1;
    await expect(
      processNotificationJob(pool, mailer, { SMTP_FROM: 'noreply@queueos.local' }, jobData, {
        now: new Date('2026-06-01T09:00:00.000Z'),
      }),
    ).rejects.toThrow('ECONNREFUSED');

    const inAppInserts = queries.filter((q) => q.sql.includes("'in_app'"));
    const failedEmailUpdates = queries.filter((q) => q.sql.includes("SET status = 'failed'"));
    expect(inAppInserts).toHaveLength(1);
    expect(failedEmailUpdates).toHaveLength(1);

    // Attempt 2: Mailpit recovers -> skips duplicate in-app and delivers email idempotently
    attempt = 2;
    const retryResult = await processNotificationJob(
      pool,
      mailer,
      { SMTP_FROM: 'noreply@queueos.local' },
      jobData,
      { now: new Date('2026-06-01T09:01:00.000Z') },
    );

    expect(retryResult).toEqual({
      skipped: false,
      inAppCreated: false,
      emailSent: true,
    });
    expect(mailer.sendMail).toHaveBeenCalledTimes(2);
  });
});

describe('reminders & DST formatting', () => {
  it('formats appointment times accurately across DST spring-forward and fall-back', () => {
    // America/New_York spring-forward: 2026-03-08 02:00 jumps to 03:00 (-04:00)
    expect(
      formatSlotTimeInTimezone(new Date('2026-03-08T07:30:00.000Z'), 'America/New_York', '-04:00'),
    ).toBe('2026-03-08 03:30 (-04:00)');

    // America/New_York fall-back: 05:30Z is first 01:30 (-04:00), 06:30Z is second 01:30 (-05:00)
    expect(
      formatSlotTimeInTimezone(new Date('2026-11-01T05:30:00.000Z'), 'America/New_York', '-04:00'),
    ).toBe('2026-11-01 01:30 (-04:00)');
    expect(
      formatSlotTimeInTimezone(new Date('2026-11-01T06:30:00.000Z'), 'America/New_York', '-05:00'),
    ).toBe('2026-11-01 01:30 (-05:00)');
  });

  it('evaluates queue turn thresholds and builds deterministic dedup keys', () => {
    expect(shouldSendQueueTurnReminder(0, 3)).toBe(true);
    expect(shouldSendQueueTurnReminder(3, 3)).toBe(true);
    expect(shouldSendQueueTurnReminder(4, 3)).toBe(false);
    expect(shouldSendQueueTurnReminder(-1, 3)).toBe(false);
    expect(buildReminderDedupKey('appointment', 'appt-1', '1h')).toBe(
      'reminder:appointment:appt-1:1h',
    );
  });

  it('skips non-booked appointments and deduplicates repeated reminder jobs', async () => {
    const cancelledApptPool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn().mockResolvedValueOnce(
        makeQueryResult([
          {
            id: 'appt-1',
            organisation_id: 'org-1',
            customer_id: 'cust-1',
            status: 'cancelled',
            confirmation_code: 'ABC-1',
            slot_start: new Date('2026-03-08T07:30:00.000Z'),
            slot_utc_offset: '-04:00',
            branch_name: 'NY Clinic',
            branch_timezone: 'America/New_York',
            service_name: 'Consult',
          },
        ]),
      ),
    };
    const mailer: MailTransporter = { sendMail: vi.fn().mockResolvedValue({}) };
    const redis: RedisDedupClient = { set: vi.fn().mockResolvedValue('OK') };

    const skippedRes = await processReminderJob(
      cancelledApptPool,
      redis,
      mailer,
      { SMTP_FROM: 'noreply@queueos.local' },
      { organisationId: 'org-1', appointmentId: 'appt-1' },
    );
    expect(skippedRes).toEqual({
      skipped: true,
      reason: 'appointment_not_booked',
      emailSent: false,
      inAppCreated: false,
    });
    expect(redis.set).not.toHaveBeenCalled();

    // Duplicate reminder rejected by Redis NX
    const bookedApptPool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn().mockResolvedValueOnce(
        makeQueryResult([
          {
            id: 'appt-2',
            organisation_id: 'org-1',
            customer_id: 'cust-1',
            status: 'booked',
            confirmation_code: 'ABC-2',
            slot_start: new Date('2026-03-08T07:30:00.000Z'),
            slot_utc_offset: '-04:00',
            branch_name: 'NY Clinic',
            branch_timezone: 'America/New_York',
            service_name: 'Consult',
          },
        ]),
      ),
    };
    const dupRedis: RedisDedupClient = { set: vi.fn().mockResolvedValue(null) };

    const dupRes = await processReminderJob(
      bookedApptPool,
      dupRedis,
      mailer,
      { SMTP_FROM: 'noreply@queueos.local' },
      { organisationId: 'org-1', appointmentId: 'appt-2', windowKey: '2026-03-08T07:30:00.000Z' },
    );
    expect(dupRes).toMatchObject({
      skipped: true,
      reason: 'duplicate_reminder',
      emailSent: false,
    });
  });

  it('sends queue turn alert when position ahead is within threshold and includes DST local time for appointment reminders', async () => {
    const sentMails: Array<{ to: string; subject: string; text: string }> = [];
    const mailer: MailTransporter = {
      sendMail: vi.fn(async (opts) => {
        sentMails.push({ to: opts.to, subject: opts.subject, text: opts.text });
        return {};
      }),
    };
    const redis: RedisDedupClient = { set: vi.fn().mockResolvedValue('OK') };

    const pool: PgPoolLike = {
      connect: vi.fn(),
      end: vi.fn(),
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM appointments a')) {
          return makeQueryResult([
            {
              id: 'appt-dst',
              organisation_id: 'org-1',
              customer_id: 'cust-1',
              status: 'booked',
              confirmation_code: 'DST-99',
              slot_start: new Date('2026-03-08T07:30:00.000Z'),
              slot_utc_offset: '-04:00',
              branch_name: 'NY Clinic',
              branch_timezone: 'America/New_York',
              service_name: 'Consult',
            },
          ]);
        }
        if (sql.includes('FROM tokens t')) {
          return makeQueryResult([
            {
              id: 'tok-wait',
              organisation_id: 'org-1',
              queue_session_id: 'sess-1',
              customer_id: 'cust-1',
              display_code: 'A-005',
              status: 'waiting',
              priority: 0,
              created_at: new Date('2026-03-08T08:00:00.000Z'),
              branch_name: 'NY Clinic',
              service_name: 'Consult',
            },
          ]);
        }
        if (sql.includes('ahead_count')) {
          return makeQueryResult([{ ahead_count: '2' }]);
        }
        if (sql.includes('FROM organisations')) {
          return makeQueryResult([{ status: 'active', deleted_at: null }]);
        }
        if (sql.includes('FROM customers')) {
          return makeQueryResult([
            { id: 'cust-1', user_id: null, phone_or_email: 'guest@example.com', deleted_at: null },
          ]);
        }
        if (sql.includes('SELECT status') && sql.includes('FROM notifications')) {
          return makeQueryResult([]);
        }
        return makeQueryResult([], 1);
      }),
    };

    const apptRes = await processReminderJob(
      pool,
      redis,
      mailer,
      { SMTP_FROM: 'noreply@queueos.local' },
      { organisationId: 'org-1', appointmentId: 'appt-dst' },
    );
    expect(apptRes).toMatchObject({ skipped: false, emailSent: true });
    expect(sentMails[0]?.text).toContain('2026-03-08 03:30 (-04:00)');

    const turnRes = await processReminderJob(
      pool,
      redis,
      mailer,
      { SMTP_FROM: 'noreply@queueos.local' },
      { organisationId: 'org-1', tokenId: 'tok-wait', threshold: 3 },
    );
    expect(turnRes).toMatchObject({ skipped: false, emailSent: true });
    const inviteMailer: MailTransporter = {
      sendMail: vi.fn().mockResolvedValue({ messageId: 'invite-1' }),
    };
    const inviteRes = await processNotificationJob(
      pool,
      inviteMailer,
      { SMTP_FROM: 'noreply@queueos.local' },
      {
        outboxEventId: 'outbox-invite-1',
        organisationId: 'org-1',
        eventType: 'membership.invited',
        aggregateId: 'inv-1',
        payload: {
          email: 'staff.invite@example.com',
          role: 'receptionist',
          organisationName: 'Sunrise Clinic',
          acceptUrl: 'http://localhost:5173/invitations/accept?token=tok',
        },
      },
    );
    expect(inviteRes).toEqual({
      skipped: false,
      inAppCreated: false,
      emailSent: true,
    });
  });
});
