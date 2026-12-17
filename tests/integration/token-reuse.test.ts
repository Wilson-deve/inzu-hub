import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { users } from '../../src/db/schema/identity.js';
import { AuthService } from '../../src/modules/identity/services/auth.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('Refresh Token Rotation & Reuse Detection (tests/integration/token-reuse.test.ts)', () => {
  const authService = new AuthService();
  const suffix = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];

  afterAll(async () => {
    for (const id of createdUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('rotates refresh tokens and revokes the entire token family when an old token is replayed', async () => {
    const session1 = await authService.register({
      email: `reuse-${suffix}@inzuhub.rw`,
      password: 'Kigali#Rotation2026!',
      fullName: 'Rotation Tester',
    });
    createdUserIds.push(session1.user.id);

    const token1 = session1.refreshToken;

    // Rotate T1 -> T2
    const session2 = await authService.refresh(token1);
    const token2 = session2.refreshToken;
    expect(token2).not.toBe(token1);

    // Rotate T2 -> T3
    const session3 = await authService.refresh(token2);
    const token3 = session3.refreshToken;
    expect(token3).not.toBe(token2);

    // Attacker replays stolen T1 -> must throw TOKEN_REUSED and revoke the entire family (including T3)
    await expect(authService.refresh(token1)).rejects.toMatchObject({
      code: ERROR_CODES.TOKEN_REUSED,
      httpStatus: 401,
    });

    // Legitimate user presenting T3 afterwards must now be rejected because the family was revoked
    await expect(authService.refresh(token3)).rejects.toMatchObject({
      code: ERROR_CODES.TOKEN_REUSED,
      httpStatus: 401,
    });
  });

  it('revokes the session family on logout', async () => {
    const session = await authService.register({
      email: `logout-${suffix}@inzuhub.rw`,
      password: 'Kigali#Logout2026!',
      fullName: 'Logout Tester',
    });
    createdUserIds.push(session.user.id);

    await authService.logout(session.refreshToken);

    await expect(authService.refresh(session.refreshToken)).rejects.toMatchObject({
      code: ERROR_CODES.TOKEN_REUSED,
      httpStatus: 401,
    });
  });
});
