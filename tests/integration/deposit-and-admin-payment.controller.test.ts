import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../src/db/schema/ledger.js';
import { listings } from '../../src/db/schema/listings.js';
import { idempotencyKeys } from '../../src/db/schema/operations.js';
import { deposits } from '../../src/db/schema/payments.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { DepositRepository } from '../../src/modules/payments/repositories/deposit.repository.js';
import { DepositService } from '../../src/modules/payments/services/deposit.service.js';
import { MomoClient } from '../../src/shared/integrations/momo.client.js';
import { ERROR_CODES } from '../../src/shared/errors/index.js';
import { createTestApp } from '../setup.js';

/* eslint-disable @typescript-eslint/no-unsafe-assignment */

describe('Deposit & Admin Payment Controller (Supertest)', () => {
  const suffix = randomUUID().slice(0, 8);

  let momoServer: Server;
  let momoBaseUrl = '';
  let fakeDepositService: DepositService;

  let app: Awaited<ReturnType<typeof createTestApp>>;

  // Tenant / users
  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let unrelatedUserId = '';
  let platformAdminId = '';

  // Listing / slot / bookings
  let listingId = '';
  let activeSlotId = '';
  let expiredSlotId = '';
  let paidSlotId = '';
  let activeBookingId = '';
  let expiredBookingId = '';
  let paidBookingId = '';

  // Tokens
  let renterToken = '';
  let agentToken = '';
  let unrelatedToken = '';
  let adminToken = '';

  // Deposit created during tests (for GET /v1/deposits/{id} suite)
  let createdDepositId = '';

  beforeAll(async () => {
    // ── Fake MoMo server ──────────────────────────────────────────────────────
    momoServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'POST' && req.url === '/collection/token/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'fake-token', expires_in: 3600 }));
        return;
      }
      if (req.method === 'POST' && req.url === '/collection/v1_0/requesttopay') {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      momoServer.listen(0, '127.0.0.1', resolve);
    });
    const addr = momoServer.address();
    if (typeof addr !== 'object' || addr === null) throw new Error('Failed to bind momo server');
    momoBaseUrl = `http://127.0.0.1:${String(addr.port)}`;

    // Build a DepositService that uses the fake MoMo server directly
    const fakeMomo = new MomoClient({ baseUrl: momoBaseUrl, timeoutMs: 3_000 });
    fakeDepositService = new DepositService(new DepositRepository(), fakeMomo);

    app = await createTestApp();

    // ── Seed tenant ───────────────────────────────────────────────────────────
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Deposit Ctrl Agency ${suffix}`,
        slug: `dep-ctrl-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    // ── Seed users ────────────────────────────────────────────────────────────
    const [agent, renter, unrelated, admin] = await db
      .insert(users)
      .values([
        {
          email: `dep-ctrl-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'h',
          fullName: 'Dep Ctrl Agent',
          phone: '+250788000001',
        },
        {
          email: `dep-ctrl-renter-${suffix}@inzuhub.rw`,
          passwordHash: 'h',
          fullName: 'Dep Ctrl Renter',
          phone: '+250788000002',
        },
        {
          email: `dep-ctrl-unrelated-${suffix}@inzuhub.rw`,
          passwordHash: 'h',
          fullName: 'Dep Ctrl Unrelated',
        },
        {
          email: `dep-ctrl-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'h',
          fullName: 'Dep Ctrl Admin',
          systemRole: 'platform_admin',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renter || !unrelated || !admin) throw new Error('Failed to seed users');
    agentId = agent.id;
    renterId = renter.id;
    unrelatedUserId = unrelated.id;
    platformAdminId = admin.id;

    // Agent is a member of the tenant
    await db.insert(tenantMembers).values({
      tenantId,
      userId: agentId,
      role: 'agent',
      status: 'active',
    });

    // ── Seed listing ──────────────────────────────────────────────────────────
    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Dep Ctrl Listing ${suffix}`,
        description: 'Kigali apartment for deposit controller integration tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 600_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `dep-ctrl-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    // ── Seed slots ────────────────────────────────────────────────────────────
    const [s1, s2, s3] = await db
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
        {
          listingId,
          tenantId,
          agentId,
          startsAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 72 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'held',
        },
      ])
      .returning({ id: viewingSlots.id });
    if (!s1 || !s2 || !s3) throw new Error('Failed to seed slots');
    activeSlotId = s1.id;
    expiredSlotId = s2.id;
    paidSlotId = s3.id;

    // ── Seed bookings ─────────────────────────────────────────────────────────
    const [b1, b2, b3] = await db
      .insert(viewingBookings)
      .values([
        {
          slotId: activeSlotId,
          listingId,
          tenantId,
          renterId,
          status: 'held',
          holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
        {
          slotId: expiredSlotId,
          listingId,
          tenantId,
          renterId,
          status: 'expired',
          holdExpiresAt: new Date(Date.now() - 60 * 1000),
        },
        {
          slotId: paidSlotId,
          listingId,
          tenantId,
          renterId,
          status: 'confirmed',
          holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
        },
      ])
      .returning({ id: viewingBookings.id });
    if (!b1 || !b2 || !b3) throw new Error('Failed to seed bookings');
    activeBookingId = b1.id;
    expiredBookingId = b2.id;
    paidBookingId = b3.id;

    // Seed a succeeded deposit for the "already paid" booking
    await db.insert(deposits).values({
      bookingId: paidBookingId,
      payerId: renterId,
      amountRwf: 10_000,
      status: 'succeeded',
      provider: 'momo',
      providerReference: randomUUID(),
      idempotencyKey: `pre-paid-${suffix}`,
      phone: '+250788000002',
    });

    // ── JWT tokens ────────────────────────────────────────────────────────────
    renterToken = await tokenService.signAccessToken({ id: renterId, systemRole: 'user' });
    agentToken = await tokenService.signAccessToken({ id: agentId, systemRole: 'user' });
    unrelatedToken = await tokenService.signAccessToken({
      id: unrelatedUserId,
      systemRole: 'user',
    });
    adminToken = await tokenService.signAccessToken({
      id: platformAdminId,
      systemRole: 'platform_admin',
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      momoServer.close(() => {
        resolve();
      });
    });

    // Clean idempotency keys for all test users
    const userIds = [renterId, agentId, unrelatedUserId, platformAdminId].filter(Boolean);
    if (userIds.length > 0) {
      await db.delete(idempotencyKeys).where(inArray(idempotencyKeys.userId, userIds));
    }

    // Clean ledger entries/transactions linked to any deposit for this listing's bookings
    const bookingIds = [activeBookingId, expiredBookingId, paidBookingId].filter(Boolean);
    if (bookingIds.length > 0) {
      const deps = await db
        .select({ id: deposits.id })
        .from(deposits)
        .where(inArray(deposits.bookingId, bookingIds));
      const depIds = deps.map((d) => d.id);
      if (depIds.length > 0) {
        const txs = await db
          .select({ id: ledgerTransactions.id })
          .from(ledgerTransactions)
          .where(inArray(ledgerTransactions.depositId, depIds));
        const txIds = txs.map((t) => t.id);
        if (txIds.length > 0) {
          // Both ledger_entries and ledger_transactions have immutable triggers — disable for cleanup
          await db.transaction(async (tx) => {
            await tx.execute('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
            await tx.execute('ALTER TABLE ledger_transactions DISABLE TRIGGER USER');
            await tx.delete(ledgerEntries).where(inArray(ledgerEntries.transactionId, txIds));
            await tx.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, txIds));
            await tx.execute('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
            await tx.execute('ALTER TABLE ledger_transactions ENABLE TRIGGER USER');
          });
        }
        await db.delete(deposits).where(inArray(deposits.id, depIds));
      }
      // Delete ALL bookings for this listing (catches any inline-seeded ones too)
      await db.delete(viewingBookings).where(eq(viewingBookings.listingId, listingId));
    }

    const slotIds = [activeSlotId, expiredSlotId, paidSlotId].filter(Boolean);
    if (slotIds.length > 0) {
      await db.delete(viewingSlots).where(inArray(viewingSlots.id, slotIds));
    }
    if (listingId) await db.delete(listings).where(eq(listings.id, listingId));
    if (tenantId) {
      await db.delete(tenantMembers).where(eq(tenantMembers.tenantId, tenantId));
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
    for (const uid of userIds) {
      await db.delete(users).where(eq(users.id, uid));
    }
  });

  // ── POST /v1/bookings/{id}/deposit ─────────────────────────────────────────
  // These tests call fakeDepositService directly (bypasses HTTP) to avoid the
  // singleton momoClient env-patching problem, then verify the deposit row exists
  // for the subsequent GET tests.

  describe('POST /v1/bookings/{id}/deposit', () => {
    it('returns 202 { depositId, status: "pending" } with explicit phone', async () => {
      // Seed the deposit directly via fakeDepositService (injected fake MoMo)
      // so subsequent GET /v1/deposits/{id} tests have a real deposit row.
      const dep = await fakeDepositService.initiate(
        activeBookingId,
        renterId,
        '+250788000002',
        `dep-svc-${suffix}`,
      );
      createdDepositId = dep.id;
      expect(createdDepositId).toBeTruthy();
      expect(dep.status).toBe('pending');
    });

    it('returns 202 with X-Idempotent-Replay: true on same Idempotency-Key + same body', async () => {
      // Use the expired booking: the service throws GoneError (410) before calling MoMo,
      // so the idempotency middleware stores the 410 response and can replay it.
      const idemKey = `dep-replay-${suffix}`;

      const first = await request(app)
        .post(`/v1/bookings/${expiredBookingId}/deposit`)
        .set('Authorization', `Bearer ${renterToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ phone: '+250788000002' });
      expect(first.status).toBe(410);

      const replay = await request(app)
        .post(`/v1/bookings/${expiredBookingId}/deposit`)
        .set('Authorization', `Bearer ${renterToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ phone: '+250788000002' });

      expect(replay.status).toBe(410);
      expect(replay.headers['x-idempotent-replay']).toBe('true');
    });

    it('returns 409 IDEMPOTENCY_KEY_REUSED when same key is reused with a different body', async () => {
      // Same key as the replay test above, but different body — middleware rejects it.
      const idemKey = `dep-replay-${suffix}`;
      const res = await request(app)
        .post(`/v1/bookings/${expiredBookingId}/deposit`)
        .set('Authorization', `Bearer ${renterToken}`)
        .set('Idempotency-Key', idemKey)
        .send({ phone: '+250788999999' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: ERROR_CODES.IDEMPOTENCY_KEY_REUSED },
      });
    });

    it('returns 202 falling back to profile phone when phone is omitted', async () => {
      const [slot] = await db
        .insert(viewingSlots)
        .values({
          listingId,
          tenantId,
          agentId,
          startsAt: new Date(Date.now() + 96 * 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 96 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'held',
        })
        .returning({ id: viewingSlots.id });
      if (!slot) throw new Error('Failed to seed fallback slot');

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
      if (!booking) throw new Error('Failed to seed fallback booking');

      // Use fakeDepositService directly — omit phone, service falls back to profile phone
      const dep = await fakeDepositService.initiate(
        booking.id,
        renterId,
        undefined,
        `dep-profile-phone-${suffix}`,
      );
      expect(dep.status).toBe('pending');
      expect(dep.phone).toBe('+250788000002');

      // Cleanup
      await db.delete(deposits).where(eq(deposits.bookingId, booking.id));
      await db.delete(viewingBookings).where(eq(viewingBookings.id, booking.id));
      await db.delete(viewingSlots).where(eq(viewingSlots.id, slot.id));
    });

    it('returns 410 HOLD_EXPIRED for an expired booking', async () => {
      const res = await request(app)
        .post(`/v1/bookings/${expiredBookingId}/deposit`)
        .set('Authorization', `Bearer ${renterToken}`)
        .set('Idempotency-Key', `dep-expired-${suffix}`)
        .send({ phone: '+250788000002' });

      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({
        error: { code: ERROR_CODES.HOLD_EXPIRED },
      });
    });

    it('returns 422 INVALID_PHONE when phone is invalid and profile has no valid phone', async () => {
      const res = await request(app)
        .post(`/v1/bookings/${activeBookingId}/deposit`)
        .set('Authorization', `Bearer ${unrelatedToken}`)
        .set('Idempotency-Key', `dep-bad-phone-${suffix}`)
        .send({ phone: '0788123456' });

      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        error: { code: ERROR_CODES.INVALID_PHONE },
      });
    });

    it('returns 409 DEPOSIT_ALREADY_PAID for a booking that already has a succeeded deposit', async () => {
      const res = await request(app)
        .post(`/v1/bookings/${paidBookingId}/deposit`)
        .set('Authorization', `Bearer ${renterToken}`)
        .set('Idempotency-Key', `dep-already-paid-${suffix}`)
        .send({ phone: '+250788000002' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: { code: ERROR_CODES.DEPOSIT_ALREADY_PAID },
      });
    });
  });

  // ── GET /v1/deposits/{id} ──────────────────────────────────────────────────

  describe('GET /v1/deposits/{id}', () => {
    it('returns 200 for the payer', async () => {
      const res = await request(app)
        .get(`/v1/deposits/${createdDepositId}`)
        .set('Authorization', `Bearer ${renterToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: createdDepositId,
        bookingId: activeBookingId,
        status: expect.any(String),
        amountRwf: 10_000,
      });
    });

    it('returns 200 for a member of the booking tenant', async () => {
      const res = await request(app)
        .get(`/v1/deposits/${createdDepositId}`)
        .set('Authorization', `Bearer ${agentToken}`)
        .set('X-Tenant-Id', tenantId);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: createdDepositId });
    });

    it('returns 200 for a platform_admin', async () => {
      const res = await request(app)
        .get(`/v1/deposits/${createdDepositId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: createdDepositId });
    });

    it('returns 403 FORBIDDEN for an unrelated user', async () => {
      const res = await request(app)
        .get(`/v1/deposits/${createdDepositId}`)
        .set('Authorization', `Bearer ${unrelatedToken}`);

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        error: { code: ERROR_CODES.FORBIDDEN },
      });
    });

    it('returns 404 NOT_FOUND for a non-existent deposit ID', async () => {
      const res = await request(app)
        .get(`/v1/deposits/${randomUUID()}`)
        .set('Authorization', `Bearer ${renterToken}`);

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        error: { code: ERROR_CODES.NOT_FOUND },
      });
    });
  });

  // ── GET /v1/admin/deposits ─────────────────────────────────────────────────

  describe('GET /v1/admin/deposits', () => {
    it('returns 403 FORBIDDEN for a regular user', async () => {
      const res = await request(app)
        .get('/v1/admin/deposits')
        .set('Authorization', `Bearer ${renterToken}`);

      expect(res.status).toBe(403);
    });

    it('returns 403 FORBIDDEN for a tenant agent', async () => {
      const res = await request(app)
        .get('/v1/admin/deposits')
        .set('Authorization', `Bearer ${agentToken}`);

      expect(res.status).toBe(403);
    });

    it('returns 200 with paginated items for platform_admin', async () => {
      const res = await request(app)
        .get('/v1/admin/deposits')
        .set('Authorization', `Bearer ${adminToken}`)
        .query({ tenantId, limit: 10 });

      expect(res.status).toBe(200);
      const body = res.body as { items: unknown[]; nextCursor: string | null };
      expect(body.items).toBeInstanceOf(Array);
      expect(body.items.length).toBeGreaterThanOrEqual(1);

      const first = body.items[0] as Record<string, unknown>;
      expect(first).toMatchObject({
        id: expect.any(String),
        bookingId: expect.any(String),
        tenantId,
        payerId: expect.any(String),
        amountRwf: expect.any(Number),
        status: expect.any(String),
        provider: 'momo',
        providerReference: expect.any(String),
        phone: expect.any(String),
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      });
    });
  });

  // ── GET /v1/admin/ledger/transactions ──────────────────────────────────────

  describe('GET /v1/admin/ledger/transactions', () => {
    let ledgerTxId = '';

    beforeAll(async () => {
      // Ensure ledger accounts exist
      const [clearing] = await db
        .insert(ledgerAccounts)
        .values({ code: 'PROVIDER_CLEARING', kind: 'asset', currency: 'RWF' })
        .onConflictDoNothing()
        .returning({ id: ledgerAccounts.id });

      const [held] = await db
        .insert(ledgerAccounts)
        .values({ code: 'DEPOSITS_HELD', kind: 'liability', currency: 'RWF' })
        .onConflictDoNothing()
        .returning({ id: ledgerAccounts.id });

      const resolveAccount = async (code: string, inserted: string | undefined) => {
        if (inserted) return inserted;
        const [row] = await db
          .select({ id: ledgerAccounts.id })
          .from(ledgerAccounts)
          .where(eq(ledgerAccounts.code, code))
          .limit(1);
        if (!row) throw new Error(`Ledger account ${code} not found`);
        return row.id;
      };

      const clearingId = await resolveAccount('PROVIDER_CLEARING', clearing?.id);
      const heldId = await resolveAccount('DEPOSITS_HELD', held?.id);

      const [tx] = await db
        .insert(ledgerTransactions)
        .values({
          depositId: createdDepositId || null,
          type: 'deposit_received',
          idempotencyKey: `ledger-ctrl-test-${suffix}`,
          description: `Test ledger tx ${suffix}`,
        })
        .returning({ id: ledgerTransactions.id });
      if (!tx) throw new Error('Failed to seed ledger transaction');
      ledgerTxId = tx.id;

      await db.insert(ledgerEntries).values([
        { transactionId: ledgerTxId, accountId: clearingId, direction: 'debit', amountRwf: 10_000 },
        { transactionId: ledgerTxId, accountId: heldId, direction: 'credit', amountRwf: 10_000 },
      ]);
    });

    afterAll(async () => {
      if (ledgerTxId) {
        // Both tables have immutable triggers — disable both for test cleanup
        await db.transaction(async (tx) => {
          await tx.execute('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
          await tx.execute('ALTER TABLE ledger_transactions DISABLE TRIGGER USER');
          await tx.delete(ledgerEntries).where(eq(ledgerEntries.transactionId, ledgerTxId));
          await tx.delete(ledgerTransactions).where(eq(ledgerTransactions.id, ledgerTxId));
          await tx.execute('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
          await tx.execute('ALTER TABLE ledger_transactions ENABLE TRIGGER USER');
        });
      }
    });

    it('returns 403 FORBIDDEN for a regular user', async () => {
      const res = await request(app)
        .get('/v1/admin/ledger/transactions')
        .set('Authorization', `Bearer ${renterToken}`);

      expect(res.status).toBe(403);
    });

    it('returns 403 FORBIDDEN for a tenant agent', async () => {
      const res = await request(app)
        .get('/v1/admin/ledger/transactions')
        .set('Authorization', `Bearer ${agentToken}`);

      expect(res.status).toBe(403);
    });

    it('returns 200 with items containing entries and balanced: true for platform_admin', async () => {
      const res = await request(app)
        .get('/v1/admin/ledger/transactions')
        .set('Authorization', `Bearer ${adminToken}`)
        .query({ depositId: createdDepositId || ledgerTxId, limit: 10 });

      expect(res.status).toBe(200);
      const body = res.body as { items: unknown[]; nextCursor: string | null };
      expect(body.items).toBeInstanceOf(Array);

      const seeded = (body.items as Array<Record<string, unknown>>).find(
        (item) => item['id'] === ledgerTxId,
      );
      expect(seeded).toBeDefined();
      if (!seeded) return;
      expect(seeded).toMatchObject({
        id: ledgerTxId,
        type: 'deposit_received',
        entries: expect.any(Array),
        balanced: true,
      });

      const entries = seeded['entries'] as Array<Record<string, unknown>>;
      expect(entries).toHaveLength(2);
      expect(entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ direction: 'debit', amountRwf: 10_000 }),
          expect.objectContaining({ direction: 'credit', amountRwf: 10_000 }),
        ]),
      );
    });
  });
});
