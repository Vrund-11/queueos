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
  streamUrl?: string | null;
  streamUrls?: readonly string[];
  accessToken?: string | null;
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

async function consumeFetchSseStream(params: {
  url: string;
  accessToken: string;
  getLastEventId: () => string | null;
  signal: AbortSignal;
  onOpen: () => void;
  onFrame: (frame: SseFramePayload, id: string) => void;
}): Promise<void> {
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
    Authorization: `Bearer ${params.accessToken}`,
  };
  const lastId = params.getLastEventId();
  if (lastId) {
    headers['Last-Event-ID'] = lastId;
  }

  const res = await fetch(params.url, {
    method: 'GET',
    headers,
    credentials: 'include',
    signal: params.signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(`SSE stream failed with HTTP ${res.status}`);
  }

  params.onOpen();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (!params.signal.aborted) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let sepIdx = buffer.indexOf('\n\n');
    while (sepIdx !== -1) {
      const rawBlock = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      sepIdx = buffer.indexOf('\n\n');

      let eventId = '';
      const dataLines: string[] = [];
      for (const line of rawBlock.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('id:')) {
          eventId = line.slice(3).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        const frame = parseSseFrame(dataLines.join('\n'));
        if (frame) {
          const resolvedId = eventId || `${frame.queueSessionId}:${frame.sequence}`;
          params.onFrame(frame, resolvedId);
        }
      }
    }
  }
}

/**
 * Connects to one or more QueueOS SSE endpoints with Bearer auth (when provided via fetch reader)
 * or public EventSource, Last-Event-ID tracking, and automatic 10s polling fallback.
 */
export function useQueueSse({
  streamUrl = null,
  streamUrls,
  accessToken = null,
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
  const lastIdByUrlRef = useRef<Map<string, string>>(new Map());
  onEventRef.current = onEvent;
  onPollRef.current = onPollFallback;

  const targetUrlsKey = (
    streamUrls && streamUrls.length > 0 ? streamUrls : streamUrl ? [streamUrl] : []
  ).join('|');

  useEffect(() => {
    const urls = targetUrlsKey ? targetUrlsKey.split('|') : [];
    if (!enabled || urls.length === 0) {
      setConnectionState('idle');
      return;
    }

    let closed = false;
    let errorCount = 0;
    let fallbackTimer: number | null = null;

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

    const handleFrame = (url: string, frame: SseFramePayload, id: string) => {
      if (closed) return;
      lastIdByUrlRef.current.set(url, id);
      errorCount = 0;
      setLastEventId(id);
      setLastUpdatedAt(frame.occurredAt ?? new Date().toISOString());
      setConnectionState('connected');
      stopPollingFallback();
      onEventRef.current(frame, id);
    };

    const handleConnectionError = () => {
      if (closed) return;
      errorCount += 1;
      if (errorCount >= 3) {
        setConnectionState('polling');
        startPollingFallback();
      } else {
        setConnectionState('reconnecting');
      }
    };

    if (accessToken) {
      const controller = new AbortController();
      const loops = urls.map(async (url) => {
        let retryMs = 1000;
        while (!closed && !controller.signal.aborted) {
          try {
            await consumeFetchSseStream({
              url,
              accessToken,
              getLastEventId: () => lastIdByUrlRef.current.get(url) ?? null,
              signal: controller.signal,
              onOpen: () => {
                if (closed) return;
                errorCount = 0;
                retryMs = 1000;
                stopPollingFallback();
                setConnectionState('connected');
                setLastUpdatedAt(new Date().toISOString());
              },
              onFrame: (frame, id) => handleFrame(url, frame, id),
            });
            if (closed || controller.signal.aborted) break;
          } catch {
            if (closed || controller.signal.aborted) break;
          }
          handleConnectionError();
          await new Promise((resolve) => setTimeout(resolve, retryMs));
          retryMs = Math.min(10_000, retryMs * 2);
        }
      });
      void Promise.allSettled(loops);

      return () => {
        closed = true;
        stopPollingFallback();
        controller.abort();
      };
    }

    if (typeof EventSource === 'undefined') {
      setConnectionState('polling');
      startPollingFallback();
      return () => {
        closed = true;
        stopPollingFallback();
      };
    }

    const cleanups: Array<() => void> = [];
    for (const url of urls) {
      const source = new EventSource(url);
      source.onopen = () => {
        if (closed) return;
        errorCount = 0;
        stopPollingFallback();
        setConnectionState('connected');
        setLastUpdatedAt(new Date().toISOString());
      };
      source.onerror = handleConnectionError;

      const handleMessage = (ev: MessageEvent<string>) => {
        if (closed) return;
        const frame = parseSseFrame(ev.data);
        if (!frame) return;
        const id = ev.lastEventId || `${frame.queueSessionId}:${frame.sequence}`;
        handleFrame(url, frame, id);
      };

      for (const eventType of SSE_EVENT_TYPES) {
        source.addEventListener(eventType, handleMessage as EventListener);
      }
      source.addEventListener('message', handleMessage as EventListener);

      cleanups.push(() => {
        for (const eventType of SSE_EVENT_TYPES) {
          source.removeEventListener(eventType, handleMessage as EventListener);
        }
        source.removeEventListener('message', handleMessage as EventListener);
        source.close();
      });
    }

    return () => {
      closed = true;
      stopPollingFallback();
      for (const fn of cleanups) fn();
    };
  }, [targetUrlsKey, accessToken, enabled, pollIntervalMs]);

  return { connectionState, lastEventId, lastUpdatedAt };
}
