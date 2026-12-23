import { ERROR_CODES, type SseFramePayload } from '@queueos/contracts';
import type { Redis } from 'ioredis';
import { AppError } from './errors.js';

export const DEFAULT_MAX_PUBLIC_SSE_PER_IP = 20;
export const DEFAULT_MAX_PUBLIC_SSE_GLOBAL = 1000;

export function sseChannelForSession(queueSessionId: string): string {
  return `queueos:sse:${queueSessionId}`;
}

export interface EmittedSseEvent {
  queueSessionId: string;
  queueSequence: number;
  eventType: SseFramePayload['eventType'];
  payload: SseFramePayload;
}

type LocalSseListener = (event: EmittedSseEvent) => void;

const localListeners = new Map<string, Set<LocalSseListener>>();
const activeClosers = new Set<() => void>();
const publicSsePerIp = new Map<string, number>();
let publicSseGlobalCount = 0;

export function acquirePublicSseSlot(
  ip: string,
  limits: { maxPerIp?: number; maxGlobal?: number } = {},
): () => void {
  const maxPerIp = limits.maxPerIp ?? DEFAULT_MAX_PUBLIC_SSE_PER_IP;
  const maxGlobal = limits.maxGlobal ?? DEFAULT_MAX_PUBLIC_SSE_GLOBAL;
  const key = ip || 'unknown';
  const currentIpCount = publicSsePerIp.get(key) ?? 0;

  if (currentIpCount >= maxPerIp || publicSseGlobalCount >= maxGlobal) {
    throw new AppError(
      429,
      ERROR_CODES.RATE_LIMITED,
      'Too many active public SSE connections',
      { maxPerIp, maxGlobal },
    );
  }

  publicSsePerIp.set(key, currentIpCount + 1);
  publicSseGlobalCount += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    publicSseGlobalCount = Math.max(0, publicSseGlobalCount - 1);
    const remaining = (publicSsePerIp.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      publicSsePerIp.delete(key);
    } else {
      publicSsePerIp.set(key, remaining);
    }
  };
}

export function subscribeLocalSession(
  queueSessionId: string,
  listener: LocalSseListener,
): () => void {
  let set = localListeners.get(queueSessionId);
  if (!set) {
    set = new Set();
    localListeners.set(queueSessionId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      localListeners.delete(queueSessionId);
    }
  };
}

export function registerSseConnection(closeFn: () => void): () => void {
  activeClosers.add(closeFn);
  return () => {
    activeClosers.delete(closeFn);
  };
}

export function getActiveSseConnectionCount(): number {
  return activeClosers.size;
}

export function closeAllSseConnections(): void {
  for (const closeFn of Array.from(activeClosers)) {
    closeFn();
  }
  activeClosers.clear();
}

/**
 * Publishes committed SSE frames to in-process listeners and Redis pub/sub (if ready).
 * Best-effort: DB `sse_events` remains the durable source of truth for replay.
 */
export async function publishSseEvents(
  redis: Redis | null,
  events: EmittedSseEvent[],
): Promise<void> {
  if (events.length === 0) {
    return;
  }

  for (const ev of events) {
    const listeners = localListeners.get(ev.queueSessionId);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener(ev);
        } catch {
          // ignore closed listener error
        }
      }
    }
  }

  if (!redis || redis.status !== 'ready') {
    return;
  }

  await Promise.allSettled(
    events.map((ev) =>
      redis.publish(
        sseChannelForSession(ev.queueSessionId),
        JSON.stringify({
          id: `${ev.queueSessionId}:${ev.queueSequence}`,
          eventType: ev.eventType,
          payload: ev.payload,
        }),
      ),
    ),
  );
}

/**
 * Best-effort invalidation of Redis analytics snapshots for a branch/date after state transitions.
 */
export async function invalidateBranchAnalyticsCache(
  redis: Redis | null,
  params: { organisationId: string; branchId: string; businessDate: string },
): Promise<void> {
  if (!redis || redis.status !== 'ready') {
    return;
  }
  try {
    const keys: string[] = [
      `queueos:analytics:${params.organisationId}:${params.branchId}:${params.businessDate}`,
    ];
    for (const prefix of ['wait', 'noshow']) {
      let cursor = '0';
      do {
        const [next, batch] = await redis.scan(
          cursor,
          'MATCH',
          `queueos:analytics:${prefix}:${params.organisationId}:${params.branchId}:*`,
          'COUNT',
          50,
        );
        cursor = next;
        if (batch.length > 0) {
          keys.push(...batch);
        }
      } while (cursor !== '0');
    }
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } catch {
    // Non-fatal: cache expires via TTL
  }
}
