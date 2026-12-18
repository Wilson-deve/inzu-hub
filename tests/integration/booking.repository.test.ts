import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { BookingRepository } from '../../src/modules/viewings/repositories/booking.repository.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';

describe('BookingRepository (VWG-11 integration)', () => {
  const repo = new BookingRepository();
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';
  let slot1Id = '';
  let slot2Id = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Booking Repo Agency ${suffix}`,
        slug: `booking-repo-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        {
          email: `booking-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Booking Agent',
        },
        {
          email: `booking-renter-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Booking Renter',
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
        title: `Booking Repo Listing ${suffix}`,
        description: 'Modern apartment in Kigali for booking repository tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 600_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `booking-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    const [s1, s2] = await db
      .insert(viewingSlots)
      .values([
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date('2027-03-01T09:00:00.000Z'),
          endsAt: new Date('2027-03-01T09:30:00.000Z'),
          depositRwf: 10_000,
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date('2027-03-01T10:00:00.000Z'),
          endsAt: new Date('2027-03-01T10:30:00.000Z'),
          depositRwf: 10_000,
        },
      ])
      .returning({ id: viewingSlots.id });
    if (!s1 || !s2) throw new Error('Failed to seed slots');
    slot1Id = s1.id;
    slot2Id = s2.id;
  });

  afterAll(async () => {
    if (listingId) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listingId));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  it('inserts a held booking, transitions status with history audit rows, and rejects stale expected status', async () => {
    const held = await repo.insertHeld({
      slotId: slot1Id,
      listingId,
      tenantId,
      renterId,
      holdExpiresAt: new Date('2027-03-01T08:10:00.000Z'),
    });

    expect(held.status).toBe('held');

    // Transition held -> confirmed inside a transaction
    const confirmed = await db.transaction((tx) =>
      repo.updateStatus(tx, held.id, 'held', 'confirmed', null, 'Deposit payment succeeded'),
    );
    expect(confirmed.status).toBe('confirmed');

    // Stale optimistic transition (from = 'held' when current is 'confirmed') throws INVALID_TRANSITION
    await expect(
      db.transaction((tx) =>
        repo.updateStatus(tx, held.id, 'held', 'expired', null, 'Hold expired'),
      ),
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_TRANSITION,
      httpStatus: 409,
    });

    // Transition confirmed -> completed
    const completed = await db.transaction((tx) =>
      repo.updateStatus(tx, held.id, 'confirmed', 'completed', agentId, 'Viewing completed'),
    );
    expect(completed.status).toBe('completed');
    expect(completed.completedAt).toBeInstanceOf(Date);

    // Verify full chronological history
    const withHistory = await repo.findWithHistory(held.id);
    expect(withHistory?.history).toHaveLength(3);
    expect(withHistory?.history.map((h) => `${h.fromStatus ?? 'null'}->${h.toStatus}`)).toEqual([
      'null->held',
      'held->confirmed',
      'confirmed->completed',
    ]);
  });

  it('lists bookings scoped to renter and tenant with keyset pagination', async () => {
    const secondBooking = await repo.insertHeld({
      slotId: slot2Id,
      listingId,
      tenantId,
      renterId,
      holdExpiresAt: new Date('2027-03-01T09:10:00.000Z'),
    });

    const page1 = await repo.list({ type: 'renter', renterId }, {}, undefined, 1);
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.id).toBe(secondBooking.id);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await repo.list(
      { type: 'tenant', tenantId, agentId },
      { statuses: ['completed'] },
      undefined,
      10,
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.status).toBe('completed');
  });
});
