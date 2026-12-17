import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { users } from '../../src/db/schema/identity.js';
import { UserRepository } from '../../src/modules/identity/repositories/user.repository.js';
import { AuthService } from '../../src/modules/identity/services/auth.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('AuthService (tests/integration/auth.test.ts)', () => {
  const authService = new AuthService();
  const userRepo = new UserRepository();
  const suffix = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];

  afterAll(async () => {
    for (const id of createdUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('registers a user with Argon2id hash, issues tokens, and enforces identical login error messages', async () => {
    const email = `renter-${suffix}@inzuhub.rw`;
    const password = 'Kigali#SecurePassword2026';

    const registered = await authService.register({
      email,
      password,
      fullName: 'Jean Bosco',
      phone: `+250788${suffix
        .replace(/[^0-9]/g, '3')
        .slice(0, 6)
        .padEnd(6, '4')}`,
    });
    createdUserIds.push(registered.user.id);

    expect(registered.accessToken).toBeTruthy();
    expect(registered.refreshToken).toBeTruthy();

    const dbUser = await userRepo.findById(registered.user.id);
    expect(dbUser?.passwordHash).toContain('$argon2id$');

    // Unknown email vs wrong password must return the exact same code, status, and message
    let unknownEmailErr: unknown;
    try {
      await authService.login({ email: `unknown-${suffix}@inzuhub.rw`, password });
    } catch (err) {
      unknownEmailErr = err;
    }

    let wrongPasswordErr: unknown;
    try {
      await authService.login({ email, password: 'WrongPassword#2026' });
    } catch (err) {
      wrongPasswordErr = err;
    }

    expect(unknownEmailErr).toMatchObject({
      code: ERROR_CODES.INVALID_CREDENTIALS,
      httpStatus: 401,
      message: 'Invalid email or password',
    });
    expect(wrongPasswordErr).toMatchObject({
      code: ERROR_CODES.INVALID_CREDENTIALS,
      httpStatus: 401,
      message: 'Invalid email or password',
    });
  });

  it('rejects suspended users on login and refresh with ACCOUNT_SUSPENDED', async () => {
    const email = `suspended-${suffix}@inzuhub.rw`;
    const password = 'Kigali#Suspended2026';

    const session = await authService.register({
      email,
      password,
      fullName: 'Suspended User',
    });
    createdUserIds.push(session.user.id);

    await userRepo.setStatus(session.user.id, 'suspended');

    await expect(authService.login({ email, password })).rejects.toMatchObject({
      code: ERROR_CODES.ACCOUNT_SUSPENDED,
      httpStatus: 403,
    });

    await expect(authService.refresh(session.refreshToken)).rejects.toMatchObject({
      code: ERROR_CODES.ACCOUNT_SUSPENDED,
      httpStatus: 403,
    });
  });

  it('clears phoneVerifiedAt when phone is updated', async () => {
    const email = `verify-${suffix}@inzuhub.rw`;
    const phone = `+250789${suffix
      .replace(/[^0-9]/g, '5')
      .slice(0, 6)
      .padEnd(6, '6')}`;

    const session = await authService.register({
      email,
      password: 'Kigali#Verify2026',
      fullName: 'Verified Renter',
      phone,
    });
    createdUserIds.push(session.user.id);

    const now = new Date();
    await userRepo.update(session.user.id, {
      emailVerifiedAt: now,
      phoneVerifiedAt: now,
    });

    // Email updates are not supported via updateProfile (email is immutable after registration)
    // Only phone can be updated

    const updatedPhoneProfile = await authService.updateProfile(session.user.id, {
      phone: `+250782${suffix
        .replace(/[^0-9]/g, '7')
        .slice(0, 6)
        .padEnd(6, '8')}`,
    });
    expect(updatedPhoneProfile.phoneVerifiedAt).toBeNull();
    expect(updatedPhoneProfile.emailVerifiedAt).not.toBeNull(); // Email verification unchanged
  });
});
