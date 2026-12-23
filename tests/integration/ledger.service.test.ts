import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../src/db/schema/ledger.js';
import { listings } from '../../src/db/schema/listings.js';
import { deposits } from '../../src/db/schema/payments.js';
import { viewingBookings, viewingSlots } from '../../src/db/schema/viewings.js';
import { LedgerService } from '../../src/modules/payments/ledger/ledger.service.js';
import { UnprocessableError } from '../../src/shared/errors/index.js';

describe('LedgerService Replay & Refund Cap (tests/integration/ledger.service.test.ts)', () => {
  const service = new LedgerService();
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let userId = '';
  let listingId = '';
  let slot1Id = '';
  let slot2Id = '';
  let booking1Id = '';
  let booking2Id = '';
  let deposit1Id = '';
  let deposit2Id = '';
  const createdTxIds: string[] = [];

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Ledger Agency ${suffix}`,
        slug: `ledger-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [user] = await db
      .insert(users)
      .values({
        email: `ledger-user-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Ledger Tester',
      })
      .returning({ id: users.id });
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: userId,
        title: `Ledger Listing ${suffix}`,
        description: 'Apartment in Kigali for ledger integration tests.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 500_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `ledger-fp-${suffix}`,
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
          agentId: userId,
          startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 24 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 10_000,
          status: 'booked',
        },
        {
          listingId,
          tenantId,
          agentId: userId,
          startsAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
          endsAt: new Date(Date.now() + 48 * 60 * 60 * 1000 + 30 * 60 * 1000),
          depositRwf: 15_000,
          status: 'booked',
        },
      ])
      .returning({ id: viewingSlots.id });
    if (!s1 || !s2) throw new Error('Failed to seed slots');
    slot1Id = s1.id;
    slot2Id = s2.id;

    const [b1, b2] = await db
      .insert(viewingBookings)
      .values([
        { slotId: slot1Id, listingId, tenantId, renterId: userId, status: 'confirmed' },
        { slotId: slot2Id, listingId, tenantId, renterId: userId, status: 'confirmed' },
      ])
      .returning({ id: viewingBookings.id });
    if (!b1 || !b2) throw new Error('Failed to seed bookings');
    booking1Id = b1.id;
    booking2Id = b2.id;

    const [d1, d2] = await db
      .insert(deposits)
      .values([
        {
          bookingId: booking1Id,
          payerId: userId,
          amountRwf: 10_000,
          status: 'succeeded',
          provider: 'momo',
          providerReference: randomUUID(),
          idempotencyKey: `dep-key-1-${suffix}`,
          phone: '+250788123456',
        },
        {
          bookingId: booking2Id,
          payerId: userId,
          amountRwf: 15_000,
          status: 'succeeded',
          provider: 'momo',
          providerReference: randomUUID(),
          idempotencyKey: `dep-key-2-${suffix}`,
          phone: '+250788123456',
        },
      ])
      .returning({ id: deposits.id });
    if (!d1 || !d2) throw new Error('Failed to seed deposits');
    deposit1Id = d1.id;
    deposit2Id = d2.id;
  });

  afterAll(async () => {
    if (createdTxIds.length > 0) {
      await db.transaction(async (tx) => {
        await tx.execute('ALTER TABLE ledger_entries DISABLE TRIGGER USER');
        await tx.execute('ALTER TABLE ledger_transactions DISABLE TRIGGER USER');
        await tx.delete(ledgerEntries).where(inArray(ledgerEntries.transactionId, createdTxIds));
        await tx.delete(ledgerTransactions).where(inArray(ledgerTransactions.id, createdTxIds));
        await tx.execute('ALTER TABLE ledger_entries ENABLE TRIGGER USER');
        await tx.execute('ALTER TABLE ledger_transactions ENABLE TRIGGER USER');
      });
    }
    if (tenantId) {
      await db.delete(ledgerAccounts).where(eq(ledgerAccounts.code, `AGENCY_PAYABLE:${tenantId}`));
    }
    if (deposit1Id && deposit2Id) {
      await db.delete(deposits).where(inArray(deposits.id, [deposit1Id, deposit2Id]));
    }
    if (booking1Id && booking2Id) {
      await db.delete(viewingBookings).where(inArray(viewingBookings.id, [booking1Id, booking2Id]));
    }
    if (slot1Id && slot2Id) {
      await db.delete(viewingSlots).where(inArray(viewingSlots.id, [slot1Id, slot2Id]));
    }
    if (listingId) await db.delete(listings).where(eq(listings.id, listingId));
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (userId) await db.delete(users).where(eq(users.id, userId));
  });

  it('posts deposit_received and refund idempotently (replay does nothing the second time) and blocks refund > held', async () => {
    // 1. First postDepositReceived -> created: true
    const firstReceipt = await db.transaction((tx) =>
      service.postDepositReceived(tx, { depositId: deposit1Id, amountRwf: 10_000 }),
    );
    expect(firstReceipt.created).toBe(true);
    createdTxIds.push(firstReceipt.transaction.id);

    // 2. Replay postDepositReceived -> created: false, same transaction ID, still 2 entries
    const replayReceipt = await db.transaction((tx) =>
      service.postDepositReceived(tx, { depositId: deposit1Id, amountRwf: 10_000 }),
    );
    expect(replayReceipt.created).toBe(false);
    expect(replayReceipt.transaction.id).toBe(firstReceipt.transaction.id);

    const receiptEntries = await db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.transactionId, firstReceipt.transaction.id));
    expect(receiptEntries).toHaveLength(2);

    // 3. Refund exceeding held amount (12,000 > 10,000) -> rejected with UnprocessableError
    await expect(
      db.transaction((tx) => service.postRefund(tx, { depositId: deposit1Id, amountRwf: 12_000 })),
    ).rejects.toBeInstanceOf(UnprocessableError);

    // 4. Valid refund of 10,000 -> created: true; replay -> created: false
    const firstRefund = await db.transaction((tx) =>
      service.postRefund(tx, { depositId: deposit1Id, amountRwf: 10_000 }),
    );
    expect(firstRefund.created).toBe(true);
    createdTxIds.push(firstRefund.transaction.id);

    const replayRefund = await db.transaction((tx) =>
      service.postRefund(tx, { depositId: deposit1Id, amountRwf: 10_000 }),
    );
    expect(replayRefund.created).toBe(false);
    expect(replayRefund.transaction.id).toBe(firstRefund.transaction.id);
  });

  it('posts forfeit idempotently with agency payable and platform revenue fee split', async () => {
    const receipt = await db.transaction((tx) =>
      service.postDepositReceived(tx, { depositId: deposit2Id, amountRwf: 15_000 }),
    );
    createdTxIds.push(receipt.transaction.id);

    const firstForfeit = await db.transaction((tx) =>
      service.postForfeit(tx, {
        depositId: deposit2Id,
        tenantId,
        amountRwf: 15_000,
        feeRwf: 1_500,
      }),
    );
    expect(firstForfeit.created).toBe(true);
    createdTxIds.push(firstForfeit.transaction.id);

    const replayForfeit = await db.transaction((tx) =>
      service.postForfeit(tx, {
        depositId: deposit2Id,
        tenantId,
        amountRwf: 15_000,
        feeRwf: 1_500,
      }),
    );
    expect(replayForfeit.created).toBe(false);
    expect(replayForfeit.transaction.id).toBe(firstForfeit.transaction.id);

    const forfeitEntries = await db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.transactionId, firstForfeit.transaction.id));
    expect(forfeitEntries).toHaveLength(3);
  });
});
