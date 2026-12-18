import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingSlots } from '../../src/db/schema/viewings.js';
import { SlotService } from '../../src/modules/viewings/services/slot.service.js';
import { runWithContext } from '../../src/shared/context/request-context.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('SlotService (integration)', () => {
  const service = new SlotService();
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let agentId = '';
  let listingId = '';

  const createdSlotIds: string[] = [];

  beforeAll(async () => {
    // 1. Seed a tenant with defaultDepositRwf: 8_000
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Test Agency ${suffix}`,
        slug: `test-agency-${suffix}`,
        defaultDepositRwf: 8_000,
      })
      .returning({ id: tenants.id });

    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    // 2. Seed an agent (active member)
    const [user] = await db
      .insert(users)
      .values({
        email: `agent-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret',
        fullName: 'Test Agent',
      })
      .returning({ id: users.id });

    if (!user) throw new Error('Failed to seed user');
    agentId = user.id;

    await db.insert(tenantMembers).values({
      tenantId,
      userId: agentId,
      role: 'admin',
      status: 'active',
    });

    // 3. Seed a published listing
    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Test Property ${suffix}`,
        description: 'A test property for viewing slots',
        district: 'Gasabo',
        sector: 'Remera',
        addressText: 'KG 7 Ave, Remera',
        location: { lng: 30.0897, lat: -1.9546 }, // Kigali coordinates
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 100_000,
        status: 'published',
        fingerprint: `slot-test-fp-${suffix}`,
      })
      .returning({ id: listings.id });

    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;
  });

  afterAll(async () => {
    // Clean up in reverse dependency order
    for (const id of createdSlotIds) {
      await db.delete(viewingSlots).where(eq(viewingSlots.id, id));
    }
    if (listingId) await db.delete(listings).where(eq(listings.id, listingId));
    if (agentId) {
      await db.delete(tenantMembers).where(eq(tenantMembers.userId, agentId));
      await db.delete(users).where(eq(users.id, agentId));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
  });

  it('creates a slot with inherited 8,000 RWF deposit and persists to PostgreSQL', async () => {
    const now = new Date();
    const startsAt = new Date(now.getTime() + 3 * 60 * 60 * 1000); // 3 hours ahead
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000); // 1 hour duration

    const created = await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.create(listingId, {
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          // depositRwf omitted → should inherit 8,000
        });
      },
    );

    createdSlotIds.push(created.id);

    // Verify the slot inherited the tenant's default deposit
    expect(created.depositRwf).toBe(8_000);
    expect(created.listingId).toBe(listingId);
    expect(created.tenantId).toBe(tenantId);
    expect(created.agentId).toBe(agentId);
    expect(created.status).toBe('open');

    // Verify persistence in PostgreSQL
    const [persisted] = await db.select().from(viewingSlots).where(eq(viewingSlots.id, created.id));

    expect(persisted).toBeDefined();
    expect(persisted?.depositRwf).toBe(8_000);
    expect(persisted?.status).toBe('open');
  });

  it('throws SlotOverlapError when creating an overlapping slot for the same agent', async () => {
    const now = new Date();
    const startsAt = new Date(now.getTime() + 4 * 60 * 60 * 1000); // 4 hours ahead
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000); // 1 hour duration

    // Create the first slot
    const first = await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.create(listingId, {
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          depositRwf: 5_000,
        });
      },
    );

    createdSlotIds.push(first.id);

    // Try to create an overlapping slot (same agent, overlapping time)
    const overlappingStart = new Date(startsAt.getTime() + 30 * 60 * 1000); // 30 min into first slot
    const overlappingEnd = new Date(overlappingStart.getTime() + 60 * 60 * 1000);

    await expect(
      runWithContext(
        {
          requestId: randomUUID(),
          userId: agentId,
          tenantId,
          tenantRole: 'admin',
        },
        async () => {
          return service.create(listingId, {
            startsAt: overlappingStart.toISOString(),
            endsAt: overlappingEnd.toISOString(),
            depositRwf: 5_000,
          });
        },
      ),
    ).rejects.toMatchObject({
      code: ERROR_CODES.SLOT_OVERLAP,
      httpStatus: 409,
    });
  });

  it('listOpen returns only open slots within the specified date range', async () => {
    const now = new Date();

    // Create three slots:
    // 1. Open slot in range
    // 2. Open slot outside range (future)
    // 3. Cancelled slot in range (should not appear)

    const inRangeStart = new Date(now.getTime() + 10 * 60 * 60 * 1000); // 10 hours ahead
    const inRangeEnd = new Date(inRangeStart.getTime() + 60 * 60 * 1000); // 11 hours ahead

    const slot1 = await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.create(listingId, {
          startsAt: inRangeStart.toISOString(),
          endsAt: inRangeEnd.toISOString(),
        });
      },
    );
    createdSlotIds.push(slot1.id);

    // Create a slot far in the future (outside query range)
    const outOfRangeStart = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000); // 60 days ahead
    const outOfRangeEnd = new Date(outOfRangeStart.getTime() + 60 * 60 * 1000);

    const slot2 = await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.create(listingId, {
          startsAt: outOfRangeStart.toISOString(),
          endsAt: outOfRangeEnd.toISOString(),
        });
      },
    );
    createdSlotIds.push(slot2.id);

    // Create a slot in range, then cancel it
    const cancelledStart = new Date(now.getTime() + 12 * 60 * 60 * 1000); // 12 hours ahead
    const cancelledEnd = new Date(cancelledStart.getTime() + 60 * 60 * 1000); // 13 hours ahead

    const slot3 = await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.create(listingId, {
          startsAt: cancelledStart.toISOString(),
          endsAt: cancelledEnd.toISOString(),
        });
      },
    );
    createdSlotIds.push(slot3.id);

    // Cancel slot3
    await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.cancel(slot3.id);
      },
    );

    // Query for open slots from 9.5 to 14 hours ahead
    // This includes slot1 (10-11h) but excludes:
    // - slots from earlier tests (3-4h, 4-5h are before the window)
    // - slot2 (60 days ahead is after the window)
    // - slot3 (12-13h but cancelled)
    const queryFrom = new Date(now.getTime() + 9.5 * 60 * 60 * 1000);
    const queryTo = new Date(now.getTime() + 14 * 60 * 60 * 1000);

    const openSlots = await service.listOpen(listingId, {
      from: queryFrom.toISOString(),
      to: queryTo.toISOString(),
    });

    // Should only return slot1 (open and in range)
    expect(openSlots).toHaveLength(1);
    expect(openSlots[0]?.id).toBe(slot1.id);
  });

  it('cancel transitions status to "cancelled" and persists to PostgreSQL', async () => {
    const now = new Date();
    const startsAt = new Date(now.getTime() + 15 * 60 * 60 * 1000); // 15 hours ahead
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);

    const created = await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.create(listingId, {
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
        });
      },
    );
    createdSlotIds.push(created.id);

    expect(created.status).toBe('open');

    // Cancel the slot
    await runWithContext(
      {
        requestId: randomUUID(),
        userId: agentId,
        tenantId,
        tenantRole: 'admin',
      },
      async () => {
        return service.cancel(created.id);
      },
    );

    // Verify persistence in PostgreSQL
    const [persisted] = await db.select().from(viewingSlots).where(eq(viewingSlots.id, created.id));

    expect(persisted).toBeDefined();
    expect(persisted?.status).toBe('cancelled');
  });
});
