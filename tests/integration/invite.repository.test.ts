import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import {
  hashInviteToken,
  InviteRepository,
} from '../../src/modules/agencies/repositories/invite.repository.js';

describe('InviteRepository (integration)', () => {
  const repo = new InviteRepository();
  const suffix = randomUUID().slice(0, 8);
  let tenantId = '';
  let inviterId = '';

  beforeAll(async () => {
    const [user] = await db
      .insert(users)
      .values({
        email: `invite-admin-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Invite Admin',
      })
      .returning();
    if (!user) throw new Error('Failed to seed inviter user');
    inviterId = user.id;

    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Invite Agency ${suffix}`,
        slug: `invite-agency-${suffix}`,
        defaultDepositRwf: 5_000,
      })
      .returning();
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;
  });

  afterAll(async () => {
    if (tenantId) {
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
    if (inviterId) {
      await db.delete(users).where(eq(users.id, inviterId));
    }
  });

  it('stores only the SHA-256 hash of rawToken, finds by hash, and prevents accepting twice', async () => {
    const rawToken = randomBytes(32).toString('hex');
    const expectedHash = hashInviteToken(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const created = await repo.insert({
      tenantId,
      email: `new-agent-${suffix}@inzuhub.rw`,
      role: 'agent',
      rawToken,
      invitedBy: inviterId,
      expiresAt,
    });

    // Raw token must never be stored in tokenHash
    expect(created.tokenHash).toBe(expectedHash);
    expect(created.tokenHash).not.toBe(rawToken);
    expect(created.acceptedAt).toBeNull();

    // Lookup by raw token fails; lookup by SHA-256 hash succeeds
    expect(await repo.findByHash(rawToken)).toBeNull();
    const found = await repo.findByHash(expectedHash);
    expect(found?.id).toBe(created.id);

    // First acceptance succeeds
    const accepted = await repo.markAccepted(created.id);
    expect(accepted?.acceptedAt).toBeInstanceOf(Date);

    // Second acceptance on the same invite returns null
    const secondAttempt = await repo.markAccepted(created.id);
    expect(secondAttempt).toBeNull();
  });
});
