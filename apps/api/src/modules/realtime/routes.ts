import {
  ERROR_CODES,
  sseFramePayloadSchema,
  uuidSchema,
  type SseFramePayload,
} from '@queueos/contracts';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import type { Database } from '../../db/client.js';
import {
  counterServices,
  counters,
  queueSessions,
  services,
  sseEvents,
  tokens,
} from '../../db/schema/index.js';
import { resolveActorRoleForScope } from '../../lib/auth-helpers.js';
import { AppError } from '../../lib/errors.js';
import { computeEstimatedWait } from '../../lib/queue-tx.js';
import {
  acquirePublicSseSlot,
  registerSseConnection,
  sseChannelForSession,
  subscribeLocalSession,
  type EmittedSseEvent,
} from '../../lib/sse-publish.js';
import { createAuthenticatePreHandler } from '../../plugins/auth.js';

const queueSessionParamSchema = z.object({ queueSessionId: uuidSchema });
const MAX_SSE_REPLAY_GAP = 500;

interface RedisSseBridge {
  subscribe: (channel: string, listener: (message: string) => void) => Promise<() => void>;
  close: () => Promise<void>;
}

function createRedisSseBridge(redis: Redis | null): RedisSseBridge | null {
  if (!redis) return null;

  let sub: Redis | null = null;
  const channelListeners = new Map<string, Set<(message: string) => void>>();

  const ensureSub = async (): Promise<Redis | null> => {
    if (redis.status !== 'ready') return null;
    if (!sub) {
      sub = redis.duplicate({ lazyConnect: true, maxRetriesPerRequest: 1 });
      sub.on('message', (channel, message) => {
        const listeners = channelListeners.get(channel);
        if (!listeners) return;
        for (const fn of listeners) {
          try {
            fn(message);
          } catch {
            // ignore listener errors
          }
        }
      });
      sub.on('error', () => {
        // non-fatal; DB replay & local listeners remain active
      });
      try {
        await sub.connect();
      } catch {
        sub.disconnect();
        sub = null;
        return null;
      }
    }
    return sub;
  };

  return {
    async subscribe(channel, listener) {
      let set = channelListeners.get(channel);
      if (!set) {
        set = new Set();
        channelListeners.set(channel, set);
      }
      const needSubscribe = set.size === 0;
      set.add(listener);

      const client = await ensureSub();
      if (client && needSubscribe) {
        await client.subscribe(channel).catch(() => undefined);
      }

      return () => {
        const current = channelListeners.get(channel);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          channelListeners.delete(channel);
          if (sub && sub.status === 'ready') {
            void sub.unsubscribe(channel).catch(() => undefined);
          }
        }
      };
    },
    async close() {
      channelListeners.clear();
      if (sub) {
        const client = sub;
        sub = null;
        await client.quit().catch(() => client.disconnect());
      }
    },
  };
}

