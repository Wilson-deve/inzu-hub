import { createHash, randomBytes } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { env } from '../../../config/env.js';
import { ERROR_CODES, UnauthorizedError } from '../../../shared/errors/index.js';

export type SystemRole = 'user' | 'platform_admin';

export interface AccessTokenUser {
  id: string;
  systemRole: SystemRole;
}

export interface VerifiedAccessToken {
  sub: string;
  sys: SystemRole;
  iat: number;
  exp: number;
}

export interface GeneratedRefreshToken {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

const textEncoder = new TextEncoder();

export class TokenService {
  private readonly secretKey: Uint8Array;
  private readonly accessTtlSeconds: number;
  private readonly refreshTtlDays: number;

  constructor(
    secret: string = env.JWT_ACCESS_SECRET,
    accessTtlSeconds: number = env.ACCESS_TOKEN_TTL_SECONDS,
    refreshTtlDays: number = env.REFRESH_TOKEN_TTL_DAYS,
  ) {
    this.secretKey = textEncoder.encode(secret);
    this.accessTtlSeconds = accessTtlSeconds;
    this.refreshTtlDays = refreshTtlDays;
  }

  /**
   * Signs an HS256 JWT access token with claims: `sub`, `sys`, `iat`, `exp = now + 900s`.
   */
  public async signAccessToken(user: AccessTokenUser): Promise<string> {
    const nowSeconds = Math.floor(Date.now() / 1000);

    return new SignJWT({ sys: user.systemRole })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(user.id)
      .setIssuedAt(nowSeconds)
      .setExpirationTime(nowSeconds + this.accessTtlSeconds)
      .sign(this.secretKey);
  }

  /**
   * Generates a 32-byte cryptographically random base64url refresh token and its SHA-256 hash.
   */
  public generateRefreshToken(): GeneratedRefreshToken {
    const rawToken = randomBytes(32).toString('base64url').replace(/=+$/, '');
    const tokenHash = this.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + this.refreshTtlDays * 24 * 60 * 60 * 1000);

    return {
      rawToken,
      tokenHash,
      expiresAt,
    };
  }

  /**
   * Computes a deterministic SHA-256 hex digest of a raw refresh token.
   */
  public hashToken(token: string): string {
    return createHash('sha256').update(token, 'utf8').digest('hex');
  }

  /**
   * Verifies an HS256 access token and returns its typed claims (`sub`, `sys`, `iat`, `exp`).
   * Throws UnauthorizedError (INVALID_TOKEN) if expired, malformed, or signed with a wrong secret.
   */
  public async verifyAccessToken(token: string): Promise<VerifiedAccessToken> {
    try {
      const { payload } = await jwtVerify(token, this.secretKey, {
        algorithms: ['HS256'],
      });

      const sub = payload.sub;
      const sys = payload.sys;
      const iat = payload.iat;
      const exp = payload.exp;

      if (
        typeof sub !== 'string' ||
        sub.length === 0 ||
        (sys !== 'user' && sys !== 'platform_admin') ||
        typeof iat !== 'number' ||
        typeof exp !== 'number'
      ) {
        throw new UnauthorizedError('Invalid access token claims', ERROR_CODES.INVALID_TOKEN);
      }

      return { sub, sys, iat, exp };
    } catch (err: unknown) {
      if (err instanceof UnauthorizedError) {
        throw err;
      }
      throw new UnauthorizedError('Access token is invalid or expired', ERROR_CODES.INVALID_TOKEN);
    }
  }
}

export const tokenService = new TokenService();
