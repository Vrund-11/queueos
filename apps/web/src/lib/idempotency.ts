/**
 * Generates a stable idempotency key (16-128 chars) for mutating requests.
 */
export function createIdempotencyKey(prefix = 'req'): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'req';
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${cleanPrefix}-${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 14);
  return `${cleanPrefix}-${Date.now().toString(36)}-${rand}`;
}
