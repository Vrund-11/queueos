import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import type { AppEnv } from '@queueos/config';
import { ERROR_CODES, type MembershipSummary, type Role } from '@queueos/contracts';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import type { Database } from '../db/client.js';
import { memberships, organisations, users } from '../db/schema/index.js';
import { AppError } from '../lib/errors.js';

export const REFRESH_COOKIE_NAME = 'qos_refresh';
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

const ARGON2ID_OPTIONS = {
  algorithm: 2 as const, // Argon2id
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 1,
};

export interface AccessTokenClaims {
  sub: string;
  isPlatformAdmin: boolean;
  orgIds: string[];
  jti: string;
}

export interface AuthContext {
  userId: string;
  email: string;
  fullName: string;
  isPlatformAdmin: boolean;
  memberships: MembershipSummary[];
  activeTenantOrgId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export async function hashPassword(plain: string): Promise<string> {
  return argon2Hash(plain, ARGON2ID_OPTIONS);
}

export async function verifyPassword(phcHash: string, plain: string): Promise<boolean> {
  try {
    return await argon2Verify(phcHash, plain);
  } catch {
    return false;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function truncateIpPrefix(ip: string | undefined): string | null {
  if (!ip) return null;
  if (ip.includes('.')) {
    const parts = ip.split('.');
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
    }
  }
  if (ip.includes(':')) {
    const parts = ip.split(':').slice(0, 3);
    return `${parts.join(':')}::/48`;
  }
  return null;
}

function getSecretKey(env: AppEnv): Uint8Array {
  return new TextEncoder().encode(env.JWT_ACCESS_SECRET);
}

export async function signAccessToken(
  env: AppEnv,
  claims: Omit<AccessTokenClaims, 'jti'>,
): Promise<string> {
  return new SignJWT({
    isPlatformAdmin: claims.isPlatformAdmin,
    orgIds: claims.orgIds,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(claims.sub)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(env.JWT_ACCESS_TTL)
    .sign(getSecretKey(env));
}

export async function verifyAccessToken(
  env: AppEnv,
  token: string,
): Promise<AccessTokenClaims> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey(env), {
      algorithms: ['HS256'],
    });
    if (typeof payload.sub !== 'string' || typeof payload.jti !== 'string') {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Invalid access token claims');
    }
    return {
      sub: payload.sub,
      jti: payload.jti,
      isPlatformAdmin: payload.isPlatformAdmin === true,
      orgIds: Array.isArray(payload.orgIds)
        ? payload.orgIds.filter((id): id is string => typeof id === 'string')
        : [],
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const code =
      err instanceof Error && err.name === 'JWTExpired'
        ? ERROR_CODES.TOKEN_EXPIRED
        : ERROR_CODES.UNAUTHENTICATED;
    throw new AppError(401, code, 'Invalid or expired access token');
  }
}

/**
 * Loads active user profile and active organisation memberships from PostgreSQL.
 */
export async function loadUserAuthContext(
  db: Database,
  userId: string,
  tenantHeaderOrgId: string | null = null,
): Promise<AuthContext | null> {
  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      isPlatformAdmin: users.isPlatformAdmin,
      status: users.status,
    })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);

  if (!user || user.status !== 'active') {
    return null;
  }

  const rows = await db
    .select({
      id: memberships.id,
      organisationId: memberships.organisationId,
      organisationSlug: organisations.slug,
      organisationName: organisations.name,
      branchId: memberships.branchId,
      role: memberships.role,
      status: memberships.status,
      orgStatus: organisations.status,
      orgDeletedAt: organisations.deletedAt,
    })
    .from(memberships)
    .innerJoin(organisations, eq(memberships.organisationId, organisations.id))
    .where(and(eq(memberships.userId, user.id), eq(memberships.status, 'active')));

  const activeMemberships: MembershipSummary[] = rows
    .filter((r) => r.orgDeletedAt === null && r.orgStatus === 'active')
    .map((r) => ({
      id: r.id,
      organisationId: r.organisationId,
      organisationSlug: r.organisationSlug,
      organisationName: r.organisationName,
      branchId: r.branchId,
      role: r.role as Role,
      status: 'active',
    }));

  const resolvedTenantOrgId = user.isPlatformAdmin
    ? tenantHeaderOrgId
    : (tenantHeaderOrgId && activeMemberships.some((m) => m.organisationId === tenantHeaderOrgId)
        ? tenantHeaderOrgId
        : (activeMemberships[0]?.organisationId ?? null));

  return {
    userId: user.id,
    email: user.email,
    fullName: user.fullName,
    isPlatformAdmin: user.isPlatformAdmin,
    memberships: activeMemberships,
    activeTenantOrgId: resolvedTenantOrgId,
  };
}

