import { ERROR_CODES, paginationQuerySchema, uuidSchema } from '@queueos/contracts';
import { and, desc, eq, lt, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { CoreModulesContext } from '../../app.js';
import { notifications } from '../../db/schema/index.js';
import { decodeCursor, encodeCursor } from '../../lib/auth-helpers.js';
import { AppError } from '../../lib/errors.js';
import { createAuthenticatePreHandler } from '../../plugins/auth.js';

const notificationParamSchema = z.object({ notificationId: uuidSchema });

export function registerNotificationRoutes(app: FastifyInstance, ctx: CoreModulesContext): void {
  const { db, env } = ctx;
  const authenticate = createAuthenticatePreHandler(env, db);

  app.get('/api/v1/notifications', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    const { cursor, limit } = paginationQuerySchema.parse(request.query);

    const conditions = [eq(notifications.userId, auth.userId)];
    if (auth.activeTenantOrgId) {
      conditions.push(eq(notifications.organisationId, auth.activeTenantOrgId));
    }

    if (cursor) {
      const decoded = decodeCursor<{ createdAt: string; id: string }>(cursor);
      const dt = new Date(decoded.createdAt);
      if (Number.isNaN(dt.getTime()) || !uuidSchema.safeParse(decoded.id).success) {
        throw new AppError(400, ERROR_CODES.INVALID_CURSOR, 'Invalid notification cursor');
      }
      conditions.push(
        or(
          lt(notifications.createdAt, dt),
          and(eq(notifications.createdAt, dt), lt(notifications.id, decoded.id)),
        )!,
      );
    }

    const rows = await db
      .select()
      .from(notifications)
      .where(and(...conditions))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit);
    const last = items[items.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
        : null;

    return reply.status(200).send({
      data: items.map((n) => ({
        id: n.id,
        channel: n.channel,
        templateKey: n.templateKey,
        subject: n.subject,
        body: n.body,
        status: n.status,
        sentAt: n.sentAt?.toISOString() ?? null,
        readAt: n.readAt?.toISOString() ?? null,
        createdAt: n.createdAt.toISOString(),
      })),
      page: { nextCursor, hasMore },
    });
  });

  app.post(
    '/api/v1/notifications/:notificationId/read',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const auth = request.auth!;
      const { notificationId } = notificationParamSchema.parse(request.params);
      const now = new Date();

      const [updated] = await db
        .update(notifications)
        .set({ status: 'read', readAt: now, updatedAt: now })
        .where(
          and(
            eq(notifications.id, notificationId),
            eq(notifications.userId, auth.userId),
            ...(auth.activeTenantOrgId
              ? [eq(notifications.organisationId, auth.activeTenantOrgId)]
              : []),
          ),
        )
        .returning();

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Notification not found');
      }

      return reply.status(200).send({
        notification: {
          id: updated.id,
          status: updated.status,
          readAt: updated.readAt?.toISOString() ?? null,
        },
      });
    },
  );
}
