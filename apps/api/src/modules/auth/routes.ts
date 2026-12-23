import { randomUUID } from 'node:crypto';
import type { AppEnv } from '@queueos/config';
import {
  ERROR_CODES,
  acceptInvitationRequestSchema,
  loginRequestSchema,
  registerRequestSchema,
  type Role,
} from '@queueos/contracts';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Database } from '../../db/client.js';
import {
  invitations,
  memberships,
  organisations,
  refreshSessions,
  users,
} from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import {
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  assertCsrfOrigin,
  assertOrgAccess,
  createAuthenticatePreHandler,
  generateOpaqueToken,
  hashPassword,
  loadUserAuthContext,
  sha256Hex,
  signAccessToken,
  truncateIpPrefix,
  verifyPassword,
} from '../../plugins/auth.js';

function setRefreshCookie(reply: FastifyReply, env: AppEnv, rawToken: string): void {
  reply.setCookie(REFRESH_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    path: REFRESH_COOKIE_PATH,
    secure: env.COOKIE_SECURE,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60,
  });
}

function clearRefreshCookie(reply: FastifyReply, env: AppEnv): void {
  reply.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    path: REFRESH_COOKIE_PATH,
    secure: env.COOKIE_SECURE,
  });
}

const orgIdParamSchema = z.object({
  organisationId: z.string().uuid(),
});

// Precomputed dummy Argon2id hash to equalize /login response timing on unknown emails
const DUMMY_PASSWORD_HASH_PROMISE = hashPassword('queueos-dummy-timing-guard-password');

