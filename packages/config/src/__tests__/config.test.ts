import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDotEnvFile, loadEnv } from '../index.js';

const BASE_DEV_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  APP_ORIGIN: 'http://localhost:5173',
  WEB_ORIGIN: 'http://localhost:5173',
  DATABASE_URL: 'postgres://queueos:queueos_dev@127.0.0.1:5432/queueos',
  REDIS_URL: 'redis://127.0.0.1:6379',
  JWT_ACCESS_SECRET: 'dev-only-change-me-32-chars-minimum',
  PUBLIC_TOKEN_HMAC_SECRET: 'dev-only-pepper-change-me-32-chars',
  COOKIE_SECURE: 'false',
  SEED_DEMO_PASSWORD: 'QueueDev123!',
};

const PROD_VALID_ENV: Record<string, string> = {
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://queueos.example.com',
  WEB_ORIGIN: 'https://queueos.example.com',
  DATABASE_URL: 'postgres://queueos:sTr0ngPr0dP@ssw0rd!@db.internal:5432/queueos',
  REDIS_URL: 'rediss://redis.internal:6379',
  JWT_ACCESS_SECRET: '9c6c4a8f1b2e7d40a31f8e5b6c9d0a1234567890abcdef',
  PUBLIC_TOKEN_HMAC_SECRET: '7a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef',
  COOKIE_SECURE: 'true',
  SEED_DEMO_PASSWORD: 'ProdUnusedStrongPassword987!',
};

describe('loadEnv', () => {
  const originalEnvKeys: string[] = [];

  afterEach(() => {
    for (const key of originalEnvKeys) {
      delete process.env[key];
    }
    originalEnvKeys.length = 0;
  });

  it('parses valid development env and applies defaults', () => {
    const env = loadEnv(BASE_DEV_ENV);
    expect(env.API_PORT).toBe(4000);
    expect(env.WEB_ORIGIN).toBe('http://localhost:5173');
    expect(env.COOKIE_SECURE).toBe(false);
    expect(env.JWT_ACCESS_TTL).toBe('15m');
  });

  it('merges process.env cleanly with explicit overrides', () => {
    process.env.QUEUEOS_TEST_VAR = 'ignored';
    process.env.API_PORT = '4123';
    originalEnvKeys.push('QUEUEOS_TEST_VAR', 'API_PORT');

    const env = loadEnv({ ...BASE_DEV_ENV, API_PORT: '4999' });
    expect(env.API_PORT).toBe(4999);
  });

  it('accepts hardened production env', () => {
    const env = loadEnv(PROD_VALID_ENV);
    expect(env.NODE_ENV).toBe('production');
    expect(env.COOKIE_SECURE).toBe(true);
    expect(env.APP_ORIGIN).toBe('https://queueos.example.com');
  });

  it('rejects dev JWT secret in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        JWT_ACCESS_SECRET: 'dev-only-change-me-32-chars-minimum',
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);
  });

  it('rejects COOKIE_SECURE=false in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        COOKIE_SECURE: 'false',
      }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it('rejects dev DB password in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        DATABASE_URL: 'postgres://queueos:queueos_dev@db.internal:5432/queueos',
      }),
    ).toThrow(/DATABASE_URL/);
  });

  it('rejects default SEED_DEMO_PASSWORD in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        SEED_DEMO_PASSWORD: 'QueueDev123!',
      }),
    ).toThrow(/SEED_DEMO_PASSWORD/);
  });

  it('rejects non-HTTPS APP_ORIGIN in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        APP_ORIGIN: 'http://queueos.example.com',
      }),
    ).toThrow(/APP_ORIGIN/);
  });

  it('rejects dev PUBLIC_TOKEN_HMAC_SECRET in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        PUBLIC_TOKEN_HMAC_SECRET: 'dev-only-pepper-change-me-32-chars',
      }),
    ).toThrow(/PUBLIC_TOKEN_HMAC_SECRET/);
  });

  it('rejects non-TLS REDIS_URL and SMTP_SECURE=false in production', () => {
    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        REDIS_URL: 'redis://redis.internal:6379',
      }),
    ).toThrow(/REDIS_URL/);

    expect(() =>
      loadEnv({
        ...PROD_VALID_ENV,
        SMTP_SECURE: 'false',
      }),
    ).toThrow(/SMTP_SECURE/);
  });
});

describe('loadDotEnvFile', () => {
  it('loads variables from file without overwriting existing process.env', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'queueos-env-'));
    try {
      const envFile = path.join(dir, '.env');
      writeFileSync(
        envFile,
        '# comment\nTEST_DOTENV_FOO=bar\nTEST_DOTENV_QUOTED="hello world"\n',
        'utf8',
      );
      process.env.TEST_DOTENV_FOO = 'existing';

      const parsed = loadDotEnvFile(envFile);
      expect(parsed.TEST_DOTENV_FOO).toBe('bar');
      expect(parsed.TEST_DOTENV_QUOTED).toBe('hello world');
      expect(process.env.TEST_DOTENV_FOO).toBe('existing');
      expect(process.env.TEST_DOTENV_QUOTED).toBe('hello world');
    } finally {
      delete process.env.TEST_DOTENV_FOO;
      delete process.env.TEST_DOTENV_QUOTED;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
