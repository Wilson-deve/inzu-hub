import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../src/db/schema/ledger.js';
import { listings } from '../../src/db/schema/listings.js';
import { outboxEvents } from '../../src/db/schema/outbox.js';
import { deposits } from '../../src/db/schema/payments.js';
import { auditLog } from '../../src/db/schema/audit.js';
import {
  bookingStatusHistory,
  viewingBookings,
  viewingSlots,
} from '../../src/db/schema/viewings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { agencyPayableAccountCode } from '../../src/modules/payments/ledger/ledger.domain.js';
import { createTestApp } from '../setup.js';

describe('Booking Lifecycle (VWG-06/07/08 integration)', () => {
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';

  let renterToken = '';
  let agentToken = '';

  const createdSlotIds: string[] = [];
  const createdBookingIds: string[] = [];
  const createdDepositIds: string[] = [];
  let seedCallCount = 0;

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Lifecycle Agency ${suffix}`,
        slug: `lifecycle-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        { email: `lc-agent-${suffix}@inzuhub.rw`, passwordHash: 'h', fullName: 'LC Agent' },
        { email: `lc-renter-${suffix}@inzuhub.rw`, passwordHash: 'h', fullName: 'LC Renter' },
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
        title: `Lifecycle Villa ${suffix}`,
        description: 'Kigali villa for booking lifecycle integration tests.',
        listingType: 'rent',
        propertyType: 'house',
        priceRwf: 900_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `lc-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;

    renterToken = await tokenService.signAccessToken({ id: renterId, systemRole: 'user' });
    agentToken = await tokenService.signAccessToken({ id: agentId, systemRole: 'user' });
  });

  afterAll(async () => {
    // ledger_accounts are created per-tenant by LedgerService; delete before tenant
    await db.transaction(async (tx) => {
      await tx.execute('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
      await tx.execute('ALTER TABLE ledger_transactions DISABLE TRIGGER USER');
      if (createdDepositIds.length > 0) {
        const txs = await tx
          .select({ id: ledgerTransactions.id })
          .from(ledgerTransactions)
          .where(inArray(ledgerTransactions.depositId, createdDepositIds));
        const txIds = txs.map((t) => t.id);
        if (txIds.length > 0) {
          await tx.delete(ledgerEntries).where(inArray(ledgerEntries.transactionId, txIds));
          await tx.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, txIds));
        }
      }
      await tx.execute('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
      await tx.execute('ALTER TABLE ledger_transactions ENABLE TRIGGER USER');
    });
    if (createdDepositIds.length > 0) {
      await db.delete(deposits).where(inArray(deposits.id, createdDepositIds));
    }
    if (createdBookingIds.length > 0) {
      await db.delete(outboxEvents).where(inArray(outboxEvents.aggregateId, createdBookingIds));
      await db
        .delete(bookingStatusHistory)
        .where(inArray(bookingStatusHistory.bookingId, createdBookingIds));
      await db.delete(viewingBookings).where(inArray(viewingBookings.id, createdBookingIds));
    }
    if (createdSlotIds.length > 0) {
      await db.delete(viewingSlots).where(inArray(viewingSlots.id, createdSlotIds));
    }
    if (listingId) await db.delete(listings).where(eq(listings.id, listingId));
    // delete ledger_accounts scoped to this tenant before deleting the tenant
    if (tenantId) {
      await db.delete(ledgerAccounts).where(eq(ledgerAccounts.tenantId, tenantId));
      await db.delete(tenantMembers).where(eq(tenantMembers.tenantId, tenantId));
      await db.delete(tenants).where(eq(tenants.id, tenantId));
    }
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  // ─── helpers ────────────────────────────────────────────────────────────────

  /** Seeds a confirmed booking with a succeeded deposit and returns IDs. */
  async function seedConfirmedBooking(slotStartsAt: Date) {
    // Offset each slot by 1h per call so the agent exclusion constraint is never violated
    const offsetMs = seedCallCount * 60 * 60 * 1000;
    seedCallCount += 1;
    const adjustedStart = new Date(slotStartsAt.getTime() + offsetMs);
    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId,
        tenantId,
        agentId,
        startsAt: adjustedStart,
        endsAt: new Date(adjustedStart.getTime() + 30 * 60 * 1000),
        depositRwf: 10_000,
        status: 'booked',
      })
      .returning({ id: viewingSlots.id });
    if (!slot) throw new Error('Failed to seed slot');
    createdSlotIds.push(slot.id);

    const [booking] = await db
      .insert(viewingBookings)
      .values({
        slotId: slot.id,
        listingId,
        tenantId,
        renterId,
        status: 'confirmed',
      })
      .returning({ id: viewingBookings.id });
    if (!booking) throw new Error('Failed to seed booking');
    createdBookingIds.push(booking.id);

    // Seed a succeeded deposit + DEPOSITS_HELD ledger entry so cancel/complete/no-show
    // can post refund/forfeit entries against it.
    const providerReference = randomUUID();
    const [deposit] = await db
      .insert(deposits)
      .values({
        bookingId: booking.id,
        payerId: renterId,
        amountRwf: 10_000,
        status: 'succeeded',
        provider: 'momo',
        providerReference,
        idempotencyKey: `lc-dep-${randomUUID()}`,
        phone: '+250788123456',
      })
      .returning();
    if (!deposit) throw new Error('Failed to seed deposit');
    createdDepositIds.push(deposit.id);

    // Ensure DEPOSITS_HELD account exists and post the initial deposit_received ledger tx
    // so postRefund / postForfeit have a non-zero held balance to draw from.
    const { LedgerService } = await import('../../src/modules/payments/ledger/ledger.service.js');
    const ledgerSvc = new LedgerService();
    await db.transaction(async (tx) => {
      await ledgerSvc.postDepositReceived(tx, {
        depositId: deposit.id,
        amountRwf: 10_000,
        description: 'Test seed: deposit received',
      });
    });

    return { slotId: slot.id, bookingId: booking.id, depositId: deposit.id };
  }

  async function getLedgerEntries(depositId: string) {
    const txs = await db
      .select({ id: ledgerTransactions.id })
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.depositId, depositId));
    if (txs.length === 0) return [];
    const txIds = txs.map((t) => t.id);
    return db
      .select({
        direction: ledgerEntries.direction,
        amountRwf: ledgerEntries.amountRwf,
        code: ledgerAccounts.code,
        type: ledgerTransactions.type,
      })
      .from(ledgerEntries)
      .innerJoin(ledgerAccounts, eq(ledgerEntries.accountId, ledgerAccounts.id))
      .innerJoin(ledgerTransactions, eq(ledgerEntries.transactionId, ledgerTransactions.id))
      .where(inArray(ledgerEntries.transactionId, txIds));
  }

  // ─── test 1: renter cancels >= 24h before start → refund ────────────────────

  it('renter cancels >= 24h before start: 200 refund, deposit refunded, refund ledger entries, slot reopened, audit + outbox written', async () => {
    const app = await createTestApp();
    const startsAt = new Date(Date.now() + 48 * 60 * 60 * 1000); // +48h
    const { slotId, bookingId, depositId } = await seedConfirmedBooking(startsAt);

    const res = await request(app)
      .post(`/v1/bookings/${bookingId}/cancel`)
      .set('Authorization', `Bearer ${renterToken}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'cancelled',
      refund: { decision: 'refund', amountRwf: 10_000 },
    });

    // deposit → refunded
    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    expect(dep?.status).toBe('refunded');

    // slot → reopened
    const [slot] = await db.select().from(viewingSlots).where(eq(viewingSlots.id, slotId));
    expect(slot?.status).toBe('open');

    // refund ledger entries: DEBIT DEPOSITS_HELD, CREDIT REFUNDS_PAYABLE
    const entries = await getLedgerEntries(depositId);
    const refundEntries = entries.filter((e) => e.type === 'refund');
    expect(refundEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DEPOSITS_HELD', direction: 'debit', amountRwf: 10_000 }),
        expect.objectContaining({
          code: 'REFUNDS_PAYABLE',
          direction: 'credit',
          amountRwf: 10_000,
        }),
      ]),
    );

    // audit log written
    const auditRows = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityId, bookingId), eq(auditLog.action, 'booking.cancelled')));
    expect(auditRows.length).toBeGreaterThanOrEqual(1);

    // outbox written
    const [outbox] = await db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.aggregateId, bookingId),
          eq(outboxEvents.eventType, 'booking.cancelled'),
        ),
      );
    expect(outbox).toBeDefined();
    expect(outbox?.payload).toMatchObject({ decision: 'refund' });
  });

  // ─── test 2: renter cancels < 24h before start → forfeit ────────────────────

  it('renter cancels < 24h before start: 200 forfeit, deposit forfeited, forfeit ledger entries written', async () => {
    const app = await createTestApp();
    const startsAt = new Date(Date.now() + 2 * 60 * 60 * 1000); // +2h (< 24h)
    const { bookingId, depositId } = await seedConfirmedBooking(startsAt);

    const res = await request(app)
      .post(`/v1/bookings/${bookingId}/cancel`)
      .set('Authorization', `Bearer ${renterToken}`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'cancelled',
      refund: { decision: 'forfeit', amountRwf: 10_000 },
    });

    // deposit → forfeited
    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    expect(dep?.status).toBe('forfeited');

    // forfeit ledger entries: DEBIT DEPOSITS_HELD, CREDIT AGENCY_PAYABLE:{tenantId}
    const entries = await getLedgerEntries(depositId);
    const forfeitEntries = entries.filter((e) => e.type === 'forfeit');
    expect(forfeitEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DEPOSITS_HELD', direction: 'debit', amountRwf: 10_000 }),
        expect.objectContaining({
          code: agencyPayableAccountCode(tenantId),
          direction: 'credit',
          amountRwf: 10_000,
        }),
      ]),
    );
  });

  // ─── test 3: agent cancels < 24h → requires reason, always refund ───────────

  it('agent cancels < 24h: 400 if reason omitted, 200 refund when reason provided', async () => {
    const app = await createTestApp();
    const startsAt = new Date(Date.now() + 2 * 60 * 60 * 1000); // +2h
    const { bookingId, depositId } = await seedConfirmedBooking(startsAt);

    // Missing reason → 400
    const badRes = await request(app)
      .post(`/v1/bookings/${bookingId}/cancel`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({});
    expect(badRes.status).toBe(400);

    // With reason → 200 refund (agent always refunds regardless of timing)
    const res = await request(app)
      .post(`/v1/bookings/${bookingId}/cancel`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send({ reason: 'Property under maintenance' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'cancelled',
      refund: { decision: 'refund', amountRwf: 10_000 },
    });

    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    expect(dep?.status).toBe('refunded');
  });

  // ─── test 4: complete → 409 TOO_EARLY before start, 200 after ───────────────

  it('complete: 409 TOO_EARLY before slotStartsAt, 200 completed + deposit refunded after', async () => {
    const app = await createTestApp();
    // Slot starts in the future → complete should be TOO_EARLY
    const startsAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const { bookingId, depositId } = await seedConfirmedBooking(startsAt);

    const earlyRes = await request(app)
      .post(`/v1/bookings/${bookingId}/complete`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send();
    expect(earlyRes.status).toBe(409);
    expect(earlyRes.body).toMatchObject({ error: { code: 'TOO_EARLY' } });

    // Move THIS slot to the past (far enough back to not overlap any other slot)
    const pastStart = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000); // 5 days ago
    await db
      .update(viewingSlots)
      .set({ startsAt: pastStart, endsAt: new Date(pastStart.getTime() + 30 * 60 * 1000) })
      .where(
        eq(
          viewingSlots.id,
          (
            await db
              .select({ slotId: viewingBookings.slotId })
              .from(viewingBookings)
              .where(eq(viewingBookings.id, bookingId))
              .limit(1)
          ).at(0)?.slotId ?? '',
        ),
      );

    const res = await request(app)
      .post(`/v1/bookings/${bookingId}/complete`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'completed' });

    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    expect(dep?.status).toBe('refunded');

    const entries = await getLedgerEntries(depositId);
    const refundEntries = entries.filter((e) => e.type === 'refund');
    expect(refundEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DEPOSITS_HELD', direction: 'debit', amountRwf: 10_000 }),
        expect.objectContaining({
          code: 'REFUNDS_PAYABLE',
          direction: 'credit',
          amountRwf: 10_000,
        }),
      ]),
    );

    const [outbox] = await db
      .select()
      .from(outboxEvents)
      .where(
        and(
          eq(outboxEvents.aggregateId, bookingId),
          eq(outboxEvents.eventType, 'booking.completed'),
        ),
      );
    expect(outbox).toBeDefined();
  });

  // ─── test 5: no-show → 409 TOO_EARLY at +10min, 200 at +16min ──────────────

  it('no-show: 409 TOO_EARLY at slotStartsAt+10min, 200 no_show at slotStartsAt+16min, deposit forfeited', async () => {
    const app = await createTestApp();
    const { bookingId, depositId, slotId } = await seedConfirmedBooking(
      new Date(Date.now() + 2 * 60 * 60 * 1000),
    );

    // startsAt = now - 10min → only 10 min elapsed, < 15 min grace → TOO_EARLY
    // Use 1-second duration to minimise overlap risk with other slots.
    const start10 = new Date(Date.now() - 10 * 60 * 1000);
    await db
      .update(viewingSlots)
      .set({ startsAt: start10, endsAt: new Date(start10.getTime() + 1000) })
      .where(eq(viewingSlots.id, slotId));

    const earlyRes = await request(app)
      .post(`/v1/bookings/${bookingId}/no-show`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send();
    expect(earlyRes.status).toBe(409);
    expect(earlyRes.body).toMatchObject({ error: { code: 'TOO_EARLY' } });

    // startsAt = now - 16min → 16 min elapsed, >= 15 min grace → allowed
    const start16 = new Date(Date.now() - 16 * 60 * 1000);
    await db
      .update(viewingSlots)
      .set({ startsAt: start16, endsAt: new Date(start16.getTime() + 1000) })
      .where(eq(viewingSlots.id, slotId));

    const res = await request(app)
      .post(`/v1/bookings/${bookingId}/no-show`)
      .set('Authorization', `Bearer ${agentToken}`)
      .send();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'no_show' });

    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    expect(dep?.status).toBe('forfeited');

    const entries = await getLedgerEntries(depositId);
    const forfeitEntries = entries.filter((e) => e.type === 'forfeit');
    expect(forfeitEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DEPOSITS_HELD', direction: 'debit', amountRwf: 10_000 }),
        expect.objectContaining({
          code: agencyPayableAccountCode(tenantId),
          direction: 'credit',
          amountRwf: 10_000,
        }),
      ]),
    );

    const [outbox] = await db
      .select()
      .from(outboxEvents)
      .where(
        and(eq(outboxEvents.aggregateId, bookingId), eq(outboxEvents.eventType, 'booking.no_show')),
      );
    expect(outbox).toBeDefined();
  });
});