export function registerAuthRoutes(app: FastifyInstance, env: AppEnv, db: Database): void {
  const authenticate = createAuthenticatePreHandler(env, db);

  app.post(
    '/api/v1/auth/register',
    { config: { rateLimit: { max: 5, timeWindow: 60_000 } } },
    async (request, reply) => {
    const body = registerRequestSchema.parse(request.body);
    const emailLower = body.email.toLowerCase();
    const passwordHash = await hashPassword(body.password);

    const createdUser = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, emailLower), isNull(users.deletedAt)))
        .limit(1);

      if (existing) {
        throw new AppError(409, ERROR_CODES.EMAIL_EXISTS, 'Email is already registered');
      }

      const [insertedUser] = await tx
        .insert(users)
        .values({
          email: emailLower,
          passwordHash,
          fullName: body.fullName,
          isPlatformAdmin: false,
          status: 'active',
        })
        .returning({ id: users.id });

      if (!insertedUser) {
        throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Failed to create user');
      }

      if (body.organisationSlug) {
        const [org] = await tx
          .select({ id: organisations.id, status: organisations.status })
          .from(organisations)
          .where(and(eq(organisations.slug, body.organisationSlug), isNull(organisations.deletedAt)))
          .limit(1);

        if (!org || org.status !== 'active') {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found');
        }

        await tx.insert(memberships).values({
          userId: insertedUser.id,
          organisationId: org.id,
          branchId: null,
          role: 'customer',
          status: 'active',
        });
      }

      return insertedUser;
    });

    const ctx = await loadUserAuthContext(db, createdUser.id);
    if (!ctx) {
      throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Failed to load user context');
    }

    const rawRefresh = generateOpaqueToken(32);
    const refreshExpiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
    await db.insert(refreshSessions).values({
      userId: ctx.userId,
      familyId: randomUUID(),
      tokenHash: sha256Hex(rawRefresh),
      userAgent: request.headers['user-agent']?.slice(0, 200) ?? null,
      ipPrefix: truncateIpPrefix(request.ip),
      expiresAt: refreshExpiresAt,
    });

    const accessToken = await signAccessToken(env, {
      sub: ctx.userId,
      isPlatformAdmin: ctx.isPlatformAdmin,
      orgIds: ctx.memberships.map((m) => m.organisationId),
    });

    setRefreshCookie(reply, env, rawRefresh);
    return reply.status(201).send({
      accessToken,
      user: {
        id: ctx.userId,
        email: ctx.email,
        fullName: ctx.fullName,
        isPlatformAdmin: ctx.isPlatformAdmin,
      },
      memberships: ctx.memberships,
    });
  });

  app.post(
    '/api/v1/auth/login',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
      const body = loginRequestSchema.parse(request.body);
      const emailLower = body.email.toLowerCase();

      const [user] = await db
        .select({
          id: users.id,
          email: users.email,
          passwordHash: users.passwordHash,
          fullName: users.fullName,
          isPlatformAdmin: users.isPlatformAdmin,
          status: users.status,
        })
        .from(users)
        .where(and(eq(users.email, emailLower), isNull(users.deletedAt)))
        .limit(1);

      if (!user || user.status !== 'active') {
        const dummyHash = await DUMMY_PASSWORD_HASH_PROMISE;
        await verifyPassword(dummyHash, body.password);
        throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, 'Invalid email or password');
      }

    const valid = await verifyPassword(user.passwordHash, body.password);
    if (!valid) {
      throw new AppError(401, ERROR_CODES.INVALID_CREDENTIALS, 'Invalid email or password');
    }

    await db
      .update(users)
      .set({ lastLoginAt: new Date(), updatedAt: new Date() })
      .where(eq(users.id, user.id));

    const ctx = await loadUserAuthContext(db, user.id);
    if (!ctx) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Account unavailable');
    }

    const rawRefresh = generateOpaqueToken(32);
    const refreshExpiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
    await db.insert(refreshSessions).values({
      userId: ctx.userId,
      familyId: randomUUID(),
      tokenHash: sha256Hex(rawRefresh),
      userAgent: request.headers['user-agent']?.slice(0, 200) ?? null,
      ipPrefix: truncateIpPrefix(request.ip),
      expiresAt: refreshExpiresAt,
    });

    const accessToken = await signAccessToken(env, {
      sub: ctx.userId,
      isPlatformAdmin: ctx.isPlatformAdmin,
      orgIds: ctx.memberships.map((m) => m.organisationId),
    });

    setRefreshCookie(reply, env, rawRefresh);
    return reply.status(200).send({
      accessToken,
      user: {
        id: ctx.userId,
        email: ctx.email,
        fullName: ctx.fullName,
        isPlatformAdmin: ctx.isPlatformAdmin,
      },
      memberships: ctx.memberships,
    });
  });

  app.post(
    '/api/v1/auth/refresh',
    { config: { rateLimit: { max: 20, timeWindow: 60_000 } } },
    async (request, reply) => {
    assertCsrfOrigin(request, env);

    const rawToken = request.cookies[REFRESH_COOKIE_NAME];
    if (!rawToken) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Missing refresh cookie');
    }

    const tokenHash = sha256Hex(rawToken);
    const now = new Date();

    const outcome = await db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(refreshSessions)
        .where(eq(refreshSessions.tokenHash, tokenHash))
        .for('update')
        .limit(1);

      if (!session) {
        return { kind: 'missing' as const };
      }

      if (session.rotatedAt !== null || session.revokedAt !== null) {
        // Reuse detected: revoke the entire token family immediately
        await tx
          .update(refreshSessions)
          .set({ revokedAt: now })
          .where(and(eq(refreshSessions.familyId, session.familyId), isNull(refreshSessions.revokedAt)));
        return { kind: 'reused' as const, familyId: session.familyId };
      }

      if (session.expiresAt <= now) {
        await tx
          .update(refreshSessions)
          .set({ revokedAt: now })
          .where(eq(refreshSessions.id, session.id));
        return { kind: 'expired' as const };
      }

      const nextRawToken = generateOpaqueToken(32);
      const nextExpiresAt = new Date(now.getTime() + env.REFRESH_TOKEN_TTL_DAYS * 86_400_000);

      await tx
        .update(refreshSessions)
        .set({ rotatedAt: now })
        .where(eq(refreshSessions.id, session.id));

      await tx.insert(refreshSessions).values({
        userId: session.userId,
        familyId: session.familyId,
        tokenHash: sha256Hex(nextRawToken),
        userAgent: request.headers['user-agent']?.slice(0, 200) ?? session.userAgent,
        ipPrefix: truncateIpPrefix(request.ip) ?? session.ipPrefix,
        expiresAt: nextExpiresAt,
      });

      return { kind: 'rotated' as const, userId: session.userId, nextRawToken };
    });

    if (outcome.kind === 'reused') {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.REFRESH_REUSED, 'Refresh token reuse detected; session family revoked');
    }

    if (outcome.kind === 'missing') {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Invalid refresh session');
    }

    if (outcome.kind === 'expired') {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.TOKEN_EXPIRED, 'Refresh session expired');
    }

    const ctx = await loadUserAuthContext(db, outcome.userId);
    if (!ctx) {
      clearRefreshCookie(reply, env);
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Account is disabled');
    }

    const accessToken = await signAccessToken(env, {
      sub: ctx.userId,
      isPlatformAdmin: ctx.isPlatformAdmin,
      orgIds: ctx.memberships.map((m) => m.organisationId),
    });

    setRefreshCookie(reply, env, outcome.nextRawToken);
    return reply.status(200).send({
      accessToken,
      user: {
        id: ctx.userId,
        email: ctx.email,
        fullName: ctx.fullName,
        isPlatformAdmin: ctx.isPlatformAdmin,
      },
      memberships: ctx.memberships,
    });
  });

  app.post('/api/v1/auth/logout', async (request, reply) => {
    assertCsrfOrigin(request, env);

    const rawToken = request.cookies[REFRESH_COOKIE_NAME];
    if (rawToken) {
      const tokenHash = sha256Hex(rawToken);
      const now = new Date();
      await db.transaction(async (tx) => {
        const [session] = await tx
          .select({ familyId: refreshSessions.familyId })
          .from(refreshSessions)
          .where(eq(refreshSessions.tokenHash, tokenHash))
          .limit(1);

        if (session) {
          await tx
            .update(refreshSessions)
            .set({ revokedAt: now })
            .where(and(eq(refreshSessions.familyId, session.familyId), isNull(refreshSessions.revokedAt)));
        }
      });
    }

    clearRefreshCookie(reply, env);
    return reply.status(200).send({ ok: true });
  });

  app.get('/api/v1/auth/me', { preHandler: [authenticate] }, async (request, reply) => {
    const auth = request.auth!;
    return reply.status(200).send({
      user: {
        id: auth.userId,
        email: auth.email,
        fullName: auth.fullName,
        isPlatformAdmin: auth.isPlatformAdmin,
      },
      memberships: auth.memberships,
    });
  });

  app.post(
    '/api/v1/auth/invitations/accept',
    { config: { rateLimit: { max: 10, timeWindow: 60_000 } } },
    async (request, reply) => {
    const body = acceptInvitationRequestSchema.parse(request.body);
    const tokenHash = sha256Hex(body.token);
    const now = new Date();

    // Optional Bearer auth for existing users accepting an invitation
    let callerAuth: Awaited<ReturnType<typeof loadUserAuthContext>> = null;
    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      await authenticate(request);
      callerAuth = request.auth ?? null;
    }

    const accepted = await db.transaction(async (tx) => {
      const [invite] = await tx
        .select()
        .from(invitations)
        .where(eq(invitations.tokenHash, tokenHash))
        .for('update')
        .limit(1);

      if (!invite) {
        throw new AppError(404, ERROR_CODES.INVITATION_INVALID, 'Invitation not found');
      }
      if (invite.revokedAt !== null) {
        throw new AppError(409, ERROR_CODES.INVITATION_INVALID, 'Invitation has been revoked');
      }
      if (invite.acceptedAt !== null) {
        throw new AppError(
          409,
          ERROR_CODES.INVITATION_ALREADY_ACCEPTED,
          'Invitation has already been accepted',
        );
      }
      if (invite.expiresAt <= now) {
        throw new AppError(409, ERROR_CODES.INVITATION_EXPIRED, 'Invitation has expired');
      }

      const inviteEmail = invite.email.toLowerCase();

      if (callerAuth) {
        if (callerAuth.isPlatformAdmin) {
          throw new AppError(
            403,
            ERROR_CODES.FORBIDDEN,
            'Platform administrators cannot accept tenant invitations',
          );
        }
        if (callerAuth.email.toLowerCase() !== inviteEmail) {
          throw new AppError(
            403,
            ERROR_CODES.FORBIDDEN,
            'Authenticated user email does not match invitation recipient',
          );
        }
      }

      const [existingUser] = await tx
        .select({
          id: users.id,
          isPlatformAdmin: users.isPlatformAdmin,
          status: users.status,
        })
        .from(users)
        .where(and(eq(users.email, inviteEmail), isNull(users.deletedAt)))
        .for('update')
        .limit(1);

      let userId: string;

      if (existingUser) {
        if (existingUser.isPlatformAdmin) {
          throw new AppError(
            403,
            ERROR_CODES.FORBIDDEN,
            'Platform administrators cannot accept tenant invitations',
          );
        }
        if (!callerAuth || callerAuth.userId !== existingUser.id) {
          // Takeover guard: prevent unauthenticated caller from hijacking an existing account
          throw new AppError(
            401,
            ERROR_CODES.UNAUTHENTICATED,
            'Sign in as the invited account to accept this invitation',
          );
        }
        if (existingUser.status !== 'active') {
          throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Invited user account is disabled');
        }
        userId = existingUser.id;
      } else {
        if (!body.password || !body.fullName) {
          throw new AppError(
            400,
            ERROR_CODES.VALIDATION_ERROR,
            'fullName and password are required to create an invited account',
          );
        }
        const passwordHash = await hashPassword(body.password);
        const [newUser] = await tx
          .insert(users)
          .values({
            email: inviteEmail,
            passwordHash,
            fullName: body.fullName,
            isPlatformAdmin: false,
            status: 'active',
          })
          .returning({ id: users.id });

        if (!newUser) {
          throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, 'Failed to provision user');
        }
        userId = newUser.id;
      }

      const [membership] = await tx
        .insert(memberships)
        .values({
          userId,
          organisationId: invite.organisationId,
          branchId: invite.branchId,
          role: invite.role as Role,
          status: 'active',
        })
        .onConflictDoNothing()
        .returning();

      await tx
        .update(invitations)
        .set({ acceptedAt: now })
        .where(eq(invitations.id, invite.id));

      return {
        invitationId: invite.id,
        userId,
        organisationId: invite.organisationId,
        branchId: invite.branchId,
        role: invite.role,
        membershipId: membership?.id ?? null,
      };
    });

    return reply.status(200).send(accepted);
  });

  // Cross-tenant anti-enumeration check endpoint (returns 404 for non-member orgs)
  app.get(
    '/api/v1/organisations/:organisationId',
    { preHandler: [authenticate] },
    async (request, reply) => {
      const { organisationId } = orgIdParamSchema.parse(request.params);
      assertOrgAccess(request.auth!, organisationId);

      const [org] = await db
        .select({
          id: organisations.id,
          name: organisations.name,
          slug: organisations.slug,
          timezone: organisations.timezone,
          status: organisations.status,
        })
        .from(organisations)
        .where(and(eq(organisations.id, organisationId), isNull(organisations.deletedAt)))
        .limit(1);

      if (!org) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Resource not found');
      }

      return reply.status(200).send({ organisation: org });
    },
  );
}