/**
 * Verifies the `Origin` (or `Referer` origin) header against configured app origins
 * on cookie-authenticated mutating requests to mitigate CSRF.
 */
export function assertCsrfOrigin(request: FastifyRequest, env: AppEnv): void {
  const allowed = new Set<string>();
  for (const raw of [env.APP_ORIGIN, env.WEB_ORIGIN]) {
    try {
      allowed.add(new URL(raw).origin);
    } catch {
      // ignore invalid
    }
  }

  const secFetchSiteHeader = request.headers['sec-fetch-site'];
  const secFetchSite =
    typeof secFetchSiteHeader === 'string' ? secFetchSiteHeader.trim().toLowerCase() : null;
  if (
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'same-site' &&
    secFetchSite !== 'none'
  ) {
    throw new AppError(403, ERROR_CODES.CSRF_ORIGIN_MISMATCH, 'Cross-site request rejected', {
      secFetchSite,
    });
  }

  const originHeader = request.headers.origin;
  if (typeof originHeader === 'string' && originHeader.length > 0) {
    if (!allowed.has(originHeader)) {
      throw new AppError(403, ERROR_CODES.CSRF_ORIGIN_MISMATCH, 'Cross-origin request rejected', {
        origin: originHeader,
      });
    }
    return;
  }

  const refererHeader = request.headers.referer;
  if (typeof refererHeader === 'string' && refererHeader.length > 0) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      if (!allowed.has(refOrigin)) {
        throw new AppError(403, ERROR_CODES.CSRF_ORIGIN_MISMATCH, 'Cross-origin referer rejected');
      }
      return;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(403, ERROR_CODES.CSRF_ORIGIN_MISMATCH, 'Malformed referer header');
    }
  }

  if (
    env.NODE_ENV === 'production' &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'same-site'
  ) {
    throw new AppError(403, ERROR_CODES.CSRF_ORIGIN_MISMATCH, 'Missing Origin or Referer header');
  }
}

export function createAuthenticatePreHandler(env: AppEnv, db: Database) {
  return async function authenticate(request: FastifyRequest): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Missing Bearer access token');
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Empty Bearer access token');
    }

    const claims = await verifyAccessToken(env, token);
    const tenantHeader = request.headers['x-tenant-org-id'];
    const tenantOrgId =
      typeof tenantHeader === 'string' && tenantHeader.length > 0 ? tenantHeader : null;

    const ctx = await loadUserAuthContext(db, claims.sub, tenantOrgId);
    if (!ctx) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Account is disabled or unavailable');
    }
    request.auth = ctx;
  };
}

/**
 * Enforces cross-tenant anti-enumeration: returns `404 NOT_FOUND` (not 403)
 * whenever an authenticated non-platform-admin user accesses a different organisation.
 */
export function assertOrgAccess(auth: AuthContext, organisationId: string): MembershipSummary[] {
  if (auth.isPlatformAdmin) {
    return auth.memberships;
  }
  const matching = auth.memberships.filter((m) => m.organisationId === organisationId);
  if (matching.length === 0) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Resource not found');
  }
  return matching;
}

/**
 * Enforces role and optional branch/organisation scope for the current authenticated request.
 */
export function requireRole(
  allowedRoles: readonly Role[],
  options?: { organisationIdParam?: string; branchIdParam?: string },
) {
  const allowedSet = new Set<Role>(allowedRoles);
  return async function checkRole(request: FastifyRequest): Promise<void> {
    const auth = request.auth;
    if (!auth) {
      throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Authentication required');
    }

    if (auth.isPlatformAdmin) {
      return;
    }

    const params = request.params as Record<string, string | undefined>;
    const targetOrgId = options?.organisationIdParam
      ? params[options.organisationIdParam]
      : auth.activeTenantOrgId;

    if (!targetOrgId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Resource not found');
    }

    const orgMemberships = assertOrgAccess(auth, targetOrgId);
    const targetBranchId = options?.branchIdParam ? params[options.branchIdParam] : undefined;

    const matchingRole = orgMemberships.some((m) => {
      if (!allowedSet.has(m.role)) return false;
      if (targetBranchId && m.branchId !== null && m.branchId !== targetBranchId) return false;
      return true;
    });

    if (!matchingRole) {
      throw new AppError(403, ERROR_CODES.ROLE_REQUIRED, 'Insufficient role for requested action', {
        requiredRoles: allowedRoles,
      });
    }
  };
}

export function requirePlatformAdmin(request: FastifyRequest): void {
  const auth = request.auth;
  if (!auth) {
    throw new AppError(401, ERROR_CODES.UNAUTHENTICATED, 'Authentication required');
  }
  if (!auth.isPlatformAdmin) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Platform administrator privileges required');
  }
}