function parseLastEventId(
  header: string | string[] | undefined,
  expectedSessionId: string,
): number | null {
  if (typeof header !== 'string') return null;
  const trimmed = header.trim();
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const sessionPart = trimmed.slice(0, colonIdx);
  const seqPart = trimmed.slice(colonIdx + 1);
  if (sessionPart !== expectedSessionId) return null;
  if (!/^\d+$/.test(seqPart)) return null;
  const parsed = Number(seqPart);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function buildSnapshotPayload(
  db: Database,
  session: {
    id: string;
    branchId: string;
    serviceId: string;
    lastEventSequence: number;
  },
  reason: string,
): Promise<SseFramePayload> {
  const activeTokens = await db
    .select({
      displayCode: tokens.displayCode,
      status: tokens.status,
      counterName: counters.name,
    })
    .from(tokens)
    .leftJoin(counters, eq(tokens.counterId, counters.id))
    .where(
      and(eq(tokens.queueSessionId, session.id), inArray(tokens.status, ['called', 'serving'])),
    )
    .orderBy(asc(tokens.calledAt));

  const [waitingRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(tokens)
    .where(and(eq(tokens.queueSessionId, session.id), eq(tokens.status, 'waiting')));
  const waitingCount = waitingRow?.count ?? 0;

  const [activeCountersRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(counters)
    .innerJoin(counterServices, eq(counterServices.counterId, counters.id))
    .where(
      and(
        eq(counters.branchId, session.branchId),
        eq(counters.status, 'open'),
        eq(counters.active, true),
        isNull(counters.deletedAt),
        eq(counterServices.serviceId, session.serviceId),
      ),
    );
  const activeCounters = activeCountersRow?.count ?? 0;

  const [svc] = await db
    .select({ averageDurationMinutes: services.averageDurationMinutes })
    .from(services)
    .where(eq(services.id, session.serviceId))
    .limit(1);

  const est = computeEstimatedWait({
    eligibleAhead: waitingCount,
    avgDurationMinutes: svc?.averageDurationMinutes ?? 15,
    activeCounters,
  });

  return sseFramePayloadSchema.parse({
    eventType: 'queue.snapshot',
    queueSessionId: session.id,
    sequence: session.lastEventSequence,
    reason,
    nowServing: activeTokens
      .filter((t) => t.status === 'serving' && t.counterName)
      .map((t) => ({ displayCode: t.displayCode, counterName: t.counterName! })),
    nowCalling: activeTokens
      .filter((t) => t.status === 'called' && t.counterName)
      .map((t) => ({ displayCode: t.displayCode, counterName: t.counterName! })),
    waitingCount,
    activeCounters,
    estimatedWaitMinutes: est.estimatedWaitMinutes,
    isEstimate: true,
    occurredAt: new Date().toISOString(),
  });
}

function formatSseFrame(
  sessionId: string,
  sequence: number,
  eventType: string,
  payload: SseFramePayload,
): string {
  return (
    `id: ${sessionId}:${sequence}\n` +
    `event: ${eventType}\n` +
    `data: ${JSON.stringify(payload)}\n\n`
  );
}

export function registerRealtimeRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env, redis } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);
  const redisBridge = createRedisSseBridge(redis);

  app.addHook('onClose', async () => {
    if (redisBridge) {
      await redisBridge.close();
    }
  });

  async function handleSseStream(
    request: FastifyRequest,
    reply: FastifyReply,
    requireStaffAuth: boolean,
  ): Promise<void> {
    const { queueSessionId } = queueSessionParamSchema.parse(request.params);

    const [session] = await db
      .select()
      .from(queueSessions)
      .where(eq(queueSessions.id, queueSessionId))
      .limit(1);

    if (!session) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Queue session not found');
    }

    if (requireStaffAuth) {
      resolveActorRoleForScope(
        request.auth!,
        session.organisationId,
        session.branchId,
        ['receptionist', 'service_agent', 'branch_manager', 'org_admin'],
      );
    }

    const releasePublicSlot = requireStaffAuth
      ? null
      : acquirePublicSseSlot(request.ip);

    const lastEventSeq = parseLastEventId(request.headers['last-event-id'], session.id);

    let replayRows: Array<{
      queueSequence: number;
      eventType: string;
      payloadJson: Record<string, unknown>;
    }> = [];
    let sendSnapshot = lastEventSeq === null;

    if (lastEventSeq !== null) {
      const gap = session.lastEventSequence - lastEventSeq;
      if (gap < 0 || gap > MAX_SSE_REPLAY_GAP) {
        sendSnapshot = true;
      } else {
        const [bounds] = await db
          .select({
            oldestSeq: sql<number | null>`MIN(${sseEvents.queueSequence})::int`,
          })
          .from(sseEvents)
          .where(eq(sseEvents.queueSessionId, session.id));

        const oldestSeq = bounds?.oldestSeq ?? null;
        if (oldestSeq !== null && lastEventSeq < oldestSeq - 1) {
          sendSnapshot = true;
        } else if (oldestSeq === null && lastEventSeq !== session.lastEventSequence) {
          sendSnapshot = true;
        } else {
          replayRows = await db
            .select({
              queueSequence: sseEvents.queueSequence,
              eventType: sseEvents.eventType,
              payloadJson: sseEvents.payloadJson,
            })
            .from(sseEvents)
            .where(
              and(
                eq(sseEvents.queueSessionId, session.id),
                gt(sseEvents.queueSequence, lastEventSeq),
              ),
            )
            .orderBy(asc(sseEvents.queueSequence));
        }
      }
    }

    const snapshotPayload = sendSnapshot
      ? await buildSnapshotPayload(
          db,
          session,
          lastEventSeq === null ? 'initial' : 'reconnect_gap_or_expired',
        )
      : null;

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Request-Id': request.id,
    });

    let closed = false;
    let lastSentSeq = lastEventSeq ?? session.lastEventSequence;

    const safeWrite = (chunk: string) => {
      if (closed || raw.destroyed || raw.writableEnded) return;
      raw.write(chunk);
    };

    safeWrite('retry: 3000\n\n');

    if (snapshotPayload) {
      safeWrite(
        formatSseFrame(session.id, snapshotPayload.sequence, 'queue.snapshot', snapshotPayload),
      );
      lastSentSeq = Math.max(lastSentSeq, snapshotPayload.sequence);
    } else {
      for (const row of replayRows) {
        const parsed = sseFramePayloadSchema.parse(row.payloadJson);
        safeWrite(formatSseFrame(session.id, row.queueSequence, row.eventType, parsed));
        lastSentSeq = Math.max(lastSentSeq, row.queueSequence);
      }
    }

    const emitLive = (ev: EmittedSseEvent) => {
      if (ev.queueSequence <= lastSentSeq) return;
      const safePayload = sseFramePayloadSchema.parse(ev.payload);
      lastSentSeq = ev.queueSequence;
      safeWrite(formatSseFrame(ev.queueSessionId, ev.queueSequence, ev.eventType, safePayload));
    };

    const unsubLocal = subscribeLocalSession(session.id, emitLive);
    let unsubRedis: (() => void) | null = null;

    if (redisBridge) {
      unsubRedis = await redisBridge.subscribe(sseChannelForSession(session.id), (msg) => {
        try {
          const parsed = JSON.parse(msg) as {
            eventType: SseFramePayload['eventType'];
            payload: SseFramePayload;
          };
          if (parsed?.payload && typeof parsed.payload.sequence === 'number') {
            emitLive({
              queueSessionId: session.id,
              queueSequence: parsed.payload.sequence,
              eventType: parsed.eventType,
              payload: parsed.payload,
            });
          }
        } catch {
          // ignore malformed pub/sub message
        }
      });
    }

    const heartbeatTimer = setInterval(() => {
      safeWrite(`: heartbeat ${new Date().toISOString()}\n\n`);
    }, env.SSE_HEARTBEAT_MS);

    let unregisterConn: () => void = () => undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatTimer);
      unsubLocal();
      if (unsubRedis) {
        unsubRedis();
        unsubRedis = null;
      }
      unregisterConn();
      if (releasePublicSlot) {
        releasePublicSlot();
      }
      if (!raw.destroyed && !raw.writableEnded) {
        raw.end();
      }
    };

    unregisterConn = registerSseConnection(cleanup);
    request.raw.on('close', cleanup);
    raw.on('close', cleanup);
  }

  app.get(
    '/api/v1/public/queues/:queueSessionId/stream',
    { config: { rateLimit: { max: 20, timeWindow: 60_000 } } },
    async (request, reply) => {
      await handleSseStream(request, reply, false);
    },
  );

  app.get(
    '/api/v1/queues/:queueSessionId/stream',
    { preHandler: [authenticate] },
    async (request, reply) => {
      await handleSseStream(request, reply, true);
    },
  );
}
