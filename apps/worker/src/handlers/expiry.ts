import type { Logger } from 'pino';
import { type PgPoolLike, withTransaction } from '../db.js';

export const DEFAULT_CHECKIN_LATE_GRACE_MINUTES = 15;
export const DEFAULT_NO_SHOW_GRACE_SECONDS = 180;
export const DEFAULT_EXPIRY_BATCH_SIZE = 100;

/**
 * Checks whether an appointment in `booked` status has exceeded its check-in late grace window.
 */
export function isAppointmentPastGraceWindow(
  slotEnd: Date,
  graceMinutes: number,
  now: Date,
): boolean {
  const effectiveGrace = Math.max(0, graceMinutes);
  return now.getTime() > slotEnd.getTime() + effectiveGrace * 60_000;
}

/**
 * Checks whether a `called` token has reached or exceeded its no-show grace window.
 */
export function isCalledTokenPastGraceWindow(
  calledAt: Date,
  graceSeconds: number,
  now: Date,
): boolean {
  const effectiveGrace = Math.max(0, graceSeconds);
  return now.getTime() >= calledAt.getTime() + effectiveGrace * 1000;
}

/**
 * Formats a UTC instant into `YYYY-MM-DD` in the given IANA timezone.
 */
export function getLocalDateInTimezone(instant: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(instant);
  } catch {
    return instant.toISOString().slice(0, 10);
  }
}

/**
 * Determines whether an unserved token is stale (past explicit expiry, closed session, or past branch business date).
 */
export function isTokenStaleEndOfDay(params: {
  businessDate: string;
  branchTimezone: string;
  now: Date;
  expiresAt?: Date | null;
  sessionStatus?: string;
}): boolean {
  if (params.expiresAt && params.now.getTime() >= params.expiresAt.getTime()) {
    return true;
  }
  if (params.sessionStatus === 'closed') {
    return true;
  }
  const branchLocalToday = getLocalDateInTimezone(params.now, params.branchTimezone);
  return branchLocalToday > params.businessDate;
}

export interface TokenExpiryTransition {
  toStatus: 'cancelled' | 'no_show' | 'abandoned';
  eventType: 'token.cancelled' | 'token.no_show' | 'token.abandoned';
  reason: string;
}

/**
 * Maps an unserved token status to its valid terminal status during end-of-day expiry.
 */
export function tokenTerminalStatusForExpiry(currentStatus: string): TokenExpiryTransition | null {
  switch (currentStatus) {
    case 'booked':
    case 'checked_in':
    case 'waiting':
      return {
        toStatus: 'cancelled',
        eventType: 'token.cancelled',
        reason: 'end_of_day_expired',
      };
    case 'called':
      return {
        toStatus: 'no_show',
        eventType: 'token.no_show',
        reason: 'end_of_day_expired',
      };
    case 'serving':
      return {
        toStatus: 'abandoned',
        eventType: 'token.abandoned',
        reason: 'end_of_day_expired',
      };
    default:
      return null;
  }
}

export interface ExpiryResult {
  expiredAppointments: number;
  noShowTokens: number;
  expiredTokens: number;
}

interface CandidateAppointmentRow {
  id: string;
  organisation_id: string;
  branch_id: string;
  service_id: string;
  customer_id: string;
  slot_bucket_id: string;
  confirmation_code: string;
}

interface LockedTokenRow {
  id: string;
  organisation_id: string;
  branch_id: string;
  service_id: string;
  queue_session_id: string;
  appointment_id: string | null;
  customer_id: string | null;
  counter_id: string | null;
  display_code: string;
  status: string;
  close_session: boolean;
}

