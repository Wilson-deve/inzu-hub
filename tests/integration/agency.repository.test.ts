import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { AgencyRepository } from '../../src/modules/agencies/repositories/agency.repository.js';

describe('AgencyRepository (integration)', () => {
  const repo = new AgencyRepository();
  const suffix = randomUUID().slice(0, 8);
  let userId = '';
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    const [user] = await db
      .insert(users)
      .values({
        email: `agency-repo-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Agency Repo Tester',
      })
      .returning();
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;
  });

  afterAll(async () => {
    for (const id of createdTenantIds) {
      await db.delete(tenants).where(eq(tenants.id, id));
    }
    if (userId) {
      await db.delete(users).where(eq(users.id, userId));
    }
  });

  it('inserts, finds by id, updates, and sets verifiedAt on a tenant', async () => {
    const created = await db.transaction(async (tx) => {
      const tenant = await repo.insert(
        {
          type: 'agency',
          name: `Kigali Estates ${suffix}`,
          slug: `kigali-estates-${suffix}`,
          defaultDepositRwf: 10_000,
        },
        tx,
      );

      await repo.insertMember(
        {
          tenantId: tenant.id,
          userId,
          role: 'admin',
          status: 'active',
        },
        tx,
      );

      return tenant;
    });

    createdTenantIds.push(created.id);
    expect(created.verifiedAt).toBeNull();

    const found = await repo.findById(created.id);
    expect(found?.slug).toBe(`kigali-estates-${suffix}`);

    const updated = await repo.update(created.id, {
      phone: '+250788999000',
      defaultDepositRwf: 15_000,
    });
    expect(updated?.phone).toBe('+250788999000');
    expect(updated?.defaultDepositRwf).toBe(15_000);

    const verifiedDate = new Date('2026-12-16T12:00:00.000Z');
    const verified = await repo.setVerified(created.id, verifiedDate);
    expect(verified?.verifiedAt?.toISOString()).toBe(verifiedDate.toISOString());
  });
});
