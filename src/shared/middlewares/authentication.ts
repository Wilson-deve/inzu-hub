import type { Request } from 'express';
import { env } from '../../config/env.js';
import { ERROR_CODES, UnauthorizedError } from '../errors/index.js';
import type { AuthenticatedRequest } from './tenantScope.js';

export async function expressAuthentication(
  request: Request,
  securityName: string,
  _scopes?: string[],
): Promise<unknown> {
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

  // Temporary test-mode user resolution until Week 4 JWT TokenService is implemented
  if (env.NODE_ENV === 'test') {
    const testUserId = request.headers['x-test-user-id'];
    const token = authHeader.slice('Bearer '.length).trim();
    const userId =
      typeof testUserId === 'string' && testUserId.length > 0
        ? testUserId
        : token.startsWith('test-token-')
          ? token.slice('test-token-'.length)
          : undefined;

    if (userId) {
      const systemRoleHeader = request.headers['x-test-system-role'];
      const user = {
        userId,
        systemRole:
          systemRoleHeader === 'platform_admin' ? ('platform_admin' as const) : ('user' as const),
      };
      (request as AuthenticatedRequest).user = user;
      return user;
    }
  }

  throw new UnauthorizedError('Invalid or expired token', ERROR_CODES.INVALID_TOKEN);
}
