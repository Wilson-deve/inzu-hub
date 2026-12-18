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
import { createTestApp } from '../setup.js';

describe('SlotController & BookingController read endpoints (Supertest)', () => {
  const suffix = randomUUID().slice(0, 8);
  const renterPhone = `+250788${suffix
    .replace(/[^0-9]/g, '2')
    .slice(0, 6)
    .padEnd(6, '5')}`;

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';
  let agentToken = '';
  let renterToken = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Slot Controller Agency ${suffix}`,
        slug: `slot-ctrl-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        {
          email: `slot-ctrl-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Slot Controller Agent',
        },
        {
          email: `slot-ctrl-renter-${suffix}@inzuhub.rw`,
          phone: renterPhone,
          passwordHash: 'hash',
          fullName: 'Slot Controller Renter',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renter) throw new Error('Failed to seed users');
    agentId = agent.id;
    renterId = renter.id;

    await db.insert(tenantMembers).values({
      tenantId,
      userId: agentId,
      role: 'agent',
      status: 'active',
    });

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Slot Controller Listing ${suffix}`,
        description: 'Modern Kigali residence for slot & booking read tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 700_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `slot-ctrl-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    agentToken = await tokenService.signAccessToken({ id: agentId, systemRole: 'user' });
    renterToken = await tokenService.signAccessToken({ id: renterId, systemRole: 'user' });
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

  it('creates, lists, and cancels slots via HTTP endpoints', async () => {
    const app = await createTestApp();
    const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const endsAt = new Date(Date.now() + 24 * 60 * 60 * 1000 + 30 * 60 * 1000).toISOString();

    const createRes = await request(app)
      .post(`/v1/listings/${listingId}/slots`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ startsAt, endsAt });

    expect(createRes.status).toBe(201);
    const slotId = (createRes.body as { id: string }).id;

    // Duplicate overlapping slot -> 409 SLOT_OVERLAP
    const overlapRes = await request(app)
      .post(`/v1/listings/${listingId}/slots`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ startsAt, endsAt });
    expect(overlapRes.status).toBe(409);
    expect(overlapRes.body).toMatchObject({ error: { code: 'SLOT_OVERLAP' } });

    // Public list returns the open slot
    const listRes = await request(app).get(`/v1/listings/${listingId}/slots`);
    expect(listRes.status).toBe(200);
    expect((listRes.body as Array<{ id: string }>).some((s) => s.id === slotId)).toBe(true);

    // Cancel slot -> 204 No Content
    const cancelRes = await request(app)
      .delete(`/v1/slots/${slotId}`)
      .set('Authorization', `Bearer ${agentToken}`);
    expect(cancelRes.status).toBe(204);
  });

  it("hides renterPhone in GET /v1/bookings unless status === 'confirmed' AND caller is a tenant member", async () => {
    const app = await createTestApp();

    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId,
        tenantId,
        agentId,
        startsAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
        endsAt: new Date(Date.now() + 48 * 60 * 60 * 1000 + 30 * 60 * 1000),
        depositRwf: 10_000,
        status: 'held',
      })
      .returning({ id: viewingSlots.id });
    if (!slot) throw new Error('Failed to seed slot');

    const [booking] = await db
      .insert(viewingBookings)
      .values({
        slotId: slot.id,
        listingId,
        tenantId,
        renterId,
        status: 'held',
        holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
      })
      .returning({ id: viewingBookings.id });
    if (!booking) throw new Error('Failed to seed booking');

    // 1. While status === 'held', even the tenant agent doesn't see renter.phone
    const heldListRes = await request(app)
      .get('/v1/bookings?scope=tenant')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(heldListRes.status).toBe(200);
    const heldItem = (
      heldListRes.body as { items: Array<{ id: string; renter: { phone?: string } }> }
    ).items.find((b) => b.id === booking.id);
    expect(heldItem?.renter.phone).toBeUndefined();

    // 2. Update status to 'confirmed' -> tenant agent now sees renter.phone
    await db
      .update(viewingBookings)
      .set({ status: 'confirmed' })
      .where(eq(viewingBookings.id, booking.id));

    const confirmedListRes = await request(app)
      .get('/v1/bookings?scope=tenant')
      .set('Authorization', `Bearer ${agentToken}`);
    expect(confirmedListRes.status).toBe(200);
    const confirmedItem = (
      confirmedListRes.body as { items: Array<{ id: string; renter: { phone?: string } }> }
    ).items.find((b) => b.id === booking.id);
    expect(confirmedItem?.renter.phone).toBe(renterPhone);

    // 3. Renter calling GET /v1/bookings/{id} doesn't see renter.phone (not a tenant member)
    const renterDetailRes = await request(app)
      .get(`/v1/bookings/${booking.id}`)
      .set('Authorization', `Bearer ${renterToken}`);
    expect(renterDetailRes.status).toBe(200);
    expect((renterDetailRes.body as { renter: { phone?: string } }).renter.phone).toBeUndefined();
  });
});
