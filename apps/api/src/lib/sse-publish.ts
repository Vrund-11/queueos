import type { SseFramePayload } from '@queueos/contracts';
import type { Redis } from 'ioredis';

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
