import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { AgencyService } from '../../src/modules/agencies/services/agency.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('AgencyService (integration)', () => {
  const service = new AgencyService();
  const suffix = randomUUID().slice(0, 8);
  let user1Id = '';
  let user2Id = '';
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    const inserted = await db
      .insert(users)
      .values([
        {
          email: `agency-svc-1-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Creator One',
        },
        {
          email: `agency-svc-2-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Creator Two',
        },
      ])
      .returning({ id: users.id });

    const [u1, u2] = inserted;
    if (!u1 || !u2) throw new Error('Failed to seed test users');
    user1Id = u1.id;
    user2Id = u2.id;
  });

  afterAll(async () => {
    for (const id of createdTenantIds) {
      await db.delete(tenants).where(eq(tenants.id, id));
    }
    if (user1Id) await db.delete(users).where(eq(users.id, user1Id));
    if (user2Id) await db.delete(users).where(eq(users.id, user2Id));
  });

  it('creates workspace + admin membership in one transaction, handles slug collisions, and blocks duplicate active workspace', async () => {
    const workspaceName = `Rubavu Lakeview Realty ${suffix}`;

    const first = await service.create(user1Id, {
      type: 'agency',
      name: workspaceName,
      defaultDepositRwf: 10_000,
    });
    createdTenantIds.push(first.id);

    expect(first.slug).toBe(`rubavu-lakeview-realty-${suffix}`);

    // Verify creator got active admin membership in PostgreSQL
    const [membership] = await db
      .select()
      .from(tenantMembers)
      .where(eq(tenantMembers.userId, user1Id));
    expect(membership?.tenantId).toBe(first.id);
    expect(membership?.role).toBe('admin');
    expect(membership?.status).toBe('active');

    // Second user creating workspace with identical name gets '-2' slug
    const second = await service.create(user2Id, {
      type: 'agency',
      name: workspaceName,
    });
    createdTenantIds.push(second.id);
    expect(second.slug).toBe(`rubavu-lakeview-realty-${suffix}-2`);

    // User 1 attempting to create a second active workspace fails with ALREADY_IN_WORKSPACE
    await expect(
      service.create(user1Id, { type: 'individual', name: `Solo Landlord ${suffix}` }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.ALREADY_IN_WORKSPACE,
      httpStatus: 409,
    });

    // Admin updates deposit default and platform admin verifies workspace
    const updated = await service.update(first.id, user1Id, { defaultDepositRwf: 15_000 });
    expect(updated.defaultDepositRwf).toBe(15_000);

    const verified = await service.verify(first.id, true);
    expect(verified.verifiedAt).not.toBeNull();
  });
});
