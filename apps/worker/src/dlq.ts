import { randomUUID } from 'node:crypto';

export const DLQ_REDIS_LIST_KEY = 'queueos:dlq:items';
export const DLQ_REDIS_HASH_KEY = 'queueos:dlq:by_id';
export const DLQ_MAX_ENTRIES = 5000;
const REDACTED = '[REDACTED]';

const SENSITIVE_EXACT_KEYS = new Set([
  'password',
  'passwordhash',
  'passphrase',
  'secret',
  'apikey',
  'privatekey',
  'authorization',
  'cookie',
  'setcookie',
  'token',
  'publictoken',
  'managetoken',
  'refreshtoken',
  'accesstoken',
  'invitetoken',
  'invitationtoken',
  'publicstatustoken',
  'publicmanagetoken',
  'tokenhash',
  'publicstatustokenhash',
  'publicmanagetokenhash',
  'phoneoremail',
  'email',
  'phone',
  'mobile',
  'customername',
  'smtpfrom',
  'recipientemail',
  'toemail',
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function isSensitiveKey(key: string, parentKey?: string): boolean {
  const norm = normalizeKey(key);
  if (SENSITIVE_EXACT_KEYS.has(norm)) {
    return true;
  }
  if (parentKey && normalizeKey(parentKey) === 'customer' && norm === 'name') {
    return true;
  }
  if (norm.endsWith('secret') || norm.endsWith('password') || norm.endsWith('apikey')) {
    return true;
  }
  // Redact raw token fields while keeping non-secret references like tokenId, tokenNumber, tokenPrefix
  if (
    (norm.endsWith('token') || norm.endsWith('tokenhash')) &&
    norm !== 'istoken'
  ) {
    return true;
  }
  return false;
}

/**
 * Redacts embedded credentials from URLs (e.g. `postgres://user:pass@host`, `redis://:secret@host`).
 */
export function redactUrlCredentials(value: string): string {
  return value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s@]+@)/g, '$1[REDACTED]@');
}

/**
 * Sanitizes free-form strings by redacting URL credentials, Bearer tokens, and secret URL params.
 */
export function sanitizeStringValue(value: string): string {
  return redactUrlCredentials(value)
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]')
    .replace(/(\/public\/(?:tokens|appointments)\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/track\/|\/manage\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|publicToken|manageToken|access_token|refresh_token)=)[^&\s]+/gi, '$1[REDACTED]');
}

/**
 * Recursively redacts secrets, tokens, passwords, and customer PII from arbitrary payloads
 * prior to DLQ persistence or error logging.
 */
export function redactSecrets<T>(value: T, seen = new WeakSet<object>(), parentKey?: string): T {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return sanitizeStringValue(value) as T;
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString() as unknown as T;
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeStringValue(value.message),
      ...(value.stack ? { stack: sanitizeStringValue(value.stack) } : {}),
    } as unknown as T;
  }

  if (seen.has(value)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen, parentKey)) as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k, parentKey)) {
      out[k] = REDACTED;
    } else {
      out[k] = redactSecrets(v, seen, k);
    }
  }
  return out as T;
}

/**
 * Formats an error into a bounded, redacted string suitable for `outbox_events.last_error`.
 */
export function redactErrorMessage(err: unknown, maxLength = 500): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  const sanitized = sanitizeStringValue(raw);
  return sanitized.length > maxLength ? `${sanitized.slice(0, maxLength - 3)}...` : sanitized;
}

export interface DlqEntryInput {
  id?: string;
  source: 'outbox-relay' | 'bullmq';
  queue: string;
  jobId: string;
  eventType?: string;
  organisationId?: string;
  attempts: number;
  error: unknown;
  payload: unknown;
  failedAt?: Date;
}

export interface DlqRecord {
  id: string;
  source: 'outbox-relay' | 'bullmq';
  queue: string;
  jobId: string;
  eventType?: string;
  organisationId?: string;
  attempts: number;
  error: string;
  payload: unknown;
  failedAt: string;
}

export interface RedisDlqClient {
  hset(key: string, field: string, value: string): Promise<number>;
  lpush(key: string, ...values: string[]): Promise<number>;
  ltrim(key: string, start: number, stop: number): Promise<'OK' | string>;
}

/**
 * Persists a recursively redacted dead-letter entry to Redis (bounded at 5,000 entries).
 */
export async function persistToDlq(
  redis: RedisDlqClient,
  input: DlqEntryInput,
): Promise<DlqRecord> {
  const record: DlqRecord = {
    id: input.id ?? randomUUID(),
    source: input.source,
    queue: input.queue,
    jobId: input.jobId,
    ...(input.eventType ? { eventType: input.eventType } : {}),
    ...(input.organisationId ? { organisationId: input.organisationId } : {}),
    attempts: input.attempts,
    error: redactErrorMessage(input.error),
    payload: redactSecrets(input.payload),
    failedAt: (input.failedAt ?? new Date()).toISOString(),
  };

  const serialized = JSON.stringify(record);
  await redis.hset(DLQ_REDIS_HASH_KEY, record.id, serialized);
  await redis.lpush(DLQ_REDIS_LIST_KEY, serialized);
  await redis.ltrim(DLQ_REDIS_LIST_KEY, 0, DLQ_MAX_ENTRIES - 1);
  return record;
}
