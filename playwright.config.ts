import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

function resolveLocalChromiumExecutable(): string | undefined {
  if (process.env.PW_CHROMIUM_PATH && existsSync(process.env.PW_CHROMIUM_PATH)) {
    return process.env.PW_CHROMIUM_PATH;
  }
  if (process.env.CI) {
    return undefined;
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return undefined;
  const cacheDir = join(localAppData, 'ms-playwright');
  if (!existsSync(cacheDir)) return undefined;
  for (const entry of readdirSync(cacheDir).sort().reverse()) {
    if (entry.startsWith('chromium_headless_shell-')) {
      const candidate = join(cacheDir, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
      if (existsSync(candidate)) return candidate;
    }
    if (entry.startsWith('chromium-')) {
      const candidate = join(cacheDir, entry, 'chrome-win64', 'chrome.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

const baseURL = process.env.E2E_BASE_URL ?? 'http://localhost:5173';
const executablePath = resolveLocalChromiumExecutable();

export default defineConfig({
  testDir: './e2e',
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: executablePath ? { executablePath } : undefined,
  },
  webServer: process.env.E2E_SKIP_WEBSERVER
    ? undefined
    : {
        command: 'pnpm --filter @queueos/web preview --strictPort',
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 30_000,
      },
});
