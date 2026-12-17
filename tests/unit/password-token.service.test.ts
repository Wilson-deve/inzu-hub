import { describe, expect, it, vi } from 'vitest';
import { PasswordService } from '../../src/modules/identity/services/password.service.js';
import { TokenService } from '../../src/modules/identity/services/token.service.js';
import { UnauthorizedError, ValidationError } from '../../src/shared/errors/index.js';

describe('PasswordService (IDN-01)', () => {
  const passwordService = new PasswordService();

  it('hashes and verifies strong passwords with Argon2id (m=19456, t=2, p=1)', async () => {
    const hash = await passwordService.hash('Kigali#Sunrise2026!');

    expect(hash).toContain('$argon2id$');
    expect(hash).toContain('m=19456,t=2,p=1');
    expect(await passwordService.verify(hash, 'Kigali#Sunrise2026!')).toBe(true);
    expect(await passwordService.verify(hash, 'WrongPassword#2026!')).toBe(false);
  });

  it('rejects passwords shorter than 10 characters or in the common-password blocklist', async () => {
    await expect(passwordService.hash('Short#123')).rejects.toThrow(ValidationError);
    await expect(passwordService.hash('Password123')).rejects.toThrow(ValidationError);
    await expect(passwordService.hash('1234567890')).rejects.toThrow(ValidationError);
  });
});

describe('TokenService (IDN-02)', () => {
  const secret = 'test_jwt_access_secret_at_least_32_chars_long';
  const tokenService = new TokenService(secret, 900, 30);

  it('signs and verifies HS256 access tokens with sub, sys, iat, and exp = now + 900s', async () => {
    const token = await tokenService.signAccessToken({
      id: '550e8400-e29b-41d4-a716-446655440000',
      systemRole: 'platform_admin',
    });

    const claims = await tokenService.verifyAccessToken(token);
    expect(claims.sub).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(claims.sys).toBe('platform_admin');
    expect(claims.exp - claims.iat).toBe(900);
  });

  it('rejects tampered or expired access tokens with UnauthorizedError', async () => {
    const wrongSecretService = new TokenService('another_secret_that_is_also_32_chars_long');
    const token = await wrongSecretService.signAccessToken({
      id: 'user-123',
      systemRole: 'user',
    });

    await expect(tokenService.verifyAccessToken(token)).rejects.toThrow(UnauthorizedError);

    // Expired token check
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
      const expiringToken = await tokenService.signAccessToken({
        id: 'user-123',
        systemRole: 'user',
      });

      vi.setSystemTime(new Date('2026-12-17T10:15:05.000Z')); // +905 seconds
      await expect(tokenService.verifyAccessToken(expiringToken)).rejects.toThrow(
        UnauthorizedError,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('generates 32-byte base64url refresh tokens and deterministic SHA-256 hashes', () => {
    const generated = tokenService.generateRefreshToken();

    // 32 random bytes in unpadded base64url is always 43 characters
    expect(generated.rawToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generated.tokenHash).toHaveLength(64);
    expect(generated.tokenHash).toBe(tokenService.hashToken(generated.rawToken));
    expect(generated.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});
