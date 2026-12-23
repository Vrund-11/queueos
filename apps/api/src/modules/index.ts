import type { FastifyInstance } from 'fastify';
import type { CoreModulesContext } from '../app.js';
import { registerAnalyticsRoutes } from './analytics/routes.js';
import { registerAppointmentRoutes } from './appointments/routes.js';
import { registerCatalogRoutes } from './catalog/routes.js';
import { registerNotificationRoutes } from './notifications/routes.js';
import { registerPlatformRoutes } from './platform/routes.js';
import { registerPublicRoutes } from './public/routes.js';
import { registerQueueRoutes } from './queues/routes.js';
import { registerRealtimeRoutes } from './realtime/routes.js';

/**
 * Registers all M2/M3 QueueOS core API modules onto the Fastify instance.
 */
export async function registerCoreModules(
  app: FastifyInstance,
  ctx: CoreModulesContext,
): Promise<void> {
  registerPublicRoutes(app, ctx);
  registerRealtimeRoutes(app, ctx);
  registerAppointmentRoutes(app, ctx);
  registerQueueRoutes(app, ctx);
  registerCatalogRoutes(app, ctx);
  registerAnalyticsRoutes(app, ctx);
  registerNotificationRoutes(app, ctx);
  registerPlatformRoutes(app, ctx);
}
