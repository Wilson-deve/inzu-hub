import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import {
  bookingStatusHistory,
  viewingBookings,
  viewingSlots,
} from '../../src/db/schema/viewings.js';
import { ExpireHoldsJob } from '../../src/modules/viewings/jobs/expire-holds.job.js';
import { BookingService } from '../../src/modules/viewings/services/booking.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('ExpireHoldsJob (VWG-04 time-travel integration)', () => {
  const bookingService = new BookingService();
  const expireJob = new ExpireHoldsJob();
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let agentId = '';
  let renterAId = '';
  let renterBId = '';
  let listingId = '';
  let slotId = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Expire Holds Agency ${suffix}`,
        slug: `expire-holds-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renterA, renterB] = await db
      .insert(users)
      .values([
        {
          email: `exp-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Expire Agent',
        },
        {
          email: `exp-renter-a-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Renter A',
        },
        {
          email: `exp-renter-b-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Renter B',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renterA || !renterB) throw new Error('Failed to seed users');
    agentId = agent.id;
    renterAId = renterA.id;
    renterBId = renterB.id;

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Expire Holds Listing ${suffix}`,
        description: 'Apartment in Gisenyi used for hold expiration tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 600_000,
        district: 'Rubavu',
        sector: 'Gisenyi',
        addressText: 'Avenue de la Cooperation, Gisenyi',
        location: { lat: -1.7068, lng: 29.2562 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `exp-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId,
        tenantId,
        agentId,
        startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        endsAt: new Date(Date.now() + 24 * 60 * 60 * 1000 + 30 * 60 * 1000),
        depositRwf: 10_000,
        status: 'open',
      })
      .returning({ id: viewingSlots.id });
    if (!slot) throw new Error('Failed to seed slot');
    slotId = slot.id;
  });

  afterAll(async () => {
    if (listingId) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listingId));
      await db.delete(listings).where(eq(listings.id, listingId));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    for (const id of [agentId, renterAId, renterBId]) {
      if (id) await db.delete(users).where(eq(users.id, id));
    }
  });

  it('expires stale holds past hold_expires_at, writes history, reopens slot, and lets another renter book it', async () => {
    // 1. Renter A holds the slot
    const holdA = await bookingService.holdSlot(renterAId, slotId);
    expect(holdA.status).toBe('held');

    // Renter B cannot book while hold is active
    await expect(bookingService.holdSlot(renterBId, slotId)).rejects.toMatchObject({
      code: ERROR_CODES.SLOT_UNAVAILABLE,
      httpStatus: 409,
    });

    // 2. Time travel +5 minutes (still before 10-min expiry) -> nothing expires
    const plus5Min = new Date(Date.now() + 5 * 60 * 1000);
    const earlyRun = await expireJob.run(plus5Min);
    expect(earlyRun.reopenedSlotIds).not.toContain(slotId);

    // 3. Time travel +11 minutes (past hold_expires_at) -> hold expires & slot reopens
    const plus11Min = new Date(Date.now() + 11 * 60 * 1000);
    const expiryRun = await expireJob.run(plus11Min);
    expect(expiryRun.expiredCount).toBeGreaterThanOrEqual(1);
    expect(expiryRun.reopenedSlotIds).toContain(slotId);

    // Verify Renter A's booking is now 'expired' and history row was written
    const [expiredBooking] = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.id, holdA.bookingId));
    expect(expiredBooking?.status).toBe('expired');

    const history = await db
      .select()
      .from(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, holdA.bookingId));
    expect(history.map((h) => `${h.fromStatus ?? 'null'}->${h.toStatus}`)).toEqual([
      'null->held',
      'held->expired',
    ]);

    // 4. Renter B can now successfully hold the reopened slot!
    const holdB = await bookingService.holdSlot(renterBId, slotId);
    expect(holdB.status).toBe('held');
    expect(holdB.bookingId).not.toBe(holdA.bookingId);
  });
});
