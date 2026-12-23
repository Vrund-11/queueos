import { expect, test } from '@playwright/test';

const RUN_FULL = process.env.E2E_FULL === '1';

function nextWeekdayIsoDate(): string {
  const d = new Date(Date.now() + 7 * 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

test.describe('QueueOS Live Full-Stack E2E Workflow', () => {
  test.skip(!RUN_FULL, 'Set E2E_FULL=1 with PG + Redis + API + Worker running');

  test('public booking & walk-in -> zero-PII tracker & display -> reception & counter call/serve/complete -> analytics', async ({
    browser,
    baseURL,
  }) => {
    const errors: string[] = [];
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    page.on('pageerror', (err) => errors.push(err.message));

    const uniq = Date.now();
    const bookName = `Asha E2E ${uniq}`;
    const walkInName = `Ravi Walkin E2E ${uniq}`;

    // 1. Public appointment booking on North Clinic (Sunrise Demo)
    await page.goto(`${baseURL}/book`, { waitUntil: 'domcontentloaded' });
    const bookNorthVal = await page.locator('#book-branch option', { hasText: 'North Clinic' }).getAttribute('value');
    if (bookNorthVal) await page.locator('#book-branch').selectOption(bookNorthVal);
    await page.locator('#book-date').fill(nextWeekdayIsoDate());
    const slotBtn = page.locator('button[aria-pressed]:not([disabled])').first();
    await expect(slotBtn).toBeVisible({ timeout: 15_000 });
    await slotBtn.click();
    await page.locator('#book-name').fill(bookName);
    await page.locator('#book-contact').fill(`asha.${uniq}@queueos.example`);
    await page.getByRole('button', { name: 'Confirm Appointment' }).click();
    await expect(page.getByText('Confirmation Code', { exact: true })).toBeVisible({ timeout: 10_000 });

    // 2. Public walk-in queue join (North Clinic) -> opaque zero-PII tracker -> live display board
    await page.goto(`${baseURL}/join`, { waitUntil: 'domcontentloaded' });
    const joinNorthVal = await page.locator('#join-branch option', { hasText: 'North Clinic' }).getAttribute('value');
    if (joinNorthVal) await page.locator('#join-branch').selectOption(joinNorthVal);
    await page.locator('#join-name').fill(walkInName);
    await page.locator('#join-contact').fill(`ravi.${uniq}@queueos.example`);
    await page.getByRole('button', { name: 'Get Queue Token' }).click();
    await expect(page.getByText('Walk-In Token Issued')).toBeVisible({ timeout: 10_000 });

    const trackLink = page.locator('a[href*="/track/"]').first();
    await expect(trackLink).toBeVisible();
    const href = (await trackLink.getAttribute('href')) || '';
    expect(href).toContain('/track/');

    await trackLink.click();
    await page.waitForURL(/\/track\//);
    await expect(page.locator('#root')).toBeVisible();
    const trackerText = await page.evaluate(() => document.body.innerText);
    expect(trackerText).not.toContain(walkInName);
    expect(trackerText).not.toContain(`ravi.${uniq}`);

    await page.goto(`${baseURL}/display`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('QueueOS Display')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('General Intake').first()).toBeVisible({ timeout: 10_000 });

    // 3. Staff sign-in -> Reception check -> Counter desk Call Next / Start Serving / Complete -> Analytics
    const authLogs: string[] = [];
    page.on('response', (res) => {
      if (res.url().includes('/api/v1/auth/')) {
        authLogs.push(`${res.request().method()} ${new URL(res.url()).pathname} -> ${res.status()}`);
      }
    });

    await page.goto(`${baseURL}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByLabel(/email/i).fill('admin@sunrise-demo.queueos.local');
    await page.getByLabel(/password/i).fill(process.env.SEED_DEMO_PASSWORD || 'QueueDev123!');
    await page.getByRole('button', { name: /sign in/i }).click();
    await page.waitForURL((url) => !url.pathname.startsWith('/login'));

    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Reception' }).click();
    await page.waitForURL(/\/reception/);
    await expect(
      page.locator('[aria-label="Today\'s queue sessions"]'),
      `Reception missing sessions; auth=[${authLogs.join(', ')}] body=${await page.evaluate(() => document.body.innerText.slice(0, 300))}`,
    ).toBeVisible({ timeout: 10_000 });

    // Mobile responsive check on Desk too
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Counter' }).click();
    await page.waitForURL(/\/counter/);
    await expect(page.getByRole('heading', { name: /Active Dispatch Deck/i })).toBeVisible({ timeout: 10_000 });
    await page.setViewportSize({ width: 375, height: 800 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(4);

    await page.setViewportSize({ width: 1280, height: 800 });
    const openBtn = page.getByRole('button', { name: 'Open', exact: true });
    if (await openBtn.isEnabled()) {
      await openBtn.click();
    }
    const callNextBtn = page.getByRole('button', { name: 'Call Next', exact: true });
    await expect(callNextBtn).toBeEnabled({ timeout: 10_000 });
    await callNextBtn.click();

    const startBtn = page.getByRole('button', { name: 'Start Serving', exact: true });
    await expect(startBtn).toBeVisible({ timeout: 10_000 });
    await startBtn.click();

    const completeBtn = page.getByRole('button', { name: 'Complete', exact: true });
    await expect(completeBtn).toBeVisible({ timeout: 10_000 });
    await completeBtn.click();

    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Analytics' }).click();
    await expect(page.getByRole('heading', { name: /Branch & Queue Analytics/i })).toBeVisible({ timeout: 10_000 });

    expect(errors).toEqual([]);
    await ctx.close();
  });
});
