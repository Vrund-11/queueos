import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const MOCK_BRANCH = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'north-clinic',
  name: 'North Clinic',
  timezone: 'America/New_York',
  address: '120 North Ave',
  status: 'active',
  organisationName: 'Sunrise Demo Health',
  organisationSlug: 'sunrise-demo',
  activeServiceCount: 2,
};

const MOCK_SERVICES = [
  {
    id: '22222222-2222-4222-8222-222222222221',
    name: 'General Intake',
    code: 'GEN',
    tokenPrefix: 'G',
    slotDurationMinutes: 30,
    averageDurationMinutes: 15,
    slotCapacity: 1,
    capacityPerDay: 80,
    active: true,
  },
];

const MOCK_AUTH = {
  accessToken: 'mock-access-token',
  user: {
    id: '33333333-3333-4333-8333-333333333331',
    email: 'admin@sunrise-demo.queueos.local',
    fullName: 'Sunrise Admin',
    isPlatformAdmin: false,
  },
  memberships: [
    {
      organisationId: '44444444-4444-4444-8444-444444444441',
      organisationName: 'Sunrise Demo Health',
      organisationSlug: 'sunrise-demo',
      branchId: MOCK_BRANCH.id,
      branchName: MOCK_BRANCH.name,
      role: 'org_admin',
    },
  ],
};

async function installMockApi(page: import('@playwright/test').Page, authenticated: boolean) {
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path === '/api/v1/auth/refresh') {
      return route.fulfill({
        status: authenticated ? 200 : 401,
        contentType: 'application/json',
        body: JSON.stringify(authenticated ? MOCK_AUTH : { error: { code: 'UNAUTHORIZED', message: 'No session' } }),
      });
    }
    if (path === '/api/v1/public/branches') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ branches: [MOCK_BRANCH] }) });
    }
    if (path.endsWith('/services')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ services: MOCK_SERVICES }) });
    }
    if (path === '/api/v1/public/availability') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ slots: [] }) });
    }
    if (path.endsWith('/display')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          branchId: MOCK_BRANCH.id,
          branchName: MOCK_BRANCH.name,
          updatedAt: new Date().toISOString(),
          nowServing: [{ displayCode: 'G-001', counterName: 'Counter 1', serviceName: 'General Intake' }],
          nowCalling: [{ displayCode: 'G-002', counterName: 'Counter 2', serviceName: 'General Intake' }],
          services: [{ serviceId: MOCK_SERVICES[0].id, serviceName: 'General Intake', waitingCount: 2, activeCounters: 2, estimatedWaitMinutes: 15, isEstimate: true }],
          queueSessionIds: [],
        }),
      });
    }
    if (path === '/api/v1/branches') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ branches: [MOCK_BRANCH] }) });
    }
    if (path.includes('/queues/today')) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ branchId: MOCK_BRANCH.id, sessions: [], tokens: [] }) });
    }
    if (path === '/api/v1/counters') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          counters: [{ id: '55555555-5555-4555-8555-555555555551', branchId: MOCK_BRANCH.id, name: 'Counter 1', counterNumber: 1, status: 'open', active: true }],
        }),
      });
    }
    if (path === '/api/v1/analytics/wait-times') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ branchId: MOCK_BRANCH.id, from: '2026-12-22', to: '2026-12-22', averageWaitMinutes: 8.5, averageServiceMinutes: 12, slaComplianceRate: 0.94, totalServed: 24, hourly: [] }),
      });
    }
    if (path === '/api/v1/analytics/no-shows') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ branchId: MOCK_BRANCH.id, from: '2026-12-22', to: '2026-12-22', totalAppointments: 18, noShowCount: 1, noShowRate: 0.05, appointmentUtilisationRate: 0.9, counterThroughput: [] }),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });
}

test.describe('QueueOS WCAG 2.1 AA Accessibility Suite', () => {
  test('public landing, login, book, join, and display pass axe with zero critical or serious violations', async ({ page }) => {
    if (!process.env.E2E_FULL) {
      await installMockApi(page, false);
    }

    for (const route of ['/', '/login', '/book', '/join', '/display']) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).toBeVisible();
      await page.waitForTimeout(300);

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `Severe axe violations on ${route}: ${JSON.stringify(severe, null, 2)}`).toEqual([]);
    }
  });

  test('authenticated reception, counter desk, analytics, and admin pass axe with zero critical or serious violations', async ({ page }) => {
    if (process.env.E2E_FULL) {
      await page.goto('/login', { waitUntil: 'domcontentloaded' });
      await page.getByLabel(/email/i).fill('admin@sunrise-demo.queueos.local');
      await page.getByLabel(/password/i).fill(process.env.SEED_DEMO_PASSWORD || 'QueueDev123!');
      await page.getByRole('button', { name: /sign in/i }).click();
      await page.waitForURL((url) => !url.pathname.startsWith('/login'));
    } else {
      await installMockApi(page, true);
    }

    for (const route of ['/reception', '/desk', '/analytics', '/admin']) {
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).toBeVisible();
      await page.waitForTimeout(300);

      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa'])
        .analyze();
      const severe = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
      expect(severe, `Severe axe violations on ${route}: ${JSON.stringify(severe, null, 2)}`).toEqual([]);
    }
  });
});
