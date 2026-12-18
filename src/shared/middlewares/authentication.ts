import type { Request } from 'express';
import { userRepository } from '../../modules/identity/repositories/user.repository.js';
import { tokenService } from '../../modules/identity/services/token.service.js';
import { setContextUser } from '../context/request-context.js';
import { ERROR_CODES, ForbiddenError, UnauthorizedError } from '../errors/index.js';
import type { AuthenticatedRequest, AuthenticatedUser } from './tenantScope.js';

export async function expressAuthentication(
  request: Request,
  securityName: string,
  scopes?: string[],
): Promise<AuthenticatedUser> {
  if (securityName !== 'jwt') {
    throw new UnauthorizedError(`Unsupported security scheme: ${securityName}`);
  }

  const authHeader = request.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    throw new UnauthorizedError(
      'Missing or invalid Authorization header',
      ERROR_CODES.UNAUTHENTICATED,
    );
  }

  const rawToken = authHeader.slice('Bearer '.length).trim();
  if (rawToken.length === 0) {
    throw new UnauthorizedError('Missing access token', ERROR_CODES.UNAUTHENTICATED);
  }

  // 1. Verify JWT signature, algorithm (HS256), and expiration
  const claims = await tokenService.verifyAccessToken(rawToken);

  // 2. Load user from DB to verify account still exists and is not suspended
  const user = await userRepository.findById(claims.sub);
  if (!user) {
    throw new UnauthorizedError('User account not found', ERROR_CODES.INVALID_TOKEN);
  }

  if (user.status !== 'active') {
    throw new ForbiddenError('Account has been suspended', ERROR_CODES.ACCOUNT_SUSPENDED);
  }

  // 3. Enforce TSOA @Security("jwt", ["platform_admin"]) scope if requested
  if (scopes && scopes.includes('platform_admin') && user.systemRole !== 'platform_admin') {
    throw new ForbiddenError('Platform administrator privileges required', ERROR_CODES.FORBIDDEN);
  }

  const authenticatedUser: AuthenticatedUser = {
    userId: user.id,
    systemRole: user.systemRole,
  };

  (request as AuthenticatedRequest).user = authenticatedUser;
  setContextUser({ userId: user.id, systemRole: user.systemRole });

  return authenticatedUser;
}
