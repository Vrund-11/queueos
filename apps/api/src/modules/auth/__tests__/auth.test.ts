import { randomUUID } from 'node:crypto';
import { loadDotEnvFile, loadEnv } from '@queueos/config';
import { ERROR_CODES } from '@queueos/contracts';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type AppInstance } from '../../../app.js';
import { runMigrations } from '../../../db/migrate.js';
import { seedDatabase } from '../../../db/seed.js';
import {
  invitations,
  memberships,
  organisations,
  refreshSessions,
  users,
} from '../../../db/schema/index.js';
import {
  REFRESH_COOKIE_NAME,
  generateOpaqueToken,
  hashPassword,
  requireRole,
  sha256Hex,
  verifyPassword,
} from '../../../plugins/auth.js';

function extractCookieValue(setCookieHeader: string | string[] | undefined, name: string): string | null {
  if (!setCookieHeader) return null;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const item of list) {
    const firstPart = item.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx > 0 && firstPart.slice(0, eqIdx) === name) {
      return decodeURIComponent(firstPart.slice(eqIdx + 1));
    }
  }
  return null;
}

describe('Auth, RBAC, and Multi-Tenant Isolation (Live PG)', () => {
  let instance: AppInstance;
  const createdUserEmails: string[] = [];
  const createdInviteIds: string[] = [];

  beforeAll(async () => {
    loadDotEnvFile();
    const env = loadEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });
    await runMigrations(env.DATABASE_URL);
    await seedDatabase(env);
    instance = await buildApp({
      env,
      redis: null,
      enableRateLimit: false,
    });
    await instance.app.ready();
  }, 30_000);

  afterAll(async () => {
    if (instance) {
      const db = instance.dbClient.db;
      for (const inviteId of createdInviteIds) {
        await db.delete(invitations).where(eq(invitations.id, inviteId));
      }
      for (const email of createdUserEmails) {
        const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
        if (u) {
          await db.delete(refreshSessions).where(eq(refreshSessions.userId, u.id));
          await db.delete(memberships).where(eq(memberships.userId, u.id));
          await db.delete(users).where(eq(users.id, u.id));
        }
      }
      await instance.close();
    }
  });

  it('hashes and verifies passwords with Argon2id', async () => {
    const hashed = await hashPassword('QueueDev123!');
    expect(hashed.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hashed, 'QueueDev123!')).toBe(true);
    expect(await verifyPassword(hashed, 'WrongPass!')).toBe(false);
  });

  it('serves /api/v1/health with X-Request-Id and /docs OpenAPI spec', async () => {
    const res = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { 'x-request-id': 'req-test-health-1' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['x-request-id']).toBe('req-test-health-1');

    const docs = await instance.app.inject({
      method: 'GET',
      url: '/docs/json',
    });
    expect(docs.statusCode).toBe(200);
    expect(docs.json().openapi).toBeDefined();
  });

  it('registers a user, logs in, fetches /me, and rejects duplicate email', async () => {
    const email = `reg.${randomUUID().slice(0, 8)}@example.test`;
    createdUserEmails.push(email);

    const regRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email,
        password: 'StrongTestPassword1!',
        fullName: 'Register Test User',
        organisationSlug: 'sunrise-demo',
      },
    });
    expect(regRes.statusCode).toBe(201);
    const regBody = regRes.json();
    expect(regBody.accessToken).toBeTypeOf('string');
    expect(regBody.user.email).toBe(email);
    expect(regBody.memberships).toHaveLength(1);
    expect(regBody.memberships[0].role).toBe('customer');

    const dupRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email,
        password: 'StrongTestPassword1!',
        fullName: 'Duplicate User',
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error.code).toBe(ERROR_CODES.EMAIL_EXISTS);

    const meRes = await instance.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${regBody.accessToken}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.email).toBe(email);
  });

  it('rotates refresh tokens and revokes entire family on reuse', async () => {
    const loginRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'admin@sunrise-demo.queueos.local',
        password: instance.env.SEED_DEMO_PASSWORD,
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const token1 = extractCookieValue(loginRes.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(token1).toBeTruthy();

    // Valid rotation: token1 -> token2
    const refresh1 = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        origin: instance.env.APP_ORIGIN,
        cookie: `${REFRESH_COOKIE_NAME}=${token1}`,
      },
    });
    expect(refresh1.statusCode).toBe(200);
    const token2 = extractCookieValue(refresh1.headers['set-cookie'], REFRESH_COOKIE_NAME);
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    // Replay old token1 -> must trigger REFRESH_REUSED and revoke whole family
    const replayRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        origin: instance.env.APP_ORIGIN,
        cookie: `${REFRESH_COOKIE_NAME}=${token1}`,
      },
    });
    expect(replayRes.statusCode).toBe(401);
    expect(replayRes.json().error.code).toBe(ERROR_CODES.REFRESH_REUSED);

    // Now even token2 (same family) must be rejected!
    const compromisedFollowup = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        origin: instance.env.APP_ORIGIN,
        cookie: `${REFRESH_COOKIE_NAME}=${token2}`,
      },
    });
    expect(compromisedFollowup.statusCode).toBe(401);
    expect(compromisedFollowup.json().error.code).toBe(ERROR_CODES.REFRESH_REUSED);
  });

  it('rejects CSRF cross-origin requests on /refresh and /logout', async () => {
    const refreshRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        origin: 'https://evil.attacker.test',
        cookie: `${REFRESH_COOKIE_NAME}=dummy`,
      },
    });
    expect(refreshRes.statusCode).toBe(403);
    expect(refreshRes.json().error.code).toBe(ERROR_CODES.CSRF_ORIGIN_MISMATCH);

    const logoutRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: {
        origin: 'https://evil.attacker.test',
      },
    });
    expect(logoutRes.statusCode).toBe(403);
    expect(logoutRes.json().error.code).toBe(ERROR_CODES.CSRF_ORIGIN_MISMATCH);
  });

  it('handles invitation acceptance with locked tx, takeover guard, and platform_admin guard', async () => {
    const db = instance.dbClient.db;
    const [sunriseOrg] = await db
      .select({ id: organisations.id })
      .from(organisations)
      .where(eq(organisations.slug, 'sunrise-demo'))
      .limit(1);
    expect(sunriseOrg).toBeDefined();

    // 1. Concurrent locked tx acceptance for a brand-new invited user
    const newInviteEmail = `invited.${randomUUID().slice(0, 8)}@example.test`;
    createdUserEmails.push(newInviteEmail);
    const rawInviteToken = generateOpaqueToken(24);
    const [inviteRow] = await db
      .insert(invitations)
      .values({
        organisationId: sunriseOrg!.id,
        email: newInviteEmail,
        role: 'receptionist',
        tokenHash: sha256Hex(rawInviteToken),
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning({ id: invitations.id });
    createdInviteIds.push(inviteRow!.id);

    const [attemptA, attemptB] = await Promise.all([
      instance.app.inject({
        method: 'POST',
        url: '/api/v1/auth/invitations/accept',
        payload: {
          token: rawInviteToken,
          fullName: 'Invited Receptionist',
          password: 'InvitedStrongPassword1!',
        },
      }),
      instance.app.inject({
        method: 'POST',
        url: '/api/v1/auth/invitations/accept',
        payload: {
          token: rawInviteToken,
          fullName: 'Invited Receptionist',
          password: 'InvitedStrongPassword1!',
        },
      }),
    ]);

    const statuses = [attemptA.statusCode, attemptB.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    // 2. Takeover guard: different authenticated user cannot accept someone else's invitation
    const takeoverEmail = `target.${randomUUID().slice(0, 8)}@example.test`;
    const takeoverToken = generateOpaqueToken(24);
    const [takeoverInvite] = await db
      .insert(invitations)
      .values({
        organisationId: sunriseOrg!.id,
        email: takeoverEmail,
        role: 'service_agent',
        tokenHash: sha256Hex(takeoverToken),
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning({ id: invitations.id });
    createdInviteIds.push(takeoverInvite!.id);

    const attackerLogin = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'reception@sunrise-demo.queueos.local',
        password: instance.env.SEED_DEMO_PASSWORD,
      },
    });
    const attackerJwt = attackerLogin.json().accessToken;

    const takeoverRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      headers: { authorization: `Bearer ${attackerJwt}` },
      payload: { token: takeoverToken },
    });
    expect(takeoverRes.statusCode).toBe(403);
    expect(takeoverRes.json().error.code).toBe(ERROR_CODES.FORBIDDEN);

    // 3. platform_admin guard: platform admin cannot accept tenant invitation
    const platToken = generateOpaqueToken(24);
    const [platInvite] = await db
      .insert(invitations)
      .values({
        organisationId: sunriseOrg!.id,
        email: 'platform@queueos.example',
        role: 'org_admin',
        tokenHash: sha256Hex(platToken),
        expiresAt: new Date(Date.now() + 3_600_000),
      })
      .returning({ id: invitations.id });
    createdInviteIds.push(platInvite!.id);

    const platLogin = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'platform@queueos.example',
        password: instance.env.SEED_DEMO_PASSWORD,
      },
    });
    expect(platLogin.statusCode).toBe(200);
    const platJwt = platLogin.json().accessToken;

    const platAcceptRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      headers: { authorization: `Bearer ${platJwt}` },
      payload: { token: platToken },
    });
    expect(platAcceptRes.statusCode).toBe(403);
    expect(platAcceptRes.json().error.code).toBe(ERROR_CODES.FORBIDDEN);

    // Unauthenticated attempt against existing user email also blocked by takeover guard
    const unauthTakeover = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/invitations/accept',
      payload: { token: platToken },
    });
    expect(unauthTakeover.statusCode).toBe(403);
  });

  it('enforces cross-tenant 404 anti-enumeration and RBAC role checks', async () => {
    const db = instance.dbClient.db;
    const [sunriseOrg] = await db
      .select({ id: organisations.id })
      .from(organisations)
      .where(and(eq(organisations.slug, 'sunrise-demo')))
      .limit(1);
    const [crestviewOrg] = await db
      .select({ id: organisations.id })
      .from(organisations)
      .where(and(eq(organisations.slug, 'crestview-demo')))
      .limit(1);

    const loginRes = await instance.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: {
        email: 'customer@sunrise-demo.queueos.local',
        password: instance.env.SEED_DEMO_PASSWORD,
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const customerJwt = loginRes.json().accessToken;

    // Own org succeeds
    const ownOrgRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/organisations/${sunriseOrg!.id}`,
      headers: { authorization: `Bearer ${customerJwt}` },
    });
    expect(ownOrgRes.statusCode).toBe(200);
    expect(ownOrgRes.json().organisation.slug).toBe('sunrise-demo');

    // Cross-org lookup returns 404 NOT_FOUND (not 403!)
    const crossOrgRes = await instance.app.inject({
      method: 'GET',
      url: `/api/v1/organisations/${crestviewOrg!.id}`,
      headers: { authorization: `Bearer ${customerJwt}` },
    });
    expect(crossOrgRes.statusCode).toBe(404);
    expect(crossOrgRes.json().error.code).toBe(ERROR_CODES.NOT_FOUND);

    // Role guard rejects customer for staff-only role
    const guard = requireRole(['org_admin', 'branch_manager']);
    await expect(
      guard({
        auth: {
          userId: randomUUID(),
          email: 'customer@sunrise-demo.queueos.local',
          fullName: 'Customer',
          isPlatformAdmin: false,
          activeTenantOrgId: sunriseOrg!.id,
          memberships: [
            {
              id: randomUUID(),
              organisationId: sunriseOrg!.id,
              organisationSlug: 'sunrise-demo',
              organisationName: 'Sunrise Demo Clinic',
              branchId: null,
              role: 'customer',
              status: 'active',
            },
          ],
        },
        params: {},
      } as never),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: ERROR_CODES.ROLE_REQUIRED,
    });
  });
});
