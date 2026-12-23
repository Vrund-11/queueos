import {
  ERROR_CODES,
  type ErrorCode,
  type Role,
  type TransitionValidationResult,
  type ActorRole,
} from '@queueos/contracts';
import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import { assertOrgAccess, createAuthenticatePreHandler, type AuthContext } from '../plugins/auth.js';
import type { AppEnv } from '@queueos/config';
import type { Database } from '../db/client.js';

const ROLE_PRIORITY: Record<Role, number> = {
  customer: 1,
  service_agent: 2,
  receptionist: 3,
  branch_manager: 4,
  org_admin: 5,
};

/**
 * Resolves the highest-privilege role an authenticated user holds for `(organisationId, branchId)`.
 * Enforces 404 anti-enumeration for cross-org access.
 */
export function resolveActorRoleForScope(
  auth: AuthContext,
  organisationId: string,
  branchId: string | null,
  allowedRoles?: readonly Role[],
): Role {
  if (auth.isPlatformAdmin) {
    return 'org_admin';
  }

  const orgMemberships = assertOrgAccess(auth, organisationId);
  const scoped = orgMemberships.filter(
    (m) => m.branchId === null || (branchId !== null && m.branchId === branchId),
  );

  if (scoped.length === 0) {
    throw new AppError(403, ERROR_CODES.ROLE_REQUIRED, 'Insufficient branch scope for requested action');
  }

  const candidateList = allowedRoles
    ? scoped.filter((m) => allowedRoles.includes(m.role))
    : scoped;

  if (candidateList.length === 0) {
    throw new AppError(403, ERROR_CODES.ROLE_REQUIRED, 'Insufficient role for requested action', {
      requiredRoles: allowedRoles ?? [],
    });
  }

  candidateList.sort((a, b) => ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role]);
  return candidateList[0]!.role;
}

/**
 * Resolves optional Bearer auth on endpoints that permit public or authenticated callers.
 */
export async function resolveOptionalAuth(
  request: FastifyRequest,
  env: AppEnv,
  db: Database,
): Promise<AuthContext | null> {
  const authHeader = request.headers.authorization;
  if (!authHeader) {
    return null;
  }
  const authenticate = createAuthenticatePreHandler(env, db);
  await authenticate(request);
  return request.auth ?? null;
}

const FORBIDDEN_CODES = new Set<ErrorCode>([
  ERROR_CODES.FORBIDDEN,
  ERROR_CODES.ROLE_REQUIRED,
  ERROR_CODES.PUBLIC_WALK_IN_DISABLED,
]);

/**
 * Throws an AppError with the canonical HTTP status if a state machine validation fails.
 */
export function assertTransitionOk(
  result: TransitionValidationResult,
): asserts result is { ok: true } {
  if (result.ok) {
    return;
  }
  const statusCode = FORBIDDEN_CODES.has(result.code) ? 403 : 409;
  throw new AppError(statusCode, result.code, result.message, result.details);
}

/**
 * Returns `actorRole` for state machine calls from an optional AuthContext.
 */
export function getActorRoleOrPublic(
  auth: AuthContext | null,
  organisationId: string,
  branchId: string | null,
): ActorRole {
  if (!auth) {
    return 'public';
  }
  return resolveActorRoleForScope(auth, organisationId, branchId);
}

/**
 * Decodes an opaque base64url cursor `{ v, ... }` or throws `400 INVALID_CURSOR`.
 */
export function decodeCursor<T extends Record<string, unknown>>(cursor: string): T {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid cursor object');
    }
    return parsed as T;
  } catch {
    throw new AppError(400, ERROR_CODES.INVALID_CURSOR, 'Malformed pagination cursor');
  }
}

export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

/**
 * Resolves the active tenant organisation ID from the authenticated context.
 * Platform admins must pass `X-Tenant-Org-Id` when invoking tenant-scoped endpoints.
 */
export function requireActiveTenantOrgId(auth: AuthContext): string {
  if (auth.activeTenantOrgId) {
    return auth.activeTenantOrgId;
  }
  if (auth.isPlatformAdmin) {
    throw new AppError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'X-Tenant-Org-Id header is required for platform admin tenant operations',
    );
  }
  throw new AppError(404, ERROR_CODES.NOT_FOUND, 'No active organisation membership found');
}
