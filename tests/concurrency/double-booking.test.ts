import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { cacheDelete } from '../../src/shared/cache/redis.js';
import { createTestApp } from '../setup.js';

/**
 * Double-Booking HTTP Concurrency Test (VWG-03)
 *
 * Tests that 50 parallel hold requests to the same viewing slot result in exactly:
 * - 1 successful booking (201)
 * - 49 conflict responses (409 SLOT_UNAVAILABLE)
 *
 * Usage:
 * - Default (single run): `pnpm test:int -- double-booking.test`
 * - Repeat 100 times: `CONCURRENCY_REPEATS=99 pnpm test:int -- double-booking.test`
 * - Nightly CI: Automatically runs 100 times via `.github/workflows/nightly-concurrency.yml`
 */
describe('Double-Booking HTTP Concurrency (VWG-03)', () => {
  const PARALLEL_USERS = 50;
  const suffix = randomUUID().slice(0, 8);
  const repeatCount = Number(process.env.CONCURRENCY_REPEATS ?? '0');

  let tenantId = '';
  let agentId = '';
  let listingId = '';
  let currentSlotId = '';

  const renterIds: string[] = [];
  const renterTokens: string[] = [];

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Concurrency HTTP Agency ${suffix}`,
        slug: `conc-http-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent] = await db
      .insert(users)
      .values({
        email: `conc-http-agent-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Concurrency Agent',
      })
      .returning({ id: users.id });
    if (!agent) throw new Error('Failed to seed agent');
    agentId = agent.id;

    // Seed 50 distinct renters and pre-sign their JWT access tokens
    const renterRows = Array.from({ length: PARALLEL_USERS }, (_, idx) => ({
      email: `conc-http-renter-${String(idx)}-${suffix}@inzuhub.rw`,
      passwordHash: 'hash',
      fullName: `Concurrent Renter ${String(idx)}`,
    }));

    const insertedRenters = await db.insert(users).values(renterRows).returning({ id: users.id });

    for (const renter of insertedRenters) {
      renterIds.push(renter.id);
      const token = await tokenService.signAccessToken({
        id: renter.id,
        systemRole: 'user',
      });
      renterTokens.push(token);
    }

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Gisenyi Lakefront Villa ${suffix}`,
        description: 'High-demand property tested under 50 parallel HTTP hold requests.',
        listingType: 'rent',
        propertyType: 'house',
        priceRwf: 800_000,
        district: 'Rubavu',
        sector: 'Gisenyi',
        addressText: 'Avenue de la Cooperation, Gisenyi',
        location: { lat: -1.7068, lng: 29.2562 },
        amenities: ['water', 'electricity', 'internet'],
        status: 'published',
        fingerprint: `conc-http-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;
  });

  beforeEach(async () => {
    // Clear rate-limiter keys so 100 consecutive --repeat runs never hit 429
    await cacheDelete('rl:holds:*');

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

    if (!slot) throw new Error('Failed to seed fresh viewing slot');
    currentSlotId = slot.id;
  });

  afterEach(async () => {
    if (currentSlotId) {
      await cacheDelete(`hold:${currentSlotId}`);
      await db.delete(viewingBookings).where(eq(viewingBookings.slotId, currentSlotId));
      await db.delete(viewingSlots).where(eq(viewingSlots.id, currentSlotId));
      currentSlotId = '';
    }
  });

  afterAll(async () => {
    if (listingId) {
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
      await db.delete(viewingSlots).where(eq(viewingSlots.listingId, listingId));
      await db.delete(listings).where(eq(listings.id, listingId));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterIds.length > 0) {
      await db.delete(users).where(inArray(users.id, renterIds));
    }
  });

  it(
    'fires 50 parallel POST /v1/slots/{id}/holds requests and creates exactly one 201 booking and 49 409 SLOT_UNAVAILABLE responses',
    { repeats: repeatCount, timeout: 30_000 },
    async () => {
      const app = await createTestApp();

      const responses = await Promise.all(
        renterTokens.map((token) =>
          request(app)
            .post(`/v1/slots/${currentSlotId}/holds`)
            .set('Authorization', `Bearer ${token}`)
            .send(),
        ),
      );

      const createdResponses = responses.filter((res) => res.status === 201);
      const conflictResponses = responses.filter((res) => res.status === 409);

      expect(createdResponses).toHaveLength(1);
      expect(conflictResponses).toHaveLength(PARALLEL_USERS - 1);

      const winnerBody = createdResponses[0]?.body as {
        bookingId: string;
        status: string;
        holdExpiresAt: string;
        depositRwf: number;
      };
      expect(winnerBody.status).toBe('held');
      expect(winnerBody.depositRwf).toBe(10_000);
      expect(typeof winnerBody.bookingId).toBe('string');

      for (const conflict of conflictResponses) {
        expect(conflict.body).toMatchObject({
          error: {
            code: 'SLOT_UNAVAILABLE',
          },
        });
      }

      // Assert exactly one active booking row exists in PostgreSQL for this slot
      const activeBookings = await db
        .select()
        .from(viewingBookings)
        .where(
          and(
            eq(viewingBookings.slotId, currentSlotId),
            inArray(viewingBookings.status, ['held', 'confirmed']),
          ),
        );

      expect(activeBookings).toHaveLength(1);
      expect(activeBookings[0]?.id).toBe(winnerBody.bookingId);
    },
  );
});
