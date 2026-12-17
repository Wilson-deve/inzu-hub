import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../../../src/db/index.js';
import { tenants } from '../../../src/db/schema/agencies.js';
import { users } from '../../../src/db/schema/identity.js';
import { listings } from '../../../src/db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../../src/db/schema/viewings.js';

interface SeedContext {
  agentId: string;
  renter1Id: string;
  renter2Id: string;
  tenantId: string;
  listingId: string;
}

async function seedListingFixture(): Promise<SeedContext> {
  const suffix = randomUUID().slice(0, 8);

  const [tenant] = await db
    .insert(tenants)
    .values({
      type: 'agency',
      name: `Test Agency ${suffix}`,
      slug: `test-agency-${suffix}`,
      status: 'active',
    })
    .returning();

  if (!tenant) {
    throw new Error('Failed to seed test tenant');
  }

  const [agent, renter1, renter2] = await db
    .insert(users)
    .values([
      {
        email: `agent-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret_placeholder',
        fullName: 'Agent Jean',
      },
      {
        email: `renter1-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret_placeholder',
        fullName: 'Renter Alice',
      },
      {
        email: `renter2-${suffix}@inzuhub.rw`,
        passwordHash: 'hashed_secret_placeholder',
        fullName: 'Renter Eric',
      },
    ])
    .returning();

  if (!agent || !renter1 || !renter2) {
    throw new Error('Failed to seed test users');
  }

  const [listing] = await db
    .insert(listings)
    .values({
      tenantId: tenant.id,
      createdBy: agent.id,
      title: '2BR Apartment in Kimihurura',
      description: 'Modern furnished apartment near Kigali Convention Centre.',
      listingType: 'rent',
      propertyType: 'apartment',
      priceRwf: 650_000,
      district: 'Gasabo',
      sector: 'Kimihurura',
      addressText: 'KG 622 St, Kimihurura, Kigali',
      location: { lng: 30.0897, lat: -1.9546 },
      fingerprint: `kimihurura-${suffix}`,
    })
    .returning();

  if (!listing) {
    throw new Error('Failed to seed test listing');
  }

  return {
    agentId: agent.id,
    renter1Id: renter1.id,
    renter2Id: renter2.id,
    tenantId: tenant.id,
    listingId: listing.id,
  };
}

describe('PostgreSQL viewing constraints', () => {
  const createdListingIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  afterEach(async () => {
    // Delete bookings -> slots -> listings -> users -> tenants in FK-safe order
    for (const listingId of createdListingIds.splice(0)) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listingId));
      await db.delete(listings).where(eq(listings.id, listingId));
    }
    for (const userId of createdUserIds.splice(0)) {
      await db.delete(users).where(eq(users.id, userId));
    }
    for (const tenantId of createdTenantIds.splice(0)) {
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
  });

  it('rejects an overlapping slot for the same agent (EXCLUDE USING gist)', async () => {
    const ctx = await seedListingFixture();
    createdListingIds.push(ctx.listingId);
    createdUserIds.push(ctx.agentId, ctx.renter1Id, ctx.renter2Id);
    createdTenantIds.push(ctx.tenantId);

    // Slot 1: 10:00 -> 11:00 UTC
    await db.insert(viewingSlots).values({
      listingId: ctx.listingId,
      tenantId: ctx.tenantId,
      agentId: ctx.agentId,
      startsAt: new Date('2027-01-15T10:00:00.000Z'),
      endsAt: new Date('2027-01-15T11:00:00.000Z'),
      depositRwf: 5_000,
    });

    // Slot 2: 10:30 -> 11:30 UTC (overlaps Slot 1 for the same agent) -> must fail
    await expect(
      db.insert(viewingSlots).values({
        listingId: ctx.listingId,
        tenantId: ctx.tenantId,
        agentId: ctx.agentId,
        startsAt: new Date('2027-01-15T10:30:00.000Z'),
        endsAt: new Date('2027-01-15T11:30:00.000Z'),
        depositRwf: 5_000,
      }),
    ).rejects.toThrow();
  });

  it('rejects a second held booking on the same viewing slot (partial unique index)', async () => {
    const ctx = await seedListingFixture();
    createdListingIds.push(ctx.listingId);
    createdUserIds.push(ctx.agentId, ctx.renter1Id, ctx.renter2Id);

    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId: ctx.listingId,
        tenantId: ctx.tenantId,
        agentId: ctx.agentId,
        startsAt: new Date('2027-01-16T09:00:00.000Z'),
        endsAt: new Date('2027-01-16T09:30:00.000Z'),
        depositRwf: 5_000,
      })
      .returning();

    if (!slot) {
      throw new Error('Failed to insert viewing slot');
    }

    // First active hold succeeds
    await db.insert(viewingBookings).values({
      slotId: slot.id,
      listingId: ctx.listingId,
      tenantId: ctx.tenantId,
      renterId: ctx.renter1Id,
      status: 'held',
      holdExpiresAt: new Date('2027-01-16T08:10:00.000Z'),
    });

    // Second active hold on the exact same slot -> must fail
    await expect(
      db.insert(viewingBookings).values({
        slotId: slot.id,
        listingId: ctx.listingId,
        tenantId: ctx.tenantId,
        renterId: ctx.renter2Id,
        status: 'held',
        holdExpiresAt: new Date('2027-01-16T08:10:00.000Z'),
      }),
    ).rejects.toThrow();
  });

  it('rejects a viewing slot where ends_at is before or equal to starts_at (CHECK constraint)', async () => {
    const ctx = await seedListingFixture();
    createdListingIds.push(ctx.listingId);
    createdUserIds.push(ctx.agentId, ctx.renter1Id, ctx.renter2Id);

    await expect(
      db.insert(viewingSlots).values({
        listingId: ctx.listingId,
        tenantId: ctx.tenantId,
        agentId: ctx.agentId,
        startsAt: new Date('2027-01-17T14:00:00.000Z'),
        endsAt: new Date('2027-01-17T13:30:00.000Z'),
        depositRwf: 5_000,
      }),
    ).rejects.toThrow();
  });
});
