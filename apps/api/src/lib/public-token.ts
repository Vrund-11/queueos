import { createHmac, randomBytes } from 'node:crypto';
import { publicTokenStatusSchema, type PublicTokenStatus } from '@queueos/contracts';

const CONFIRMATION_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Generates a 192-bit (24-byte) CSPRNG opaque token encoded as base64url.
 */
export function generatePublicToken(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * Computes the HMAC-SHA256 hex digest of an opaque public token using the configured pepper.
 */
export function hashPublicToken(rawToken: string, secret: string): string {
  return createHmac('sha256', secret).update(rawToken).digest('hex');
}

/**
 * Generates a non-sequential human-friendly appointment confirmation code (e.g. QS-8F3K9M).
 */
export function generateConfirmationCode(): string {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    const idx = (bytes[i] ?? 0) % CONFIRMATION_ALPHABET.length;
    code += CONFIRMATION_ALPHABET[idx]!;
  }
  return `QS-${code}`;
}

/**
 * Projects a token + queue context into the strict zero-PII public status DTO.
 * Uses strict Zod parsing so PII fields can never leak even if passed accidentally.
 */
export function toPublicTokenStatusDto(input: {
  displayCode: string;
  serviceName: string;
  branchName: string;
  status: PublicTokenStatus['status'];
  positionAhead: number;
  estimatedWaitMinutes: number | null;
  estimateReason: PublicTokenStatus['estimateReason'];
  activeCounters: number;
  counterName: string | null;
  queueSessionId: string;
  lastEventId: string;
  updatedAt: Date | string;
}): PublicTokenStatus {
  const updatedAtIso =
    input.updatedAt instanceof Date ? input.updatedAt.toISOString() : input.updatedAt;

  return publicTokenStatusSchema.parse({
    displayCode: input.displayCode,
    serviceName: input.serviceName,
    branchName: input.branchName,
    status: input.status,
    positionAhead: input.positionAhead,
    estimatedWaitMinutes: input.estimatedWaitMinutes,
    isEstimate: true,
    estimateReason: input.estimateReason,
    activeCounters: input.activeCounters,
    counterName: input.counterName,
    queueSessionId: input.queueSessionId,
    lastEventId: input.lastEventId,
    updatedAt: updatedAtIso,
  });
}
