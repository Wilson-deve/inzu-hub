import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { notifications } from '../../src/db/schema/notifications.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { ReminderJob } from '../../src/modules/viewings/jobs/reminder.job.js';

describe('ReminderJob (VWG-09 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  const fixedNow = new Date('2027-04-10T10:00:00.000Z');

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';
  let confirmed24hBookingId = '';
  let confirmed2hBookingId = '';
  let cancelled24hBookingId = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Reminder Agency ${suffix}`,
        slug: `reminder-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        {
          email: `rem-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Reminder Agent',
        },
        {
          email: `rem-renter-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Reminder Renter',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renter) throw new Error('Failed to seed users');
    agentId = agent.id;
    renterId = renter.id;

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Reminder Listing ${suffix}`,
        description: 'Modern apartment in Kigali for reminder job testing.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 700_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `rem-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    const [slot24h, slot2h, slotCancelled24h] = await db
      .insert(viewingSlots)
      .values([
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000 + 2 * 60 * 1000), // +24h 02m
          endsAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000 + 32 * 60 * 1000),
          depositRwf: 10_000,
          status: 'booked',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date(fixedNow.getTime() + 2 * 60 * 60 * 1000 - 3 * 60 * 1000), // +1h 57m
          endsAt: new Date(fixedNow.getTime() + 2 * 60 * 60 * 1000 + 27 * 60 * 1000),
          depositRwf: 10_000,
          status: 'booked',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000),
          endsAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'cancelled',
        },
      ])
      .returning({ id: viewingSlots.id });

    if (!slot24h || !slot2h || !slotCancelled24h) throw new Error('Failed to seed slots');

    const [b24, b2, bCancelled] = await db
      .insert(viewingBookings)
      .values([
        {
          slotId: slot24h.id,
          listingId,
          tenantId,
          renterId,
          status: 'confirmed',
        },
        {
          slotId: slot2h.id,
          listingId,
          tenantId,
          renterId,
          status: 'confirmed',
        },
        {
          slotId: slotCancelled24h.id,
          listingId,
          tenantId,
          renterId,
          status: 'cancelled',
        },
      ])
      .returning({ id: viewingBookings.id });

    if (!b24 || !b2 || !bCancelled) throw new Error('Failed to seed bookings');
    confirmed24hBookingId = b24.id;
    confirmed2hBookingId = b2.id;
    cancelled24hBookingId = bCancelled.id;
  });

  afterAll(async () => {
    const bookingIds = [confirmed24hBookingId, confirmed2hBookingId, cancelled24hBookingId].filter(
      Boolean,
    );
    if (bookingIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.bookingId, bookingIds));
    }
    if (listingId) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listingId));
      await db.delete(listings).where(eq(listings.id, listingId));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  it('creates unique 24h and 2h reminders on first run, creates zero duplicates on second run, and skips cancelled bookings', async () => {
    const enqueuedKeys: string[] = [];
    const job = new ReminderJob(
      () => fixedNow,
      async (_id, dedupeKey) => {
        enqueuedKeys.push(dedupeKey);
      },
    );

    // Run 1: inserts renter + agent email reminders for 24h and 2h confirmed bookings (4 total)
    const firstRun = await job.run();
    expect(firstRun.queuedCount).toBe(4);
    expect(enqueuedKeys).toEqual(
      expect.arrayContaining([
        `reminder:${confirmed24hBookingId}:24h:renter:email`,
        `reminder:${confirmed24hBookingId}:24h:agent:email`,
        `reminder:${confirmed2hBookingId}:2h:renter:email`,
        `reminder:${confirmed2hBookingId}:2h:agent:email`,
      ]),
    );

    // Cancelled booking received zero reminders
    const cancelledRows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.bookingId, cancelled24hBookingId));
    expect(cancelledRows).toHaveLength(0);

    // Run 2 (idempotency / retry check): creates 0 duplicate notifications
    const secondRun = await job.run();
    expect(secondRun.queuedCount).toBe(0);

    const all24hRows = await db
      .select()
      .from(notifications)
      .where(eq(notifications.bookingId, confirmed24hBookingId));
    expect(all24hRows).toHaveLength(2);
  });
});
