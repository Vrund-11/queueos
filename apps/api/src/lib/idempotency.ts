import { createHash, createHmac } from 'node:crypto';
import { ERROR_CODES } from '@queueos/contracts';
import { and, eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/client.js';
import { idempotencyKeys } from '../db/schema/index.js';
import { AppError } from './errors.js';

export type DbTx = Parameters<Parameters<Database['transaction']>[0]>[0];

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = canonicalizeValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function hashCanonicalBody(body: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeValue(body ?? null));
  return createHash('sha256').update(canonicalJson).digest('hex');
}

export function extractIdempotencyKey(
  request: FastifyRequest,
  required: boolean,
): string | null {
  const raw = request.headers['idempotency-key'];
  if (raw === undefined) {
    if (required) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Idempotency-Key header is required',
      );
    }
    return null;
  }
  if (typeof raw !== 'string') {
    throw new AppError(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      'Idempotency-Key header must be a single string',
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length < 16 || trimmed.length > 128) {
    throw new AppError(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      'Idempotency-Key must be between 16 and 128 characters',
      { length: trimmed.length },
    );
  }
  return trimmed;
}

export function deriveIdempotencyScopeKey(
  request: FastifyRequest,
  hmacSecret: string,
): string {
  if (request.auth) {
    return `user:${request.auth.userId}:${request.auth.activeTenantOrgId ?? 'global'}`;
  }
  const rawIp = request.ip || 'unknown';
  const ipHmac = createHmac('sha256', hmacSecret).update(rawIp).digest('hex');
  return `anon:${ipHmac}`;
}

export interface IdempotentExecutionResult<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Executes a transactional mutation protected by `idempotency_keys` as the
 * very first lock in the canonical QueueOS lock hierarchy.
 */
export async function withIdempotency<T extends Record<string, unknown>>(
  db: Database,
  params: {
    scopeKey: string;
    method: string;
    path: string;
    idempotencyKey: string | null;
    rawBody: unknown;
  },
  handler: (tx: DbTx) => Promise<{ status: number; body: T }>,
): Promise<IdempotentExecutionResult<T>> {
  const { scopeKey, method, path, idempotencyKey, rawBody } = params;

  if (!idempotencyKey) {
    const out = await db.transaction(handler);
    return { status: out.status, body: out.body, replayed: false };
  }

  const requestHash = hashCanonicalBody(rawBody);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 48 * 60 * 60_000);

  return db.transaction(async (tx) => {
    await tx
      .insert(idempotencyKeys)
      .values({
        scopeKey,
        method,
        path,
        idempotencyKey,
        requestHash,
        expiresAt,
      })
      .onConflictDoNothing();

    const [record] = await tx
      .select()
      .from(idempotencyKeys)
      .where(
        and(
          eq(idempotencyKeys.scopeKey, scopeKey),
          eq(idempotencyKeys.method, method),
          eq(idempotencyKeys.path, path),
          eq(idempotencyKeys.idempotencyKey, idempotencyKey),
        ),
      )
      .for('update')
      .limit(1);

    if (!record) {
      throw new AppError(
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE,
        'Failed to acquire idempotency lock',
      );
    }

    if (record.responseStatus !== null && record.expiresAt > now) {
      if (record.requestHash !== requestHash) {
        throw new AppError(
          409,
          ERROR_CODES.IDEMPOTENCY_CONFLICT,
          'Idempotency-Key reused with different request payload',
        );
      }
      return {
        status: record.responseStatus,
        body: (record.responseBodyJson ?? {}) as T,
        replayed: true,
      };
    }

    // Either freshly inserted or expired previously cached entry
    if (record.expiresAt <= now && record.responseStatus !== null) {
      await tx
        .update(idempotencyKeys)
        .set({
          requestHash,
          responseStatus: null,
          responseBodyJson: null,
          expiresAt,
        })
        .where(eq(idempotencyKeys.id, record.id));
    }

    const result = await handler(tx);

    await tx
      .update(idempotencyKeys)
      .set({
        responseStatus: result.status,
        responseBodyJson: result.body,
        expiresAt,
      })
      .where(eq(idempotencyKeys.id, record.id));

    return {
      status: result.status,
      body: result.body,
      replayed: false,
    };
  });
}

export function sendIdempotentReply<T>(
  reply: FastifyReply,
  result: IdempotentExecutionResult<T>,
) {
  if (result.replayed) {
    reply.header('X-Idempotent-Replay', 'true');
  }
  return reply.status(result.status).send(result.body);
}
