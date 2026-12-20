import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';
import { createTestApp } from '../setup.js';

/* eslint-disable @typescript-eslint/no-unsafe-assignment */

describe('POST /v1/slots/{id}/holds (VWG-03 Supertest)', () => {
  const suffix = randomUUID().slice(0, 8);

  let app: Awaited<ReturnType<typeof createTestApp>>;
  let tenantId = '';
  let agentId = '';
  let renter1Id = '';
  let renter2Id = '';
  let listingId = '';
  let agentToken = '';
  let renter1Token = '';
  let renter2Token = '';

  // Slots with different characteristics
  let openSlotId = '';
  let openSlot2Id = '';
  let openSlot3Id = '';
  let soonSlotId = '';

  beforeAll(async () => {
    app = await createTestApp();

    // 1. Seed tenant
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Holds Controller Agency ${suffix}`,
        slug: `holds-ctrl-agency-${suffix}`,
        defaultDepositRwf: 15_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    // 2. Seed users (1 agent, 2 renters)
    const [agent, renter1, renter2] = await db
      .insert(users)
      .values([
        {
          email: `holds-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Holds Agent',
        },
        {
          email: `holds-renter1-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Holds Renter 1',
        },
        {
          email: `holds-renter2-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Holds Renter 2',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renter1 || !renter2) throw new Error('Failed to seed users');
    agentId = agent.id;
    renter1Id = renter1.id;
    renter2Id = renter2.id;

    // 3. Make agent a member of the tenant
    await db.insert(tenantMembers).values({
      tenantId,
      userId: agentId,
      role: 'agent',
      status: 'active',
      invitedBy: agentId,
    });

    // 4. Seed published listing
    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Holds Controller Listing ${suffix}`,
        description: 'Modern Kigali apartment for hold controller tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 750_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity', 'internet', 'parking'],
        status: 'published',
        fingerprint: `holds-ctrl-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    // 5. Seed viewing slots
    const farFuture1 = new Date(Date.now() + 24 * 60 * 60 * 1000); // +24 hours
    const farFuture2 = new Date(Date.now() + 48 * 60 * 60 * 1000); // +48 hours
    const farFuture3 = new Date(Date.now() + 72 * 60 * 60 * 1000); // +72 hours
    const soonStart = new Date(Date.now() + 1.5 * 60 * 60 * 1000); // +1.5 hours (< 2 hours)

    const [slot1, slot2, slot3, slotSoon] = await db
      .insert(viewingSlots)
      .values([
        {
          listingId,
          tenantId,
          agentId,
          startsAt: farFuture1,
          endsAt: new Date(farFuture1.getTime() + 30 * 60 * 1000),
          depositRwf: 15_000,
          status: 'open',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: farFuture2,
          endsAt: new Date(farFuture2.getTime() + 30 * 60 * 1000),
          depositRwf: 15_000,
          status: 'open',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: farFuture3,
          endsAt: new Date(farFuture3.getTime() + 30 * 60 * 1000),
          depositRwf: 15_000,
          status: 'open',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: soonStart,
          endsAt: new Date(soonStart.getTime() + 30 * 60 * 1000),
          depositRwf: 15_000,
          status: 'open',
        },
      ])
      .returning({ id: viewingSlots.id });

    if (!slot1 || !slot2 || !slot3 || !slotSoon) throw new Error('Failed to seed slots');
    openSlotId = slot1.id;
    openSlot2Id = slot2.id;
    openSlot3Id = slot3.id;
    soonSlotId = slotSoon.id;

    // 6. Generate JWT tokens
    agentToken = await tokenService.signAccessToken({ id: agentId, systemRole: 'user' });
    renter1Token = await tokenService.signAccessToken({ id: renter1Id, systemRole: 'user' });
    renter2Token = await tokenService.signAccessToken({ id: renter2Id, systemRole: 'user' });
  });

  afterAll(async () => {
    // Clean up in reverse dependency order - bookings before slots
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
    if (renter1Id) await db.delete(users).where(eq(users.id, renter1Id));
    if (renter2Id) await db.delete(users).where(eq(users.id, renter2Id));
  });

  it('returns 201 Created with { bookingId, status: "held", holdExpiresAt, depositRwf } when renter holds an open slot', async () => {
    const res = await request(app)
      .post(`/v1/slots/${openSlotId}/holds`)
      .set('Authorization', `Bearer ${renter1Token}`)
      .expect(201);

    expect(res.body).toMatchObject({
      bookingId: expect.any(String),
      status: 'held',
      holdExpiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      depositRwf: 15_000,
    });

    // Verify expiration is in the future
    const expiresAt = new Date((res.body as { holdExpiresAt: string }).holdExpiresAt);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('returns 409 SLOT_UNAVAILABLE when a second renter tries to hold the same already-held slot', async () => {
    const res = await request(app)
      .post(`/v1/slots/${openSlotId}/holds`)
      .set('Authorization', `Bearer ${renter2Token}`)
      .expect(409);

    expect(res.body).toMatchObject({
      error: {
        code: ERROR_CODES.SLOT_UNAVAILABLE,
        message: expect.stringContaining('no longer available'),
        requestId: expect.any(String),
      },
    });
  });

  it("returns 403 OWN_LISTING when a member of the listing's tenant tries to hold their own slot", async () => {
    const res = await request(app)
      .post(`/v1/slots/${openSlot2Id}/holds`)
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(403);

    expect(res.body).toMatchObject({
      error: {
        code: ERROR_CODES.OWN_LISTING,
        message: expect.stringContaining('workspace cannot book viewing holds'),
        requestId: expect.any(String),
      },
    });
  });

  it('returns 409 TOO_MANY_HOLDS when the same renter already holds 2 active slots and attempts a 3rd', async () => {
    // Renter1 already holds openSlotId from test 1
    // Hold a 2nd slot
    await request(app)
      .post(`/v1/slots/${openSlot2Id}/holds`)
      .set('Authorization', `Bearer ${renter1Token}`)
      .expect(201);

    // Attempt 3rd hold fails
    const res = await request(app)
      .post(`/v1/slots/${openSlot3Id}/holds`)
      .set('Authorization', `Bearer ${renter1Token}`)
      .expect(409);

    expect(res.body).toMatchObject({
      error: {
        code: ERROR_CODES.TOO_MANY_HOLDS,
        message: expect.stringContaining('maximum of 2 active viewing holds'),
        requestId: expect.any(String),
      },
    });
  });

  it('returns 422 SLOT_TOO_SOON when the slot starts in less than 2 hours', async () => {
    const res = await request(app)
      .post(`/v1/slots/${soonSlotId}/holds`)
      .set('Authorization', `Bearer ${renter2Token}`)
      .expect(422);

    expect(res.body).toMatchObject({
      error: {
        code: ERROR_CODES.SLOT_TOO_SOON,
        message: expect.stringContaining('more than 2 hours from now'),
        requestId: expect.any(String),
      },
    });
  });

  it('returns 429 RATE_LIMITED when the same renter exceeds 10 hold requests in 1 minute', async () => {
    // Create a fresh slot for rate limiting test
    const [rateLimitSlot] = await db
      .insert(viewingSlots)
      .values({
        listingId,
        tenantId,
        agentId,
        startsAt: new Date(Date.now() + 96 * 60 * 60 * 1000), // +96 hours
        endsAt: new Date(Date.now() + 96 * 60 * 60 * 1000 + 30 * 60 * 1000),
        depositRwf: 15_000,
        status: 'open',
      })
      .returning({ id: viewingSlots.id });

    if (!rateLimitSlot) throw new Error('Failed to seed rate limit test slot');

    // Make 10 requests (should all succeed or fail with business logic, not rate limit)
    const requests = Array.from({ length: 10 }, () =>
      request(app)
        .post(`/v1/slots/${rateLimitSlot.id}/holds`)
        .set('Authorization', `Bearer ${renter2Token}`),
    );

    await Promise.all(requests);

    // 11th request should be rate limited
    const res = await request(app)
      .post(`/v1/slots/${rateLimitSlot.id}/holds`)
      .set('Authorization', `Bearer ${renter2Token}`)
      .expect(429);

    expect(res.body).toMatchObject({
      error: {
        code: ERROR_CODES.RATE_LIMITED,
        message: expect.stringContaining('viewing hold requests'),
        requestId: expect.any(String),
      },
    });

    expect(res.headers['retry-after']).toBeDefined();

    // Cleanup - delete bookings before slot
    await db.delete(viewingBookings).where(eq(viewingBookings.slotId, rateLimitSlot.id));
    await db.delete(viewingSlots).where(eq(viewingSlots.id, rateLimitSlot.id));
  });
});
