import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { BookingService } from '../../src/modules/viewings/services/booking.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';
import { redis } from '../../src/shared/cache/redis.js';

/* eslint-disable @typescript-eslint/no-unsafe-assignment */

describe('BookingService.holdSlot (VWG-03 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  const service = new BookingService();

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';
  let slot1Id = '';
  let slot2Id = '';
  let slot3Id = '';

  beforeAll(async () => {
    // Connect to Redis for hold operations
    if (redis.status === 'wait') {
      await redis.connect();
    }

    // 1. Seed tenant
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Booking Service Agency ${suffix}`,
        slug: `booking-service-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    // 2. Seed agent (member of the tenant)
    const [agent] = await db
      .insert(users)
      .values({
        email: `booking-svc-agent-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Booking Service Agent',
      })
      .returning({ id: users.id });
    if (!agent) throw new Error('Failed to seed agent');
    agentId = agent.id;

    // 3. Make agent a member of the tenant
    await db.insert(tenantMembers).values({
      tenantId,
      userId: agentId,
      role: 'agent',
      status: 'active',
      invitedBy: agentId,
    });

    // 4. Seed renter (not a member of the tenant)
    const [renter] = await db
      .insert(users)
      .values({
        email: `booking-svc-renter-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Booking Service Renter',
      })
      .returning({ id: users.id });
    if (!renter) throw new Error('Failed to seed renter');
    renterId = renter.id;

    // 5. Seed published listing
    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Booking Service Listing ${suffix}`,
        description: 'Modern apartment in Kigali for booking service integration tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 650_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity', 'internet'],
        status: 'published',
        fingerprint: `booking-svc-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    // 6. Seed 3 open future slots (starting > 2 hours from now)
    const futureStart1 = new Date(Date.now() + 24 * 60 * 60 * 1000); // +24 hours
    const futureStart2 = new Date(Date.now() + 48 * 60 * 60 * 1000); // +48 hours
    const futureStart3 = new Date(Date.now() + 72 * 60 * 60 * 1000); // +72 hours

    const [s1, s2, s3] = await db
      .insert(viewingSlots)
      .values([
        {
          listingId,
          tenantId,
          agentId,
          startsAt: futureStart1,
          endsAt: new Date(futureStart1.getTime() + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'open',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: futureStart2,
          endsAt: new Date(futureStart2.getTime() + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'open',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: futureStart3,
          endsAt: new Date(futureStart3.getTime() + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'open',
        },
      ])
      .returning({ id: viewingSlots.id });

    if (!s1 || !s2 || !s3) throw new Error('Failed to seed slots');
    slot1Id = s1.id;
    slot2Id = s2.id;
    slot3Id = s3.id;
  });

  afterAll(async () => {
    // Clean up in reverse dependency order
    if (listingId) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listingId));
      await db.delete(listings).where(eq(listings.id, listingId));
    }
    if (tenantId) {
      await db.delete(tenantMembers).where(eq(tenantMembers.tenantId, tenantId));
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  it("fails with OWN_LISTING (403) when the listing's agent tries to hold a slot", async () => {
    await expect(service.holdSlot(agentId, slot1Id)).rejects.toMatchObject({
      code: ERROR_CODES.OWN_LISTING,
      httpStatus: 403,
      message: expect.stringContaining('workspace cannot book viewing holds'),
    });

    // Verify no booking was created
    const bookings = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.slotId, slot1Id));
    expect(bookings).toHaveLength(0);
  });

  it('succeeds when renter holds Slot 1 and Slot 2, then fails with TOO_MANY_HOLDS (409) on Slot 3', async () => {
    // Renter successfully holds Slot 1
    const booking1 = await service.holdSlot(renterId, slot1Id);
    expect(booking1.bookingId).toBeTruthy();
    expect(booking1.status).toBe('held');
    expect(booking1.holdExpiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(new Date(booking1.holdExpiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(booking1.depositRwf).toBe(10_000);

    // Renter successfully holds Slot 2
    const booking2 = await service.holdSlot(renterId, slot2Id);
    expect(booking2.bookingId).toBeTruthy();
    expect(booking2.status).toBe('held');
    expect(booking2.depositRwf).toBe(10_000);

    // Verify 2 active holds in DB
    const activeHolds = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.renterId, renterId));
    expect(activeHolds).toHaveLength(2);
    expect(activeHolds.every((h) => h.status === 'held')).toBe(true);

    // Attempting to hold Slot 3 fails with TOO_MANY_HOLDS (409)
    await expect(service.holdSlot(renterId, slot3Id)).rejects.toMatchObject({
      code: ERROR_CODES.TOO_MANY_HOLDS,
      httpStatus: 409,
      message: expect.stringContaining('maximum of 2 active viewing holds'),
    });

    // Verify Slot 3 was not booked
    const slot3Bookings = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.slotId, slot3Id));
    expect(slot3Bookings).toHaveLength(0);

    // Final check: renter still has exactly 2 holds
    const finalHolds = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.renterId, renterId));
    expect(finalHolds).toHaveLength(2);
  });
});
