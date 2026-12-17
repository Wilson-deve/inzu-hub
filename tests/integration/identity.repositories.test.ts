import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { refreshTokens, users } from '../../src/db/schema/identity.js';
import { RefreshTokenRepository } from '../../src/modules/identity/repositories/refresh-token.repository.js';
import { UserRepository } from '../../src/modules/identity/repositories/user.repository.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('UserRepository & RefreshTokenRepository (integration)', () => {
  const userRepo = new UserRepository();
  const tokenRepo = new RefreshTokenRepository();
  const suffix = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];

  afterAll(async () => {
    for (const id of createdUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('normalizes email to lowercase and maps duplicate email/phone to EMAIL_TAKEN and PHONE_TAKEN', async () => {
    const user1 = await userRepo.create({
      email: `UPPER-${suffix}@InzuHub.RW`,
      phone: `+250788${suffix
        .replace(/[^0-9]/g, '1')
        .slice(0, 6)
        .padEnd(6, '2')}`,
      passwordHash: 'argon2id_hash_placeholder',
      fullName: 'Alice Mutoni',
    });
    createdUserIds.push(user1.id);

    expect(user1.email).toBe(`upper-${suffix}@inzuhub.rw`);

    // Case-insensitive duplicate email -> EMAIL_TAKEN
    await expect(
      userRepo.create({
        email: `upper-${suffix}@inzuhub.rw`,
        passwordHash: 'argon2id_hash_placeholder',
        fullName: 'Duplicate Email User',
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.EMAIL_TAKEN,
      httpStatus: 409,
    });

    // Duplicate phone -> PHONE_TAKEN
    await expect(
      userRepo.create({
        email: `other-${suffix}@inzuhub.rw`,
        phone: user1.phone,
        passwordHash: 'argon2id_hash_placeholder',
        fullName: 'Duplicate Phone User',
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.PHONE_TAKEN,
      httpStatus: 409,
    });
  });

  it('rotates refresh tokens in the same family and revokes the whole family on reuse', async () => {
    const user = await userRepo.create({
      email: `tokens-${suffix}@inzuhub.rw`,
      passwordHash: 'argon2id_hash_placeholder',
      fullName: 'Token Rotation User',
    });
    createdUserIds.push(user.id);

    const familyId = randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const t1 = await tokenRepo.create({
      userId: user.id,
      tokenHash: `hash-t1-${suffix}`,
      familyId,
      expiresAt,
    });

    const t2 = await tokenRepo.rotate(t1.id, {
      userId: user.id,
      tokenHash: `hash-t2-${suffix}`,
      familyId,
      expiresAt,
    });

    expect(t2).not.toBeNull();
    const oldT1 = await tokenRepo.findByHash(t1.tokenHash);
    expect(oldT1?.replacedBy).toBe(t2?.id);
    expect(oldT1?.revokedAt).toBeInstanceOf(Date);

    // Attempting to rotate t1 again returns null (already replaced)
    const replayAttempt = await tokenRepo.rotate(t1.id, {
      userId: user.id,
      tokenHash: `hash-t3-${suffix}`,
      familyId,
      expiresAt,
    });
    expect(replayAttempt).toBeNull();

    // Revoking the family revokes t2 as well
    await tokenRepo.revokeFamily(familyId);
    const afterFamilyRevoke = await tokenRepo.findByHash(`hash-t2-${suffix}`);
    expect(afterFamilyRevoke?.revokedAt).toBeInstanceOf(Date);

    const allRows = await db.select().from(refreshTokens).where(eq(refreshTokens.userId, user.id));
    expect(allRows).toHaveLength(2);
  });
});
