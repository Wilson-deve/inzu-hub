import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  memberRepository,
  type TenantMemberRole,
  type UserMembershipContext,
} from '../../modules/agencies/repositories/member.repository.js';
import { setContextUser } from '../context/request-context.js';
import { ERROR_CODES, ForbiddenError, UnauthorizedError } from '../errors/index.js';

export interface AuthenticatedUser {
  userId: string;
  systemRole?: 'user' | 'platform_admin';
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
  tenantMembership?: UserMembershipContext;
}

export function getAuthenticatedUser(req: Request): AuthenticatedUser {
  const user = (req as AuthenticatedRequest).user;
  if (!user?.userId) {
    throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
  }
  return user;
}

/**
 * Loads the authenticated caller's membership exclusively from `tenant_members`
 * (never from headers, query, or body) and stores `{ tenantId, tenantRole }` in request context.
 */
export async function loadTenantMembership(req: Request): Promise<UserMembershipContext> {
  const authReq = req as AuthenticatedRequest;
  const user = getAuthenticatedUser(req);

  if (authReq.tenantMembership) {
    return authReq.tenantMembership;
  }

  const membership = await memberRepository.findByUser(user.userId);
  if (!membership || membership.status !== 'active') {
    throw new ForbiddenError('Active workspace membership required', ERROR_CODES.FORBIDDEN);
  }

  authReq.tenantMembership = membership;
  setContextUser({
    userId: user.userId,
    tenantId: membership.tenantId,
    tenantRole: membership.role,
  });

  return membership;
}

/**
 * Express middleware that resolves the caller's active tenant membership into request context.
 */
export const tenantScope: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction,
): void => {
  void loadTenantMembership(req).then(
    () => {
      next();
    },
    (err: unknown) => {
      next(err);
    },
  );
};

/**
 * Express / TSOA `@Middlewares(...)` factory that enforces workspace membership
 * and verifies the caller holds one of the allowed tenant roles (`'admin'` | `'agent'`).
 * Platform admins bypass this check.
 */
export function requireTenantRole(...allowedRoles: TenantMemberRole[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    void (async () => {
      const user = getAuthenticatedUser(req);

      // Platform admins bypass tenant role requirements
      if (user.systemRole === 'platform_admin') {
        return;
      }

      const membership = await loadTenantMembership(req);
      if (allowedRoles.length > 0 && !allowedRoles.includes(membership.role)) {
        throw new ForbiddenError(
          `Requires workspace role: ${allowedRoles.join(' or ')}`,
          ERROR_CODES.FORBIDDEN,
        );
      }
    })().then(
      () => {
        next();
      },
      (err: unknown) => {
        next(err);
      },
    );
  };
}
