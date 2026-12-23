import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { deposits } from '../../src/db/schema/payments.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { DepositRepository } from '../../src/modules/payments/repositories/deposit.repository.js';
import { DepositService } from '../../src/modules/payments/services/deposit.service.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';
import { MomoClient } from '../../src/shared/integrations/momo.client.js';

describe('DepositService with Fake MoMo Server (PAY-01 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  let server: Server;
  let momoBaseUrl = '';
  let momoPayCalls = 0;

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';
  let activeBookingId = '';
  let expiredBookingId = '';

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'POST' && req.url === '/collection/token/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'fake-momo-token', expires_in: 3600 }));
        return;
      }
      if (req.method === 'POST' && req.url === '/collection/v1_0/requesttopay') {
        momoPayCalls += 1;
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => {
        resolve();
      }),
    );
    const addr = server.address();
    if (typeof addr !== 'object' || addr === null) throw new Error('Failed to bind server');
    momoBaseUrl = `http://127.0.0.1:${String(addr.port)}`;

    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Deposit Agency ${suffix}`,
        slug: `deposit-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        { email: `dep-agent-${suffix}@inzuhub.rw`, passwordHash: 'h', fullName: 'Dep Agent' },
        { email: `dep-renter-${suffix}@inzuhub.rw`, passwordHash: 'h', fullName: 'Dep Renter' },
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
        title: `Deposit Listing ${suffix}`,
        description: 'Apartment in Kigali for deposit initiation tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 600_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `dep-fp-${suffix}`,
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
          startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 24 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'held',
        },
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 48 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'held',
        },
      ])
      .returning({ id: viewingSlots.id });
    if (!s1 || !s2) throw new Error('Failed to seed slots');

    const [bActive, bExpired] = await db
      .insert(viewingBookings)
      .values([
        {
          slotId: s1.id,
          listingId,
          tenantId,
          renterId,
          status: 'held',
          holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
        {
          slotId: s2.id,
          listingId,
          tenantId,
          renterId,
          status: 'held',
          holdExpiresAt: new Date(Date.now() - 60 * 1000), // expired 1 min ago
        },
      ])
      .returning({ id: viewingBookings.id });
    if (!bActive || !bExpired) throw new Error('Failed to seed bookings');
    activeBookingId = bActive.id;
    expiredBookingId = bExpired.id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    const bookingIds = [activeBookingId, expiredBookingId].filter(Boolean);
    if (bookingIds.length > 0) {
      await db.delete(deposits).where(inArray(deposits.bookingId, bookingIds));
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

  it('validates phone/hold expiry, initiates MoMo Request-to-Pay once, and blocks duplicate paid deposits', async () => {
    const fakeMomo = new MomoClient({ baseUrl: momoBaseUrl, timeoutMs: 2_000 });
    const service = new DepositService(new DepositRepository(), fakeMomo);

    // 1. Invalid phone format -> UnprocessableError INVALID_PHONE
    await expect(
      service.initiate(activeBookingId, renterId, '0788123456', `idem-bad-${suffix}`),
    ).rejects.toMatchObject({
      code: ERROR_CODES.INVALID_PHONE,
      httpStatus: 422,
    });

    // 2. Expired hold -> 410 HOLD_EXPIRED
    await expect(
      service.initiate(expiredBookingId, renterId, '+250788123456', `idem-exp-${suffix}`),
    ).rejects.toMatchObject({
      code: ERROR_CODES.HOLD_EXPIRED,
      httpStatus: 410,
    });

    // 3. Valid initiation -> inserts initiated, calls MoMo once, transitions to pending
    const idemKey = `idem-ok-${suffix}`;
    const first = await service.initiate(activeBookingId, renterId, '+250788123456', idemKey);
    expect(first.status).toBe('pending');
    expect(first.amountRwf).toBe(10_000);
    expect(momoPayCalls).toBe(1);

    // 4. Replay with same idempotencyKey -> returns same deposit without calling MoMo again
    const replay = await service.initiate(activeBookingId, renterId, '+250788123456', idemKey);
    expect(replay.id).toBe(first.id);
    expect(momoPayCalls).toBe(1);

    // 5. Once deposit succeeds, a new attempt with a fresh key -> 409 DEPOSIT_ALREADY_PAID
    await db.update(deposits).set({ status: 'succeeded' }).where(eq(deposits.id, first.id));

    await expect(
      service.initiate(activeBookingId, renterId, '+250788123456', `idem-second-${suffix}`),
    ).rejects.toMatchObject({
      code: ERROR_CODES.DEPOSIT_ALREADY_PAID,
      httpStatus: 409,
    });
  });
});