async function expireOverdueAppointments(
  pool: PgPoolLike,
  now: Date,
  batchSize: number,
): Promise<number> {
  const candidates = await pool.query<{ id: string; slot_bucket_id: string }>(
    `SELECT a.id, a.slot_bucket_id
     FROM appointments a
     LEFT JOIN queue_policies sp
       ON sp.branch_id = a.branch_id AND sp.service_id = a.service_id AND sp.active = true
     LEFT JOIN queue_policies bp
       ON bp.branch_id = a.branch_id AND bp.service_id IS NULL AND bp.active = true
     WHERE a.status = 'booked'
       AND a.slot_end + make_interval(mins => COALESCE(sp.checkin_late_grace_minutes, bp.checkin_late_grace_minutes, $3)) < $1
     ORDER BY a.slot_end ASC, a.id ASC
     LIMIT $2`,
    [now, batchSize, DEFAULT_CHECKIN_LATE_GRACE_MINUTES],
  );

  if (candidates.rows.length === 0) {
    return 0;
  }

  const candidateIds = candidates.rows.map((r) => r.id);
  const candidateBucketIds = [...new Set(candidates.rows.map((r) => r.slot_bucket_id))].sort();

  return withTransaction(pool, async (client) => {
    // Canonical lock order: slot_buckets -> appointments -> tokens
    const lockedBuckets = await client.query<{ id: string }>(
      `SELECT id
       FROM slot_buckets
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [candidateBucketIds],
    );
    if (lockedBuckets.rows.length === 0) {
      return 0;
    }
    const lockedBucketIds = lockedBuckets.rows.map((r) => r.id);

    const lockedAppointments = await client.query<CandidateAppointmentRow>(
      `SELECT
         a.id,
         a.organisation_id,
         a.branch_id,
         a.service_id,
         a.customer_id,
         a.slot_bucket_id,
         a.confirmation_code
       FROM appointments a
       LEFT JOIN queue_policies sp
         ON sp.branch_id = a.branch_id AND sp.service_id = a.service_id AND sp.active = true
       LEFT JOIN queue_policies bp
         ON bp.branch_id = a.branch_id AND bp.service_id IS NULL AND bp.active = true
       WHERE a.id = ANY($1::uuid[])
         AND a.slot_bucket_id = ANY($2::uuid[])
         AND a.status = 'booked'
         AND a.slot_end + make_interval(mins => COALESCE(sp.checkin_late_grace_minutes, bp.checkin_late_grace_minutes, $4)) < $3
       ORDER BY a.id ASC
       FOR UPDATE OF a SKIP LOCKED`,
      [candidateIds, lockedBucketIds, now, DEFAULT_CHECKIN_LATE_GRACE_MINUTES],
    );

    if (lockedAppointments.rows.length === 0) {
      return 0;
    }

    const apptIds = lockedAppointments.rows.map((r) => r.id);

    await client.query(
      `UPDATE appointments
       SET status = 'expired',
           version = version + 1,
           updated_at = $2
       WHERE id = ANY($1::uuid[])
         AND status = 'booked'`,
      [apptIds, now],
    );

    // Release booked_count per slot bucket
    const bucketReleaseCounts = new Map<string, number>();
    for (const row of lockedAppointments.rows) {
      bucketReleaseCounts.set(
        row.slot_bucket_id,
        (bucketReleaseCounts.get(row.slot_bucket_id) ?? 0) + 1,
      );
    }
    for (const [bucketId, releaseCount] of bucketReleaseCounts.entries()) {
      await client.query(
        `UPDATE slot_buckets
         SET booked_count = GREATEST(0, booked_count - $2),
             updated_at = $3
         WHERE id = $1`,
        [bucketId, releaseCount, now],
      );
    }

    // Cancel any pre-created 'booked' tokens tied to expired appointments
    const cancelledTokens = await client.query<{
      id: string;
      organisation_id: string;
      queue_session_id: string;
    }>(
      `UPDATE tokens
       SET status = 'cancelled',
           version = version + 1,
           updated_at = $2
       WHERE appointment_id = ANY($1::uuid[])
         AND status = 'booked'
       RETURNING id, organisation_id, queue_session_id`,
      [apptIds, now],
    );

    for (const tok of cancelledTokens.rows) {
      await client.query(
        `INSERT INTO queue_events (
           organisation_id,
           queue_session_id,
           token_id,
           event_type,
           actor_role,
           from_status,
           to_status,
           reason,
           metadata_json,
           sequence,
           created_at
         )
         VALUES (
           $1,
           $2,
           $3,
           'token.cancelled',
           'system',
           'booked',
           'cancelled',
           'appointment_expired',
           '{}'::jsonb,
           COALESCE((SELECT MAX(sequence) FROM queue_events WHERE token_id = $3), 0) + 1,
           $4
         )`,
        [tok.organisation_id, tok.queue_session_id, tok.id, now],
      );
    }

    for (const appt of lockedAppointments.rows) {
      await client.query(
        `INSERT INTO outbox_events (
           organisation_id,
           event_type,
           aggregate_type,
           aggregate_id,
           payload_json,
           status,
           available_at,
           created_at
         )
         VALUES ($1, 'appointment.expired', 'appointment', $2, $3::jsonb, 'pending', $4, $4)`,
        [
          appt.organisation_id,
          appt.id,
          JSON.stringify({
            appointmentId: appt.id,
            branchId: appt.branch_id,
            serviceId: appt.service_id,
            customerId: appt.customer_id,
            confirmationCode: appt.confirmation_code,
            reason: 'checkin_grace_elapsed',
            publishSse: false,
          }),
          now,
        ],
      );
    }

    return lockedAppointments.rows.length;
  });
}

async function expireCalledTokensPastGrace(
  pool: PgPoolLike,
  now: Date,
  batchSize: number,
): Promise<number> {
  const candidates = await pool.query<{
    id: string;
    queue_session_id: string;
    counter_id: string | null;
    appointment_id: string | null;
  }>(
    `SELECT t.id, t.queue_session_id, t.counter_id, t.appointment_id
     FROM tokens t
     LEFT JOIN queue_policies sp
       ON sp.branch_id = t.branch_id AND sp.service_id = t.service_id AND sp.active = true
     LEFT JOIN queue_policies bp
       ON bp.branch_id = t.branch_id AND bp.service_id IS NULL AND bp.active = true
     WHERE t.status = 'called'
       AND t.called_at IS NOT NULL
       AND t.called_at + make_interval(secs => COALESCE(sp.no_show_grace_seconds, bp.no_show_grace_seconds, $3)) <= $1
     ORDER BY t.called_at ASC, t.id ASC
     LIMIT $2`,
    [now, batchSize, DEFAULT_NO_SHOW_GRACE_SECONDS],
  );

  if (candidates.rows.length === 0) {
    return 0;
  }

  const candidateIds = candidates.rows.map((r) => r.id);
  const candidateAppointmentIds = [
    ...new Set(candidates.rows.map((r) => r.appointment_id).filter((id): id is string => id !== null)),
  ].sort();
  const candidateCounterIds = [
    ...new Set(candidates.rows.map((r) => r.counter_id).filter((id): id is string => id !== null)),
  ].sort();
  const candidateSessionIds = [...new Set(candidates.rows.map((r) => r.queue_session_id))].sort();

  return withTransaction(pool, async (client) => {
    // Canonical lock order: appointments -> counters -> queue_sessions -> tokens
    let lockedAppointmentIds: string[] = [];
    if (candidateAppointmentIds.length > 0) {
      const lockedAppts = await client.query<{ id: string }>(
        `SELECT id
         FROM appointments
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED`,
        [candidateAppointmentIds],
      );
      lockedAppointmentIds = lockedAppts.rows.map((r) => r.id);
    }

    let lockedCounterIds: string[] = [];
    if (candidateCounterIds.length > 0) {
      const lockedCtrs = await client.query<{ id: string }>(
        `SELECT id
         FROM counters
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED`,
        [candidateCounterIds],
      );
      lockedCounterIds = lockedCtrs.rows.map((r) => r.id);
    }

    const lockedSessions = await client.query<{ id: string }>(
      `SELECT id
       FROM queue_sessions
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [candidateSessionIds],
    );
    if (lockedSessions.rows.length === 0) {
      return 0;
    }
    const lockedSessionIds = lockedSessions.rows.map((r) => r.id);

    const lockedTokens = await client.query<Omit<LockedTokenRow, 'close_session'>>(
      `SELECT
         t.id,
         t.organisation_id,
         t.branch_id,
         t.service_id,
         t.queue_session_id,
         t.appointment_id,
         t.customer_id,
         t.counter_id,
         t.display_code,
         t.status
       FROM tokens t
       LEFT JOIN queue_policies sp
         ON sp.branch_id = t.branch_id AND sp.service_id = t.service_id AND sp.active = true
       LEFT JOIN queue_policies bp
         ON bp.branch_id = t.branch_id AND bp.service_id IS NULL AND bp.active = true
       WHERE t.id = ANY($1::uuid[])
         AND t.queue_session_id = ANY($2::uuid[])
         AND (t.appointment_id IS NULL OR t.appointment_id = ANY($5::uuid[]))
         AND (t.counter_id IS NULL OR t.counter_id = ANY($6::uuid[]))
         AND t.status = 'called'
         AND t.called_at IS NOT NULL
         AND t.called_at + make_interval(secs => COALESCE(sp.no_show_grace_seconds, bp.no_show_grace_seconds, $4)) <= $3
       ORDER BY t.queue_session_id ASC, t.id ASC
       FOR UPDATE OF t SKIP LOCKED`,
      [
        candidateIds,
        lockedSessionIds,
        now,
        DEFAULT_NO_SHOW_GRACE_SECONDS,
        lockedAppointmentIds,
        lockedCounterIds,
      ],
    );

    if (lockedTokens.rows.length === 0) {
      return 0;
    }

    let noShowCount = 0;
    for (const tok of lockedTokens.rows) {
      const updatedToken = await client.query<{ id: string }>(
        `UPDATE tokens
         SET status = 'no_show',
             version = version + 1,
             updated_at = $2
         WHERE id = $1
           AND status = 'called'
         RETURNING id`,
        [tok.id, now],
      );
      if (updatedToken.rows.length === 0) {
        continue;
      }

      if (tok.counter_id) {
        await client.query(
          `UPDATE counters
           SET active_token_id = NULL,
               updated_at = $2
           WHERE id = $1
             AND active_token_id = $3`,
          [tok.counter_id, now, tok.id],
        );
      }

      if (tok.appointment_id) {
        await client.query(
          `UPDATE appointments
           SET status = 'no_show',
               version = version + 1,
               updated_at = $2
           WHERE id = $1
             AND status = 'checked_in'`,
          [tok.appointment_id, now],
        );
      }

      const sessionRes = await client.query<{ last_event_sequence: number }>(
        `UPDATE queue_sessions
         SET last_event_sequence = last_event_sequence + 1,
             updated_at = $2
         WHERE id = $1
         RETURNING last_event_sequence`,
        [tok.queue_session_id, now],
      );
      const queueSequence = Number(sessionRes.rows[0]?.last_event_sequence ?? 1);

      await client.query(
        `INSERT INTO queue_events (
           organisation_id,
           queue_session_id,
           token_id,
           event_type,
           actor_role,
           counter_id,
           from_status,
           to_status,
           reason,
           metadata_json,
           sequence,
           created_at
         )
         VALUES (
           $1,
           $2,
           $3,
           'token.no_show',
           'system',
           $4,
           'called',
           'no_show',
           'no_show_grace_elapsed',
           $5::jsonb,
           COALESCE((SELECT MAX(sequence) FROM queue_events WHERE token_id = $3), 0) + 1,
           $6
         )`,
        [
          tok.organisation_id,
          tok.queue_session_id,
          tok.id,
          tok.counter_id,
          JSON.stringify({ displayCode: tok.display_code }),
          now,
        ],
      );

      const ssePayload = {
        eventType: 'queue.queue_reordered' as const,
        queueSessionId: tok.queue_session_id,
        sequence: queueSequence,
        displayCode: tok.display_code,
        status: 'no_show',
        reason: 'no_show_grace_elapsed',
        occurredAt: now.toISOString(),
      };

      await client.query(
        `INSERT INTO sse_events (
           organisation_id,
           branch_id,
           queue_session_id,
           queue_sequence,
           event_type,
           payload_json,
           created_at
         )
         VALUES ($1, $2, $3, $4, 'queue.queue_reordered', $5::jsonb, $6)`,
        [
          tok.organisation_id,
          tok.branch_id,
          tok.queue_session_id,
          queueSequence,
          JSON.stringify(ssePayload),
          now,
        ],
      );

      await client.query(
        `INSERT INTO outbox_events (
           organisation_id,
           event_type,
           aggregate_type,
           aggregate_id,
           payload_json,
           status,
           available_at,
           created_at
         )
         VALUES ($1, 'token.no_show', 'token', $2, $3::jsonb, 'pending', $4, $4)`,
        [
          tok.organisation_id,
          tok.id,
          JSON.stringify({
            tokenId: tok.id,
            branchId: tok.branch_id,
            serviceId: tok.service_id,
            queueSessionId: tok.queue_session_id,
            appointmentId: tok.appointment_id,
            customerId: tok.customer_id,
            displayCode: tok.display_code,
            fromStatus: 'called',
            toStatus: 'no_show',
            reason: 'no_show_grace_elapsed',
            queueSequence,
            publishSse: true,
            ssePayload,
          }),
          now,
        ],
      );

      noShowCount += 1;
    }

    return noShowCount;
  });
}

