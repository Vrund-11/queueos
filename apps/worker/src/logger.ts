import { createLoggerOptions, PINO_REDACT_PATHS, type AppEnv } from '@queueos/config';
import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { redactSecrets, sanitizeStringValue } from './dlq.js';

export const WORKER_REDACT_PATHS: readonly string[] = [
  ...PINO_REDACT_PATHS,
  'password',
  'passwordHash',
  'refreshToken',
  'accessToken',
  'publicToken',
  'manageToken',
  'token',
  'phoneOrEmail',
  'customerName',
  'email',
  'phone',
  'to',
  'recipient',
  'databaseUrl',
  'redisUrl',
  'connectionString',
  'smtpPass',
  'DATABASE_URL',
  'REDIS_URL',
  '*.token',
  '*.customerName',
  '*.to',
  '*.recipient',
  '*.databaseUrl',
  '*.redisUrl',
  '*.connectionString',
  '*.smtpPass',
  '*.*.password',
  '*.*.passwordHash',
  '*.*.refreshToken',
  '*.*.accessToken',
  '*.*.publicToken',
  '*.*.manageToken',
  '*.*.token',
  '*.*.phoneOrEmail',
  '*.*.customerName',
  '*.*.email',
  '*.*.phone',
  '*.*.to',
  '*.*.recipient',
  '*.*.databaseUrl',
  '*.*.redisUrl',
  '*.*.connectionString',
  'payload.customer.name',
  'payload.customer.phoneOrEmail',
  'payload.customer.email',
  'payload.customer.phone',
];

/**
 * Returns Pino logger options with strict PII, secret, and URL credential redaction for worker logs.
 */
export function createWorkerLoggerOptions(env: Pick<AppEnv, 'LOG_LEVEL'>): LoggerOptions {
  const base = createLoggerOptions(env);
  return {
    ...base,
    redact: {
      paths: [...WORKER_REDACT_PATHS],
      censor: '[REDACTED]',
    },
    serializers: {
      err: (err: unknown) =>
        err instanceof Error ? redactSecrets(pino.stdSerializers.err(err)) : redactSecrets(err),
    },
    formatters: {
      log: (obj: Record<string, unknown>) => redactSecrets(obj),
    },
    hooks: {
      logMethod(args, method) {
        const sanitizedArgs = args.map((arg) =>
          typeof arg === 'string' ? sanitizeStringValue(arg) : arg,
        ) as Parameters<typeof method>;
        method.apply(this, sanitizedArgs);
      },
    },
  };
}

/**
 * Creates a Pino logger configured with QueueOS worker PII/secret redaction.
 */
export function createWorkerLogger(
  env: Pick<AppEnv, 'LOG_LEVEL'>,
  destination?: DestinationStream,
): Logger {
  const options = createWorkerLoggerOptions(env);
  return destination ? pino(options, destination) : pino(options);
}
