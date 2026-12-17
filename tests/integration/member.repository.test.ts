import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { MemberRepository } from '../../src/modules/agencies/repositories/member.repository.js';

describe('MemberRepository (integration)', () => {
  const repo = new MemberRepository();
  const suffix = randomUUID().slice(0, 8);
  let tenantId = '';
  const userIds: string[] = [];

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Member Repo Agency ${suffix}`,
        slug: `member-repo-agency-${suffix}`,
        defaultDepositRwf: 5_000,
      })
      .returning();
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const insertedUsers = await db
      .insert(users)
      .values([
        {
          email: `member-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Admin User',
        },
        {
          email: `member-agent1-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Agent One',
        },
        {
          email: `member-agent2-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Agent Two',
        },
        {
          email: `member-outsider-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Outsider User',
        },
      ])
      .returning({ id: users.id });

    userIds.push(...insertedUsers.map((u) => u.id));
  });

  afterAll(async () => {
    if (tenantId) {
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
    for (const id of userIds) {
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('inserts members, resolves findByUser, paginates listByTenant(cursor), and updates status', async () => {
    const [adminId, agent1Id, agent2Id, outsiderId] = userIds;
    if (!adminId || !agent1Id || !agent2Id || !outsiderId) {
      throw new Error('Missing seeded user IDs');
    }

    // Outsider returns null
    expect(await repo.findByUser(outsiderId)).toBeNull();

    // Insert 3 members with distinct timestamps for deterministic keyset pagination
    const adminMember = await repo.insert({
      tenantId,
      userId: adminId,
      role: 'admin',
      status: 'active',
      createdAt: new Date('2026-12-16T08:00:00.000Z'),
    });
    const agent1Member = await repo.insert({
      tenantId,
      userId: agent1Id,
      role: 'agent',
      status: 'active',
      createdAt: new Date('2026-12-16T09:00:00.000Z'),
    });
    await repo.insert({
      tenantId,
      userId: agent2Id,
      role: 'agent',
      status: 'active',
      createdAt: new Date('2026-12-16T10:00:00.000Z'),
    });

    // findByUser returns { tenantId, role, status }
    expect(await repo.findByUser(adminId)).toEqual({
      tenantId,
      role: 'admin',
      status: 'active',
    });

    // Keyset pagination on listByTenant (limit = 2 -> 2 items + nextCursor)
    const page1 = await repo.listByTenant(tenantId, undefined, 2);
    expect(page1.items).toHaveLength(2);
    expect(page1.items[0]?.fullName).toBe('Agent Two');
    expect(page1.items[1]?.fullName).toBe('Agent One');
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await repo.listByTenant(tenantId, page1.nextCursor ?? undefined, 2);
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.id).toBe(adminMember.id);
    expect(page2.nextCursor).toBeNull();

    // Deactivate agent1 -> update returns 'deactivated' and findByUser reflects it immediately
    const deactivated = await repo.update(agent1Member.id, { status: 'deactivated' });
    expect(deactivated?.status).toBe('deactivated');
    expect(await repo.findByUser(agent1Id)).toEqual({
      tenantId,
      role: 'agent',
      status: 'deactivated',
    });
  });
});
