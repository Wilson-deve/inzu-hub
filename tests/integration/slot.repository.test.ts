import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import {
  SlotOverlapError,
  SlotRepository,
} from '../../src/modules/viewings/repositories/slot.repository.js';

describe('SlotRepository (VWG-01 integration)', () => {
  const repo = new SlotRepository();
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listing1Id = '';
  let listing2Id = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Slot Repo Agency ${suffix}`,
        slug: `slot-repo-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        {
          email: `slot-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Slot Agent',
        },
        {
          email: `slot-renter-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Slot Renter',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renter) throw new Error('Failed to seed users');
    agentId = agent.id;
    renterId = renter.id;

    const [l1, l2] = await db
      .insert(listings)
      .values([
        {
          tenantId,
          createdBy: agentId,
          title: `Slot Listing One ${suffix}`,
          description: 'Apartment in Rubavu near Lake Kivu shoreline.',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 500_000,
          district: 'Rubavu',
          sector: 'Gisenyi',
          addressText: 'Avenue de la Cooperation, Gisenyi',
          location: { lat: -1.7068, lng: 29.2562 },
          amenities: ['water', 'electricity'],
          status: 'published',
          fingerprint: `slot-fp-1-${suffix}`,
        },
        {
          tenantId,
          createdBy: agentId,
          title: `Slot Listing Two ${suffix}`,
          description: 'Villa in Kigali with garden and parking.',
          listingType: 'rent',
          propertyType: 'house',
          priceRwf: 900_000,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          location: { lat: -1.9546, lng: 30.0897 },
          amenities: ['water', 'parking'],
          status: 'published',
          fingerprint: `slot-fp-2-${suffix}`,
        },
      ])
      .returning({ id: listings.id });
    if (!l1 || !l2) throw new Error('Failed to seed listings');
    listing1Id = l1.id;
    listing2Id = l2.id;
  });

  afterAll(async () => {
    if (listing1Id) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listing1Id));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listing1Id));
    }
    if (listing2Id) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listing2Id));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listing2Id));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  it('inserts slots, maps Postgres 23P01 exclusion violation to SlotOverlapError, and lists open slots in [from, to]', async () => {
    const slotA = await repo.insert({
      listingId: listing1Id,
      tenantId,
      agentId,
      startsAt: new Date('2027-02-10T09:00:00.000Z'),
      endsAt: new Date('2027-02-10T09:30:00.000Z'),
      depositRwf: 10_000,
    });

    const slotB = await repo.insert({
      listingId: listing1Id,
      tenantId,
      agentId,
      startsAt: new Date('2027-02-10T10:00:00.000Z'),
      endsAt: new Date('2027-02-10T10:30:00.000Z'),
      depositRwf: 10_000,
    });

    // Overlapping slot for the same agent (even on a different listing) throws SlotOverlapError
    await expect(
      repo.insert({
        listingId: listing2Id,
        tenantId,
        agentId,
        startsAt: new Date('2027-02-10T09:15:00.000Z'),
        endsAt: new Date('2027-02-10T09:45:00.000Z'),
        depositRwf: 10_000,
      }),
    ).rejects.toThrow(SlotOverlapError);

    // listOpenByListing filters by [from, to]
    const inWindow = await repo.listOpenByListing(
      listing1Id,
      new Date('2027-02-10T08:00:00.000Z'),
      new Date('2027-02-10T09:45:00.000Z'),
    );
    expect(inWindow.map((s) => s.id)).toEqual([slotA.id]);

    // cancelIfNoActiveBooking succeeds when no active booking exists
    const cancelledA = await repo.cancelIfNoActiveBooking(slotA.id, tenantId);
    expect(cancelledA?.status).toBe('cancelled');

    // Attach an active 'held' booking to slotB -> cancelIfNoActiveBooking must return null
    await db.insert(viewingBookings).values({
      slotId: slotB.id,
      listingId: listing1Id,
      tenantId,
      renterId,
      status: 'held',
      holdExpiresAt: new Date('2027-02-10T09:10:00.000Z'),
    });

    const blockedCancel = await repo.cancelIfNoActiveBooking(slotB.id, tenantId);
    expect(blockedCancel).toBeNull();
  });

  it('cancels open slots by listing and by agent', async () => {
    // Clean up any leftover slots from previous tests
    await repo.cancelOpenByListing(tenantId, listing1Id);
    await repo.cancelOpenByListing(tenantId, listing2Id);

    const s1 = await repo.insert({
      listingId: listing1Id,
      tenantId,
      agentId,
      startsAt: new Date('2027-02-11T09:00:00.000Z'),
      endsAt: new Date('2027-02-11T09:30:00.000Z'),
      depositRwf: 5_000,
    });
    const s2 = await repo.insert({
      listingId: listing2Id,
      tenantId,
      agentId,
      startsAt: new Date('2027-02-11T11:00:00.000Z'),
      endsAt: new Date('2027-02-11T11:30:00.000Z'),
      depositRwf: 5_000,
    });

    const cancelledForListing1 = await repo.cancelOpenByListing(tenantId, listing1Id);
    expect(cancelledForListing1).toBe(1);

    const cancelledForAgent = await repo.cancelOpenByAgent(tenantId, agentId);
    expect(cancelledForAgent).toBe(1);

    const remaining = await repo.listOpenByListing(
      listing2Id,
      new Date('2027-02-11T00:00:00.000Z'),
      new Date('2027-02-12T00:00:00.000Z'),
    );
    expect(remaining).toHaveLength(0);
    expect(s1.id).not.toBe(s2.id);
  });
});