async function expireStaleEndOfDayTokens(
  pool: PgPoolLike,
  now: Date,
  batchSize: number,
): Promise<number> {
  const candidates = await pool.query<{
    id: string;
    queue_session_id: string;
    counter_id: string | null;
    appointment_id: string | null;
  }>(
    `SELECT t.id, t.queue_session_id, t.counter_id, t.appointment_id
     FROM tokens t
     INNER JOIN queue_sessions qs ON qs.id = t.queue_session_id
     INNER JOIN branches b ON b.id = t.branch_id
     WHERE t.status IN ('booked', 'checked_in', 'waiting', 'called', 'serving')
       AND (
         (t.expires_at IS NOT NULL AND t.expires_at <= $1)
         OR qs.status = 'closed'
         OR (timezone(b.timezone, $1)::date > qs.business_date)
       )
     ORDER BY t.queue_session_id ASC, t.id ASC
     LIMIT $2`,
    [now, batchSize],
  );

  if (candidates.rows.length === 0) {
    return 0;
  }

  const candidateIds = candidates.rows.map((r) => r.id);
  const candidateAppointmentIds = [
    ...new Set(candidates.rows.map((r) => r.appointment_id).filter((id): id is string => id !== null)),
  ].sort();
  const candidateSessionIds = [...new Set(candidates.rows.map((r) => r.queue_session_id))].sort();
  const candidateCounterIds = [
    ...new Set(candidates.rows.map((r) => r.counter_id).filter((id): id is string => id !== null)),
  ].sort();

  return withTransaction(pool, async (client) => {
    // Canonical lock order: appointments -> counters -> queue_sessions -> tokens
    let lockedAppointmentIds: string[] = [];
    if (candidateAppointmentIds.length > 0) {
      const lockedAppts = await client.query<{ id: string }>(
        `SELECT id
         FROM appointments
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED`,
        [candidateAppointmentIds],
      );
      lockedAppointmentIds = lockedAppts.rows.map((r) => r.id);
    }

    let lockedCounterIds: string[] = [];
    if (candidateCounterIds.length > 0) {
      const lockedCtrs = await client.query<{ id: string }>(
        `SELECT id
         FROM counters
         WHERE id = ANY($1::uuid[])
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED`,
        [candidateCounterIds],
      );
      lockedCounterIds = lockedCtrs.rows.map((r) => r.id);
    }

    const lockedSessions = await client.query<{ id: string }>(
      `SELECT id
       FROM queue_sessions
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE SKIP LOCKED`,
      [candidateSessionIds],
    );
    if (lockedSessions.rows.length === 0) {
      return 0;
    }
    const lockedSessionIds = lockedSessions.rows.map((r) => r.id);

    const lockedTokens = await client.query<LockedTokenRow>(
      `SELECT
         t.id,
         t.organisation_id,
         t.branch_id,
         t.service_id,
         t.queue_session_id,
         t.appointment_id,
         t.customer_id,
         t.counter_id,
         t.display_code,
         t.status,
         (timezone(b.timezone, $3)::date > qs.business_date) AS close_session
       FROM tokens t
       INNER JOIN queue_sessions qs ON qs.id = t.queue_session_id
       INNER JOIN branches b ON b.id = t.branch_id
       WHERE t.id = ANY($1::uuid[])
         AND t.queue_session_id = ANY($2::uuid[])
         AND (t.appointment_id IS NULL OR t.appointment_id = ANY($4::uuid[]))
         AND (t.counter_id IS NULL OR t.counter_id = ANY($5::uuid[]))
         AND t.status IN ('booked', 'checked_in', 'waiting', 'called', 'serving')
         AND (
           (t.expires_at IS NOT NULL AND t.expires_at <= $3)
           OR qs.status = 'closed'
           OR (timezone(b.timezone, $3)::date > qs.business_date)
         )
       ORDER BY t.queue_session_id ASC, t.id ASC
       FOR UPDATE OF t SKIP LOCKED`,
      [candidateIds, lockedSessionIds, now, lockedAppointmentIds, lockedCounterIds],
    );

    if (lockedTokens.rows.length === 0) {
      return 0;
    }

    let expiredCount = 0;
    for (const tok of lockedTokens.rows) {
      const transition = tokenTerminalStatusForExpiry(tok.status);
      if (!transition) {
        continue;
      }

      const updatedToken = await client.query<{ id: string }>(
        `UPDATE tokens
         SET status = $2,
             version = version + 1,
             updated_at = $3
         WHERE id = $1
           AND status = $4
         RETURNING id`,
        [tok.id, transition.toStatus, now, tok.status],
      );
      if (updatedToken.rows.length === 0) {
        continue;
      }

      if (tok.counter_id) {
        await client.query(
          `UPDATE counters
           SET active_token_id = NULL,
               updated_at = $2
           WHERE id = $1
             AND active_token_id = $3`,
          [tok.counter_id, now, tok.id],
        );
      }

      if (tok.appointment_id && transition.toStatus === 'no_show') {
        await client.query(
          `UPDATE appointments
           SET status = 'no_show',
               version = version + 1,
               updated_at = $2
           WHERE id = $1
             AND status = 'checked_in'`,
          [tok.appointment_id, now],
        );
      }

      const sessionRes = await client.query<{ last_event_sequence: number }>(
        `UPDATE queue_sessions
         SET last_event_sequence = last_event_sequence + 1,
             status = CASE WHEN $2 THEN 'closed' ELSE status END,
             closed_at = CASE WHEN $2 AND closed_at IS NULL THEN $3 ELSE closed_at END,
             updated_at = $3
         WHERE id = $1
         RETURNING last_event_sequence`,
        [tok.queue_session_id, tok.close_session, now],
      );
      const queueSequence = Number(sessionRes.rows[0]?.last_event_sequence ?? 1);

      await client.query(
        `INSERT INTO queue_events (
           organisation_id,
           queue_session_id,
           token_id,
           event_type,
           actor_role,
           counter_id,
           from_status,
           to_status,
           reason,
           metadata_json,
           sequence,
           created_at
         )
         VALUES (
           $1,
           $2,
           $3,
           $4,
           'system',
           $5,
           $6,
           $7,
           $8,
           $9::jsonb,
           COALESCE((SELECT MAX(sequence) FROM queue_events WHERE token_id = $3), 0) + 1,
           $10
         )`,
        [
          tok.organisation_id,
          tok.queue_session_id,
          tok.id,
          transition.eventType,
          tok.counter_id,
          tok.status,
          transition.toStatus,
          transition.reason,
          JSON.stringify({ displayCode: tok.display_code }),
          now,
        ],
      );

      const ssePayload = {
        eventType: 'queue.queue_reordered' as const,
        queueSessionId: tok.queue_session_id,
        sequence: queueSequence,
        displayCode: tok.display_code,
        status: transition.toStatus,
        reason: transition.reason,
        occurredAt: now.toISOString(),
      };

      await client.query(
        `INSERT INTO sse_events (
           organisation_id,
           branch_id,
           queue_session_id,
           queue_sequence,
           event_type,
           payload_json,
           created_at
         )
         VALUES ($1, $2, $3, $4, 'queue.queue_reordered', $5::jsonb, $6)`,
        [
          tok.organisation_id,
          tok.branch_id,
          tok.queue_session_id,
          queueSequence,
          JSON.stringify(ssePayload),
          now,
        ],
      );

      await client.query(
        `INSERT INTO outbox_events (
           organisation_id,
           event_type,
           aggregate_type,
           aggregate_id,
           payload_json,
           status,
           available_at,
           created_at
         )
         VALUES ($1, $2, 'token', $3, $4::jsonb, 'pending', $5, $5)`,
        [
          tok.organisation_id,
          transition.eventType,
          tok.id,
          JSON.stringify({
            tokenId: tok.id,
            branchId: tok.branch_id,
            serviceId: tok.service_id,
            queueSessionId: tok.queue_session_id,
            customerId: tok.customer_id,
            displayCode: tok.display_code,
            fromStatus: tok.status,
            toStatus: transition.toStatus,
            reason: transition.reason,
            queueSequence,
            publishSse: true,
            ssePayload,
          }),
          now,
        ],
      );

      expiredCount += 1;
    }

    return expiredCount;
  });
}

/**
 * Atomically expires overdue `booked` appointments, sweeps `called` tokens past no-show grace,
 * and closes stale unserved end-of-day tokens.
 */
export async function processExpiryJob(
  pool: PgPoolLike,
  options: { now?: Date; batchSize?: number; logger?: Logger } = {},
): Promise<ExpiryResult> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_EXPIRY_BATCH_SIZE;

  const expiredAppointments = await expireOverdueAppointments(pool, now, batchSize);
  const noShowTokens = await expireCalledTokensPastGrace(pool, now, batchSize);
  const expiredTokens = await expireStaleEndOfDayTokens(pool, now, batchSize);

  if (expiredAppointments > 0 || noShowTokens > 0 || expiredTokens > 0) {
    options.logger?.info(
      { expiredAppointments, noShowTokens, expiredTokens },
      'Expiry sweep transitioned overdue appointments, no-show tokens, and stale tokens',
    );
  }

  return { expiredAppointments, noShowTokens, expiredTokens };
}
