import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { ledgerEntries, ledgerTransactions } from '../../src/db/schema/ledger.js';
import { listings } from '../../src/db/schema/listings.js';
import { outboxEvents } from '../../src/db/schema/outbox.js';
import { deposits, webhookEvents } from '../../src/db/schema/payments.js';
import {
  bookingStatusHistory,
  viewingBookings,
  viewingSlots,
} from '../../src/db/schema/viewings.js';
import {
  ReconcileDepositsJob,
  type ReconcileAlertPayload,
} from '../../src/modules/payments/jobs/reconcile.job.js';
import { LedgerService } from '../../src/modules/payments/ledger/ledger.service.js';
import { DepositRepository } from '../../src/modules/payments/repositories/deposit.repository.js';
import { PaymentProcessorService } from '../../src/modules/payments/services/payment-processor.service.js';
import { BookingRepository } from '../../src/modules/viewings/repositories/booking.repository.js';
import type { MomoClient } from '../../src/shared/integrations/momo.client.js';

describe('ReconcileDepositsJob (PAY-05 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  const fixedNow = new Date('2027-06-15T12:00:00.000Z');

  let tenantId = '';
  let userId = '';
  let listingId = '';
  const createdDepositIds: string[] = [];
  const createdBookingIds: string[] = [];
  const createdSlotIds: string[] = [];
  const createdEventKeys: string[] = [];

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Reconcile Agency ${suffix}`,
        slug: `reconcile-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [user] = await db
      .insert(users)
      .values({
        email: `rec-user-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Reconcile Tester',
      })
      .returning({ id: users.id });
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: userId,
        title: `Reconcile Listing ${suffix}`,
        description: 'Kigali apartment used for deposit reconciliation tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 650_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `rec-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;
  });

  afterAll(async () => {
    if (createdDepositIds.length > 0) {
      const txs = await db
        .select({ id: ledgerTransactions.id })
        .from(ledgerTransactions)
        .where(inArray(ledgerTransactions.depositId, createdDepositIds));
      const txIds = txs.map((t) => t.id);

      if (txIds.length > 0) {
        await db.transaction(async (tx) => {
          await tx.execute('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
          await tx.execute('ALTER TABLE ledger_transactions DISABLE TRIGGER USER');
          await tx.delete(ledgerEntries).where(inArray(ledgerEntries.transactionId, txIds));
          await tx.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, txIds));
          await tx.execute('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
          await tx.execute('ALTER TABLE ledger_transactions ENABLE TRIGGER USER');
        });
      }
      await db.delete(deposits).where(inArray(deposits.id, createdDepositIds));
    }

    if (createdEventKeys.length > 0) {
      await db.delete(webhookEvents).where(inArray(webhookEvents.eventKey, createdEventKeys));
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
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (userId) await db.delete(users).where(eq(users.id, userId));
  });

  let seedCallCount = 0;

  async function seedPendingDeposit(ageMinutes: number) {
    const offsetMs = seedCallCount * 60 * 60 * 1000;
    seedCallCount += 1;
    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId,
        tenantId,
        agentId: userId,
        startsAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000 + offsetMs),
        endsAt: new Date(fixedNow.getTime() + 24 * 60 * 60 * 1000 + offsetMs + 30 * 60 * 1000),
        depositRwf: 10_000,
        status: 'held',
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
        renterId: userId,
        status: 'held',
        holdExpiresAt: new Date(fixedNow.getTime() + 10 * 60 * 1000),
      })
      .returning({ id: viewingBookings.id });
    if (!booking) throw new Error('Failed to seed booking');
    createdBookingIds.push(booking.id);

    const providerReference = randomUUID();
    const createdAt = new Date(fixedNow.getTime() - ageMinutes * 60 * 1000);

    const [dep] = await db
      .insert(deposits)
      .values({
        bookingId: booking.id,
        payerId: userId,
        amountRwf: 10_000,
        status: 'pending',
        provider: 'momo',
        providerReference,
        idempotencyKey: `rec-idem-${randomUUID()}`,
        phone: '+250788123456',
        createdAt,
        updatedAt: createdAt,
      })
      .returning();
    if (!dep) throw new Error('Failed to seed deposit');
    createdDepositIds.push(dep.id);

    return { bookingId: booking.id, depositId: dep.id, providerReference };
  }

  it('resolves deposits pending > 10m via PaymentProcessor, skips < 10m, and alerts when stuck > 1h', async () => {
    const recent = await seedPendingDeposit(5); // 5m old -> skipped
    const stuck15m = await seedPendingDeposit(15); // 15m old -> provider says SUCCESSFUL -> resolved
    const stuck75m = await seedPendingDeposit(75); // 75m old -> provider still PENDING -> alert raised

    createdEventKeys.push(`${stuck15m.providerReference}:SUCCESSFUL`);

    const fakeMomo: Pick<MomoClient, 'getRequestToPayStatus'> = {
      async getRequestToPayStatus(referenceId: string) {
        if (referenceId === stuck15m.providerReference) {
          return { referenceId, status: 'SUCCESSFUL' };
        }
        return { referenceId, status: 'PENDING' };
      },
    };

    const processor = new PaymentProcessorService(
      new DepositRepository(),
      new BookingRepository(),
      new LedgerService(),
      fakeMomo,
    );

    const raisedAlerts: ReconcileAlertPayload[] = [];
    const job = new ReconcileDepositsJob(
      processor,
      fakeMomo,
      () => fixedNow,
      (alert) => {
        raisedAlerts.push(alert);
      },
    );

    const result = await job.run();

    expect(result.resolved).toBeGreaterThanOrEqual(1);
    expect(raisedAlerts.some((a) => a.depositId === stuck75m.depositId)).toBe(true);

    // 1. 15m deposit succeeded & booking confirmed automatically
    const [dbStuck15] = await db.select().from(deposits).where(eq(deposits.id, stuck15m.depositId));
    expect(dbStuck15?.status).toBe('succeeded');

    const [dbBooking15] = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.id, stuck15m.bookingId));
    expect(dbBooking15?.status).toBe('confirmed');

    // 2. 5m deposit untouched
    const [dbRecent] = await db.select().from(deposits).where(eq(deposits.id, recent.depositId));
    expect(dbRecent?.status).toBe('pending');
  });
});
