import type { Logger } from 'pino';
import type { PgPoolLike } from '../db.js';

export const IDEMPOTENCY_RETENTION_HOURS = 48;
export const OUTBOX_RETENTION_DAYS = 7;
export const DEFAULT_SSE_RETENTION_HOURS = 24;
export const REFRESH_SESSION_RETENTION_DAYS = 30;

export interface CleanupCutoffs {
  now: Date;
  idempotencyCutoff: Date;
  outboxCutoff: Date;
  sseCutoff: Date;
  refreshSessionCutoff: Date;
}

/**
 * Computes retention cutoffs for periodic cleanup sweeps.
 */
export function computeCleanupCutoffs(
  now: Date = new Date(),
  sseRetentionHours: number = DEFAULT_SSE_RETENTION_HOURS,
): CleanupCutoffs {
  const hourMs = 3_600_000;
  const dayMs = 24 * hourMs;

  return {
    now,
    idempotencyCutoff: new Date(now.getTime() - IDEMPOTENCY_RETENTION_HOURS * hourMs),
    outboxCutoff: new Date(now.getTime() - OUTBOX_RETENTION_DAYS * dayMs),
    sseCutoff: new Date(now.getTime() - sseRetentionHours * hourMs),
    refreshSessionCutoff: new Date(now.getTime() - REFRESH_SESSION_RETENTION_DAYS * dayMs),
  };
}

export interface CleanupResult {
  expiredPublicTokens: number;
  deletedIdempotencyKeys: number;
  deletedOutboxEvents: number;
  deletedSseEvents: number;
  deletedRefreshSessions: number;
}

/**
 * Purges expired public tracking tokens, >48h idempotency keys, >7d published outbox events,
 * >24h SSE replay events, and >30d expired/revoked/rotated refresh sessions.
 */
export async function processCleanupJob(
  pool: PgPoolLike,
  options: { now?: Date; sseRetentionHours?: number; logger?: Logger } = {},
): Promise<CleanupResult> {
  const cutoffs = computeCleanupCutoffs(options.now, options.sseRetentionHours);

  const [tokensRes, idemRes, outboxRes, sseRes, refreshRes] = await Promise.all([
    pool.query(
      `UPDATE tokens
       SET public_status_token_hash = NULL,
           updated_at = $1
       WHERE public_status_token_hash IS NOT NULL
         AND public_token_expires_at IS NOT NULL
         AND public_token_expires_at < $1`,
      [cutoffs.now],
    ),
    pool.query(
      `DELETE FROM idempotency_keys
       WHERE expires_at < $1
          OR created_at < $2`,
      [cutoffs.now, cutoffs.idempotencyCutoff],
    ),
    pool.query(
      `DELETE FROM outbox_events
       WHERE status = 'published'
         AND COALESCE(published_at, created_at) < $1`,
      [cutoffs.outboxCutoff],
    ),
    pool.query(
      `DELETE FROM sse_events
       WHERE created_at < $1`,
      [cutoffs.sseCutoff],
    ),
    pool.query(
      `DELETE FROM refresh_sessions
       WHERE expires_at < $1
          OR (revoked_at IS NOT NULL AND revoked_at < $1)
          OR (rotated_at IS NOT NULL AND rotated_at < $1)`,
      [cutoffs.refreshSessionCutoff],
    ),
  ]);

  const result: CleanupResult = {
    expiredPublicTokens: tokensRes.rowCount ?? 0,
    deletedIdempotencyKeys: idemRes.rowCount ?? 0,
    deletedOutboxEvents: outboxRes.rowCount ?? 0,
    deletedSseEvents: sseRes.rowCount ?? 0,
    deletedRefreshSessions: refreshRes.rowCount ?? 0,
  };

  options.logger?.info(result, 'Cleanup sweep completed');
  return result;
}
