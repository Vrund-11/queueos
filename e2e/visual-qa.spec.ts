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

const MOCK_COUNTER = {
  id: '55555555-5555-4555-8555-555555555551',
  branchId: MOCK_BRANCH.id,
  name: 'Counter 1',
  counterNumber: 1,
  status: 'open',
  active: true,
  services: [{ id: MOCK_SERVICES[0].id, name: 'General Intake', code: 'GEN' }],
};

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

    if (path.endsWith('/stream')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: ': connected\n\n',
      });
    }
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
    if (path.endsWith('/services') || path === '/api/v1/services') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ services: MOCK_SERVICES }) });
    }
    if (path === '/api/v1/public/availability') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          slots: [
            {
              slotStartUtc: '2027-01-18T14:00:00.000Z',
              slotEndUtc: '2027-01-18T14:30:00.000Z',
              slotStartLocal: '09:00',
              utcOffset: '-05:00',
              dstAdjusted: false,
              capacity: 1,
              remaining: 1,
              available: true,
            },
          ],
        }),
      });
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
    if (path.includes('/public/tokens/')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          tokenId: '66666666-6666-4666-8666-666666666661',
          queueSessionId: '77777777-7777-4777-8777-777777777771',
          branchName: MOCK_BRANCH.name,
          serviceName: 'General Intake',
          displayCode: 'G-003',
          status: 'waiting',
          positionAhead: 1,
          estimatedWaitMinutes: 15,
          isEstimate: true,
          counterName: null,
          updatedAt: new Date().toISOString(),
        }),
      });
    }
    if (path === '/api/v1/branches') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ branches: [MOCK_BRANCH] }) });
    }
    if (path.includes('/queues/today')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          branchId: MOCK_BRANCH.id,
          sessions: [
            {
              queueSessionId: '77777777-7777-4777-8777-777777777771',
              serviceId: MOCK_SERVICES[0].id,
              serviceName: 'General Intake',
              serviceCode: 'GEN',
              businessDate: '2026-12-23',
              status: 'open',
              waitingCount: 1,
              calledCount: 0,
              servingCount: 0,
              openCounters: 1,
              estimatedWaitMinutes: 15,
            },
          ],
          tokens: [],
        }),
      });
    }
    if (path === '/api/v1/counters') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ counters: [MOCK_COUNTER] }) });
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
    if (path === '/api/v1/notifications') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ notifications: [] }) });
    }
    if (path === '/api/v1/memberships') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ memberships: [] }) });
    }
    if (path === '/api/v1/invitations') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ invitations: [] }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });
}

async function assertCleanLayout(page: import('@playwright/test').Page, route: string, errors: string[]) {
  await page.goto(route, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#root')).toBeVisible();
  await page.waitForTimeout(300);

  const metrics = await page.evaluate(() => ({
    textLen: document.body.innerText.trim().length,
    overflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  expect(metrics.textLen, `${route} rendered empty body`).toBeGreaterThan(20);
  expect(metrics.overflowPx, `${route} horizontal overflow ${metrics.overflowPx}px`).toBeLessThanOrEqual(4);
  expect(errors, `Errors on ${route}: ${errors.join(' | ')}`).toEqual([]);
}

test.describe('QueueOS Visual & Responsive QA', () => {
  test('renders public landing, login, booking, walk-in, tracker, and display cleanly on desktop and mobile', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('401') && !text.includes('Failed to load resource')) {
          errors.push(text);
        }
      }
    });

    if (!process.env.E2E_FULL) {
      await installMockApi(page, false);
    }

    const publicRoutes = ['/', '/login', '/book', '/join', '/display'];
    if (!process.env.E2E_FULL) {
      publicRoutes.push('/track/demo-opaque-token');
    }

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 800 });
      for (const route of publicRoutes) {
        await assertCleanLayout(page, route, errors);
      }
    }
  });

  test('renders authenticated staff screens cleanly without errors or overflow', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('401') && !text.includes('Failed to load resource')) {
          errors.push(text);
        }
      }
    });

    if (process.env.E2E_FULL) {
      await page.goto('/login', { waitUntil: 'domcontentloaded' });
      await page.getByLabel(/email/i).fill('admin@sunrise-demo.queueos.local');
      await page.getByLabel(/password/i).fill(process.env.SEED_DEMO_PASSWORD || 'QueueDev123!');
      await page.getByRole('button', { name: /sign in/i }).click();
      await page.waitForURL((url) => !url.pathname.startsWith('/login'));
    } else {
      await installMockApi(page, true);
    }

    for (const width of [1280, 375]) {
      await page.setViewportSize({ width, height: 800 });
      for (const route of ['/reception', '/desk', '/analytics', '/admin', '/notifications']) {
        await assertCleanLayout(page, route, errors);
      }
    }
  });
});
