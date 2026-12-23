import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pino, { type LoggerOptions } from 'pino';
import { z } from 'zod';

const DEV_SECRET_PATTERNS = [/dev-only/i, /change-me/i, /^secret$/i];
const DEV_DB_PASSWORD_PATTERNS = [/queueos_dev/i, /postgres:postgres@/i, /dev-only/i];
const DEFAULT_DEMO_PASSWORDS = new Set(['QueueDev123!', 'DevOnly-QueueOS-2026!']);
const REDACTED = '[REDACTED]';

export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'password',
  'passwordHash',
  'refreshToken',
  'accessToken',
  'publicToken',
  'manageToken',
  'token',
  'publicTrackingUrl',
  'manageUrl',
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
  '*.password',
  '*.passwordHash',
  '*.refreshToken',
  '*.accessToken',
  '*.publicToken',
  '*.manageToken',
  '*.token',
  '*.publicTrackingUrl',
  '*.manageUrl',
  '*.phoneOrEmail',
  '*.customer.name',
  '*.customerName',
  '*.email',
  '*.phone',
  '*.to',
  '*.recipient',
  '*.databaseUrl',
  '*.redisUrl',
  '*.connectionString',
  '*.smtpPass',
];

const SENSITIVE_EXACT_KEYS = new Set([
  'password',
  'passwordhash',
  'passphrase',
  'secret',
  'apikey',
  'privatekey',
  'authorization',
  'cookie',
  'setcookie',
  'token',
  'publictoken',
  'managetoken',
  'refreshtoken',
  'accesstoken',
  'invitetoken',
  'invitationtoken',
  'publicstatustoken',
  'publicmanagetoken',
  'publictrackingurl',
  'manageurl',
  'tokenhash',
  'publicstatustokenhash',
  'publicmanagetokenhash',
  'phoneoremail',
  'email',
  'phone',
  'mobile',
  'customername',
  'smtpfrom',
  'smtppass',
  'smtpuser',
  'databaseurl',
  'redisurl',
  'connectionstring',
  'recipientemail',
  'toemail',
]);

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

function isSensitiveKey(key: string, parentKey?: string): boolean {
  const norm = normalizeKey(key);
  if (SENSITIVE_EXACT_KEYS.has(norm)) {
    return true;
  }
  if (parentKey && normalizeKey(parentKey) === 'customer' && norm === 'name') {
    return true;
  }
  if (norm.endsWith('secret') || norm.endsWith('password') || norm.endsWith('apikey')) {
    return true;
  }
  // Redact raw token fields while keeping non-secret references like tokenId, tokenNumber, tokenPrefix
  if ((norm.endsWith('token') || norm.endsWith('tokenhash')) && norm !== 'istoken') {
    return true;
  }
  return false;
}

/**
 * Redacts embedded credentials from URLs (e.g. `postgres://user:pass@host`, `redis://:secret@host`).
 */
export function redactUrlCredentials(value: string): string {
  return value.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s@]+@)/g, '$1[REDACTED]@');
}

/**
 * Sanitizes free-form strings by redacting URL credentials, Bearer tokens, and secret URL params.
 */
export function sanitizeStringValue(value: string): string {
  return redactUrlCredentials(value)
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]')
    .replace(/(\/public\/(?:tokens|appointments)\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/track\/|\/manage\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/invitations\/accept\?token=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(
      /([?&](?:token|publicToken|manageToken|access_token|refresh_token)=)[^&\s]+/gi,
      '$1[REDACTED]',
    );
}

/**
 * Recursively redacts secrets, tokens, passwords, and customer PII from arbitrary payloads
 * prior to DLQ persistence or error logging.
 */
export function redactSecrets<T>(value: T, seen = new WeakSet<object>(), parentKey?: string): T {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return sanitizeStringValue(value) as T;
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString() as unknown as T;
  }

  if (value instanceof Error) {
    const errRec = value as Error & { code?: unknown; cause?: unknown };
    return {
      name: value.name,
      message: sanitizeStringValue(value.message),
      ...(errRec.code !== undefined ? { code: errRec.code } : {}),
      ...(value.stack ? { stack: sanitizeStringValue(value.stack) } : {}),
      ...(errRec.cause !== undefined
        ? { cause: redactSecrets(errRec.cause, seen, 'cause') }
        : {}),
    } as unknown as T;
  }

  if (seen.has(value)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, seen, parentKey)) as unknown as T;
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k, parentKey)) {
      out[k] = REDACTED;
    } else {
      out[k] = redactSecrets(v, seen, k);
    }
  }
  return out as T;
}

/**
 * Formats an error into a bounded, redacted string suitable for `outbox_events.last_error`.
 */
export function redactErrorMessage(err: unknown, maxLength = 500): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : String(err);
  const sanitized = sanitizeStringValue(raw);
  return sanitized.length > maxLength ? `${sanitized.slice(0, maxLength - 3)}...` : sanitized;
}

function parseBooleanInput(value: unknown): unknown {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return value;
}

