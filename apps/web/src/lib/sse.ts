import {
  SSE_EVENT_TYPES,
  sseFramePayloadSchema,
  type SseFramePayload,
} from '@queueos/contracts';
import { useEffect, useRef, useState } from 'react';

export type SseConnectionState = 'idle' | 'connected' | 'reconnecting' | 'polling';

/**
 * Parses and validates an incoming SSE JSON payload against the Zero-PII contract.
 */
export function parseSseFrame(rawData: string): SseFramePayload | null {
  try {
    const parsed: unknown = JSON.parse(rawData);
    const result = sseFramePayloadSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function extractSequenceFromEventId(eventId: string | null | undefined): number | null {
  if (!eventId) return null;
  const parts = eventId.split(':');
  const seqStr = parts[parts.length - 1];
  if (!seqStr) return null;
  const seq = Number.parseInt(seqStr, 10);
  return Number.isFinite(seq) && seq >= 0 ? seq : null;
}

export interface UseQueueSseOptions {
  streamUrl: string | null;
  enabled?: boolean;
  onEvent: (frame: SseFramePayload, eventId: string | null) => void;
  onPollFallback?: () => void | Promise<void>;
  pollIntervalMs?: number;
}

export interface UseQueueSseResult {
  connectionState: SseConnectionState;
  lastEventId: string | null;
  lastUpdatedAt: string | null;
}

/**
 * Connects to a QueueOS SSE endpoint with Last-Event-ID tracking,
 * reconnect indicator, and automatic 10s polling fallback when EventSource drops.
 */
export function useQueueSse({
  streamUrl,
  enabled = true,
  onEvent,
  onPollFallback,
  pollIntervalMs = 10_000,
}: UseQueueSseOptions): UseQueueSseResult {
  const [connectionState, setConnectionState] = useState<SseConnectionState>('idle');
  const [lastEventId, setLastEventId] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);

  const onEventRef = useRef(onEvent);
  const onPollRef = useRef(onPollFallback);
  onEventRef.current = onEvent;
  onPollRef.current = onPollFallback;

  useEffect(() => {
    if (!enabled || !streamUrl) {
      setConnectionState('idle');
      return;
    }

    if (typeof EventSource === 'undefined') {
      setConnectionState('polling');
      const id = window.setInterval(() => {
        void onPollRef.current?.();
      }, pollIntervalMs);
      return () => window.clearInterval(id);
    }

    let closed = false;
    let errorCount = 0;
    let fallbackTimer: number | null = null;
    const source = new EventSource(streamUrl);

    const startPollingFallback = () => {
      if (fallbackTimer !== null) return;
      fallbackTimer = window.setInterval(() => {
        void onPollRef.current?.();
      }, pollIntervalMs);
    };

    const stopPollingFallback = () => {
      if (fallbackTimer !== null) {
        window.clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    };

    source.onopen = () => {
      if (closed) return;
      errorCount = 0;
      stopPollingFallback();
      setConnectionState('connected');
      setLastUpdatedAt(new Date().toISOString());
    };

    source.onerror = () => {
      if (closed) return;
      errorCount += 1;
      if (errorCount >= 3) {
        setConnectionState('polling');
        startPollingFallback();
      } else {
        setConnectionState('reconnecting');
      }
    };

    const handleMessage = (ev: MessageEvent<string>) => {
      if (closed) return;
      const frame = parseSseFrame(ev.data);
      if (!frame) return;
      const id = ev.lastEventId || `${frame.queueSessionId}:${frame.sequence}`;
      setLastEventId(id);
      setLastUpdatedAt(frame.occurredAt ?? new Date().toISOString());
      setConnectionState('connected');
      stopPollingFallback();
      onEventRef.current(frame, id);
    };

    for (const eventType of SSE_EVENT_TYPES) {
      source.addEventListener(eventType, handleMessage as EventListener);
    }
    source.addEventListener('message', handleMessage as EventListener);

    return () => {
      closed = true;
      stopPollingFallback();
      for (const eventType of SSE_EVENT_TYPES) {
        source.removeEventListener(eventType, handleMessage as EventListener);
      }
      source.removeEventListener('message', handleMessage as EventListener);
      source.close();
    };
  }, [streamUrl, enabled, pollIntervalMs]);

  return { connectionState, lastEventId, lastUpdatedAt };
}
