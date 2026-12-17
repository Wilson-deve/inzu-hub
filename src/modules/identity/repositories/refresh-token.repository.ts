import { and, eq, isNull } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import {
  refreshTokens,
  type NewRefreshToken,
  type RefreshToken,
} from '../../../db/schema/identity.js';

export class RefreshTokenRepository {
  /**
   * Inserts a hashed refresh token row.
   */
  public async create(data: NewRefreshToken, executor: DbOrTx = db): Promise<RefreshToken> {
    const [created] = await executor.insert(refreshTokens).values(data).returning();
    if (!created) {
      throw new Error('Failed to insert refresh token record');
    }
    return { ...created };
  }

  /**
   * Finds a refresh token record by its SHA-256 hash.
   */
  public async findByHash(tokenHash: string, executor: DbOrTx = db): Promise<RefreshToken | null> {
    const [found] = await executor
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);

    return found ? { ...found } : null;
  }

  /**
   * Atomically inserts the replacement token in the same family and marks the old token
   * as revoked + replaced_by = newToken.id (only if not already revoked/replaced).
   * Returns `null` if the old token was already used/revoked (concurrent reuse race).
   */
  public async rotate(
    oldTokenId: string,
    nextToken: NewRefreshToken,
    executor: DbOrTx = db,
  ): Promise<RefreshToken | null> {
    const now = new Date();

    // 1. Insert the new token in the same family
    const [inserted] = await executor.insert(refreshTokens).values(nextToken).returning();
    if (!inserted) {
      throw new Error('Failed to insert rotated refresh token');
    }

    // 2. Atomically mark the old token replaced & revoked only if it hasn't been touched yet
    const [markedOld] = await executor
      .update(refreshTokens)
      .set({
        revokedAt: now,
        replacedBy: inserted.id,
      })
      .where(
        and(
          eq(refreshTokens.id, oldTokenId),
          isNull(refreshTokens.revokedAt),
          isNull(refreshTokens.replacedBy),
        ),
      )
      .returning({ id: refreshTokens.id });

    if (!markedOld) {
      // Another concurrent request already rotated or revoked `oldTokenId`
      await executor.delete(refreshTokens).where(eq(refreshTokens.id, inserted.id));
      return null;
    }

    return { ...inserted };
  }

  /**
   * Revokes every active token in a rotation family when token reuse is detected (TOKEN_REUSED).
   */
  public async revokeFamily(familyId: string, executor: DbOrTx = db): Promise<void> {
    await executor
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
  }

  /**
   * Revokes all active refresh tokens belonging to a user (e.g. account suspension or global logout).
   */
  public async revokeAllForUser(userId: string, executor: DbOrTx = db): Promise<void> {
    await executor
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
  }
}

export const refreshTokenRepository = new RefreshTokenRepository();
