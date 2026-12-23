import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { createLoggerOptions, loadDotEnvFile, loadEnv, type AppEnv } from '@queueos/config';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { createDbClient, type Database, type DbClient } from './db/client.js';
import { registerErrorHandler } from './lib/errors.js';
import { closeAllSseConnections } from './lib/sse-publish.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerCoreModules } from './modules/index.js';

export interface CoreModulesContext {
  env: AppEnv;
  db: Database;
  redis: Redis | null;
}

export interface BuildAppOptions {
  env?: AppEnv;
  envOverrides?: Record<string, string | undefined>;
  dbClient?: DbClient;
  redis?: Redis | null;
  enableRateLimit?: boolean;
  registerCoreModules?: (app: FastifyInstance, ctx: CoreModulesContext) => void | Promise<void>;
}

export interface AppInstance {
  app: FastifyInstance;
  env: AppEnv;
  dbClient: DbClient;
  redis: Redis | null;
  close: () => Promise<void>;
}

function sanitizeRequestUrl(url: string | undefined): string {
  return (url ?? '')
    .replace(/(\/public\/tokens\/)[^/]+/g, '$1[REDACTED]')
    .replace(/(\/public\/appointments\/)[^/]+/g, '$1[REDACTED]');
}

/**
 * Constructs and configures the Fastify 5 HTTP application without binding a port.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<AppInstance> {
  loadDotEnvFile();
  const env = options.env ?? loadEnv(options.envOverrides);
  const dbClient =
    options.dbClient ??
    createDbClient(env.DATABASE_URL, { ssl: env.NODE_ENV === 'production' });
  const ownsDb = options.dbClient === undefined;

  const useRedisTls = env.NODE_ENV === 'production' || env.REDIS_URL.startsWith('rediss://');
  const redis =
    options.redis !== undefined
      ? options.redis
      : new Redis(env.REDIS_URL, {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          enableOfflineQueue: false,
          connectTimeout: 2000,
          ...(useRedisTls ? { tls: { rejectUnauthorized: true } } : {}),
        });
  const ownsRedis = options.redis === undefined && redis !== null;
  if (ownsRedis && redis) {
    redis.on('error', () => undefined);
  }

  const loggerOptions = createLoggerOptions(env);

  const trustProxy: boolean | ((address: string, hop: number) => boolean) =
    typeof env.TRUST_PROXY === 'number'
      ? env.TRUST_PROXY <= 0
        ? false
        : (_addr: string, hop: number) => hop < Number(env.TRUST_PROXY)
      : env.TRUST_PROXY;

  const app = Fastify({
    trustProxy,
    logger: {
      ...loggerOptions,
      serializers: {
        ...loggerOptions.serializers,
        req(request) {
          return {
            method: request?.method,
            url: sanitizeRequestUrl(request?.url ?? request?.raw?.url),
            remoteAddress: request?.ip,
          };
        },
      },
    },
    bodyLimit: 65_536, // 64 KiB max JSON body
    genReqId(req) {
      const header = req.headers['x-request-id'];
      const trimmed = typeof header === 'string' ? header.trim() : '';
      return /^[A-Za-z0-9._-]{1,128}$/.test(trimmed) ? trimmed : randomUUID();
    },
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Request-Id', request.id);
    return payload;
  });

  app.setErrorHandler(registerErrorHandler);

  await app.register(helmet, {
    contentSecurityPolicy:
      env.NODE_ENV === 'production'
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
              fontSrc: ["'self'", 'https://fonts.gstatic.com'],
              imgSrc: ["'self'", 'data:'],
              connectSrc: ["'self'"],
            },
          }
        : false,
  });

  await app.register(cors, {
    origin: [env.APP_ORIGIN, env.WEB_ORIGIN],
    credentials: true,
  });

  await app.register(cookie);

  if (redis && redis.status === 'wait') {
    await redis.connect().catch((err) => {
      app.log.warn({ err }, 'Redis unavailable during buildApp; rate-limit falls back to memory');
    });
  }

  if (options.enableRateLimit !== false) {
    await app.register(rateLimit, {
      max: env.RATE_LIMIT_MAX,
      timeWindow: env.RATE_LIMIT_WINDOW_MS,
      ...(redis && redis.status === 'ready' ? { redis } : {}),
    });
  }

  if (env.NODE_ENV !== 'production') {
    await app.register(swagger, {
      openapi: {
        info: {
          title: 'QueueOS API',
          version: '0.1.0',
          description: 'Multi-tenant appointment scheduling and walk-in token-management engine',
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: 'http',
              scheme: 'bearer',
              bearerFormat: 'JWT',
            },
          },
        },
      },
    });

    await app.register(swaggerUi, {
      routePrefix: '/docs',
    });
  }

  const healthHandler = async () => ({ status: 'ok' as const });
  const readyHandler = async (_request: unknown, reply: { status: (code: number) => { send: (body: unknown) => unknown } }) => {
    let postgresOk = false;
    let redisOk = false;

    try {
      await Promise.race([
        dbClient.db.execute(sql`SELECT 1`),
        new Promise((_, reject) => setTimeout(() => reject(new Error('PG timeout')), 2000)),
      ]);
      postgresOk = true;
    } catch {
      postgresOk = false;
    }

    if (redis) {
      try {
        if (redis.status === 'wait') {
          await redis.connect();
        }
        const pong = await Promise.race([
          redis.ping(),
          new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Redis timeout')), 2000)),
        ]);
        redisOk = pong === 'PONG';
      } catch {
        redisOk = false;
      }
    }

    const healthy = postgresOk && redisOk;
    return reply.status(healthy ? 200 : 503).send({
      status: healthy ? 'ready' : 'degraded',
      checks: {
        postgres: postgresOk ? 'ok' : 'down',
        redis: redisOk ? 'ok' : 'down',
      },
    });
  };

  app.get('/health', { config: { rateLimit: false } }, healthHandler);
  app.get('/api/v1/health', { config: { rateLimit: false } }, healthHandler);
  app.get('/ready', { config: { rateLimit: false } }, readyHandler);
  app.get('/api/v1/ready', { config: { rateLimit: false } }, readyHandler);

  // Core module registration hook (allows milestone extensions cleanly)
  registerAuthRoutes(app, env, dbClient.db);
  const registerModules = options.registerCoreModules ?? registerCoreModules;
  await registerModules(app, { env, db: dbClient.db, redis });

  return {
    app,
    env,
    dbClient,
    redis,
    async close() {
      closeAllSseConnections();
      await app.close();
      if (ownsRedis && redis) {
        await redis.quit().catch(() => redis.disconnect());
      }
      if (ownsDb) {
        await dbClient.close();
      }
    },
  };
}
