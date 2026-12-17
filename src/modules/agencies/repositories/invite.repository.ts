import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import {
  tenantInvites,
  type NewTenantInvite,
  type TenantInvite,
} from '../../../db/schema/agencies.js';

export type CreateTenantInviteInput = Omit<NewTenantInvite, 'tokenHash'> & {
  rawToken: string;
};

/**
 * Computes the deterministic SHA-256 hex digest of a raw invitation token.
 * Only this hash is ever persisted in PostgreSQL; the raw token exists solely in the email link.
 */
export function hashInviteToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export class InviteRepository {
  /**
   * Hashes `rawToken` with SHA-256 and inserts the invitation row.
   */
  public async insert(
    input: CreateTenantInviteInput,
    executor: DbOrTx = db,
  ): Promise<TenantInvite> {
    const { rawToken, ...rest } = input;
    const tokenHash = hashInviteToken(rawToken);

    const [created] = await executor
      .insert(tenantInvites)
      .values({
        ...rest,
        tokenHash,
      })
      .returning();

    if (!created) {
      throw new Error('Failed to insert tenant invite record');
    }

    return { ...created };
  }

  /**
   * Looks up an invitation by its SHA-256 token hash, returning a plain object or null.
   */
  public async findByHash(tokenHash: string, executor: DbOrTx = db): Promise<TenantInvite | null> {
    const [found] = await executor
      .select()
      .from(tenantInvites)
      .where(eq(tenantInvites.tokenHash, tokenHash))
      .limit(1);

    return found ? { ...found } : null;
  }

  /**
   * Atomically marks an unaccepted invitation as accepted (`accepted_at = now()`).
   * Returns `null` if the invite does not exist or was already accepted, preventing double-accept races.
   */
  public async markAccepted(
    id: string,
    acceptedAt: Date = new Date(),
    executor: DbOrTx = db,
  ): Promise<TenantInvite | null> {
    const [updated] = await executor
      .update(tenantInvites)
      .set({ acceptedAt })
      .where(and(eq(tenantInvites.id, id), isNull(tenantInvites.acceptedAt)))
      .returning();

    return updated ? { ...updated } : null;
  }

  public async findPendingByTenantAndEmail(
    tenantId: string,
    email: string,
    now: Date = new Date(),
    executor: DbOrTx = db,
  ): Promise<TenantInvite | null> {
    const [found] = await executor
      .select()
      .from(tenantInvites)
      .where(
        and(
          eq(tenantInvites.tenantId, tenantId),
          eq(tenantInvites.email, email.trim().toLowerCase()),
          isNull(tenantInvites.acceptedAt),
        ),
      )
      .limit(1);

    if (!found || found.expiresAt <= now) {
      return null;
    }
    return { ...found };
  }
}

export const inviteRepository = new InviteRepository();