function parseTrustProxyInput(value: unknown): unknown {
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '' || trimmed === 'false') return false;
    if (trimmed === 'true') return true;
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return value;
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    API_HOST: z.string().min(1).default('0.0.0.0'),
    APP_ORIGIN: z.string().url().default('http://localhost:5173'),
    WEB_ORIGIN: z.string().url().optional(),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: z.string().min(1).default('15m'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
    PUBLIC_TOKEN_HMAC_SECRET: z
      .string()
      .min(32, 'PUBLIC_TOKEN_HMAC_SECRET must be at least 32 characters'),
    COOKIE_SECURE: z.preprocess(parseBooleanInput, z.boolean()).default(false),
    TRUST_PROXY: z.preprocess(
      parseTrustProxyInput,
      z.union([z.boolean(), z.number().int().min(0).max(10)]),
    ).default(false),
    SMTP_HOST: z.string().min(1).default('127.0.0.1'),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(1025),
    SMTP_SECURE: z.preprocess(parseBooleanInput, z.boolean()).optional(),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASS: z.string().min(1).optional(),
    SMTP_FROM: z.string().email().default('noreply@queueos.local'),
    SEED_DEMO_PASSWORD: z.string().min(8).default('QueueDev123!'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    SSE_HEARTBEAT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
    SSE_EVENT_RETENTION_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(120),
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60000),
  })
  .superRefine((val, ctx) => {
    if (val.NODE_ENV !== 'production') {
      return;
    }

    if (DEV_SECRET_PATTERNS.some((pattern) => pattern.test(val.JWT_ACCESS_SECRET))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_ACCESS_SECRET'],
        message: 'Production JWT_ACCESS_SECRET must not use dev placeholder values',
      });
    }

    if (!val.COOKIE_SECURE) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['COOKIE_SECURE'],
        message: 'COOKIE_SECURE must be true in production',
      });
    }

    if (DEV_DB_PASSWORD_PATTERNS.some((pattern) => pattern.test(val.DATABASE_URL))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'Production DATABASE_URL must not use development credentials',
      });
    }

    if (
      DEFAULT_DEMO_PASSWORDS.has(val.SEED_DEMO_PASSWORD) ||
      /dev-only/i.test(val.SEED_DEMO_PASSWORD)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SEED_DEMO_PASSWORD'],
        message: 'Production SEED_DEMO_PASSWORD must not use default demo password',
      });
    }

    if (!val.APP_ORIGIN.startsWith('https://')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['APP_ORIGIN'],
        message: 'Production APP_ORIGIN must use HTTPS',
      });
    }

    if (val.WEB_ORIGIN && !val.WEB_ORIGIN.startsWith('https://')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WEB_ORIGIN'],
        message: 'Production WEB_ORIGIN must use HTTPS',
      });
    }

    if (DEV_SECRET_PATTERNS.some((pattern) => pattern.test(val.PUBLIC_TOKEN_HMAC_SECRET))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PUBLIC_TOKEN_HMAC_SECRET'],
        message: 'Production PUBLIC_TOKEN_HMAC_SECRET must not use dev placeholder values',
      });
    }

    if (!val.REDIS_URL.startsWith('rediss://')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REDIS_URL'],
        message: 'Production REDIS_URL must use TLS (rediss://)',
      });
    }

    if (val.SMTP_SECURE === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMTP_SECURE'],
        message: 'SMTP_SECURE must be true in production',
      });
    }
  });

export type AppEnv = Omit<z.infer<typeof envSchema>, 'SMTP_SECURE'> & {
  WEB_ORIGIN: string;
  SMTP_SECURE: boolean;
};

function findDotEnvUpwards(startDir: string): string | null {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, '.env');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

/**
 * Loads key=value pairs from a `.env` file into `process.env` without overwriting
 * variables that are already defined in the environment.
 */
export function loadDotEnvFile(filePath?: string): Record<string, string> {
  const resolved = filePath ? path.resolve(filePath) : findDotEnvUpwards(process.cwd());
  if (!resolved || !existsSync(resolved)) {
    return {};
  }

  const loaded: Record<string, string> = {};
  const raw = readFileSync(resolved, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    loaded[key] = value;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return loaded;
}

/**
 * Validates and returns typed runtime configuration, merging `process.env`
 * with explicit test/caller `overrides`.
 */
export function loadEnv(overrides?: Record<string, string | undefined>): AppEnv {
  const merged: Record<string, unknown> = {
    ...process.env,
    ...overrides,
  };

  if (overrides) {
    for (const [key, val] of Object.entries(overrides)) {
      if (val === undefined) {
        delete merged[key];
      }
    }
  }

  const parsed = envSchema.parse(merged);
  return {
    ...parsed,
    WEB_ORIGIN: parsed.WEB_ORIGIN ?? parsed.APP_ORIGIN,
    SMTP_SECURE: parsed.SMTP_SECURE ?? parsed.NODE_ENV === 'production',
  };
}

/**
 * Returns Pino logger options enforcing QueueOS PII and secret redaction.
 */
export function createLoggerOptions(env: Pick<AppEnv, 'LOG_LEVEL'>): LoggerOptions {
  return {
    level: env.LOG_LEVEL,
    redact: {
      paths: PINO_REDACT_PATHS,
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
