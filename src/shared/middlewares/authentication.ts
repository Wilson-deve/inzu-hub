import type { Request } from 'express';

export async function expressAuthentication(
  request: Request,
  securityName: string,
  _scopes?: string[],
): Promise<unknown> {
  if (securityName === 'jwt') {
    const authHeader = request.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      throw new Error('Missing or invalid Authorization header');
    }
    // JWT verification logic will be wired here in [W4]
    return {};
  }
  throw new Error(`Unsupported security scheme: ${securityName}`);
}
