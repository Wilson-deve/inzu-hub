import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { ledgerAccounts, ledgerEntries, ledgerTransactions } from '../../src/db/schema/ledger.js';
import { listings } from '../../src/db/schema/listings.js';
import { outboxEvents } from '../../src/db/schema/outbox.js';
import { deposits, webhookEvents } from '../../src/db/schema/payments.js';
import {
  bookingStatusHistory,
  viewingBookings,
  viewingSlots,
} from '../../src/db/schema/viewings.js';
import { LedgerService } from '../../src/modules/payments/ledger/ledger.service.js';
import { DepositRepository } from '../../src/modules/payments/repositories/deposit.repository.js';
import { DepositService } from '../../src/modules/payments/services/deposit.service.js';
import { PaymentProcessorService } from '../../src/modules/payments/services/payment-processor.service.js';
import { BookingRepository } from '../../src/modules/viewings/repositories/booking.repository.js';
import { MomoClient } from '../../src/shared/integrations/momo.client.js';

describe('End-to-End Payment & Webhook Processor Flow (tests/integration/payment-flow.test.ts)', () => {
  const suffix = randomUUID().slice(0, 8);
  let server: Server;
  let momoBaseUrl = '';

  const providerStatuses = new Map<string, { status: string; reason?: string }>();

  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let listingId = '';
  const createdDepositIds: string[] = [];
  const createdBookingIds: string[] = [];
  const createdSlotIds: string[] = [];
  const createdWebhookIds: string[] = [];

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '';

      if (req.method === 'POST' && url === '/collection/token/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'flow-token', expires_in: 3600 }));
        return;
      }

      if (req.method === 'POST' && url === '/collection/v1_0/requesttopay') {
        res.writeHead(202);
        res.end();
        return;
      }

      if (req.method === 'GET' && url.startsWith('/collection/v1_0/requesttopay/')) {
        const ref = decodeURIComponent(url.split('/').pop() ?? '');
        const mock = providerStatuses.get(ref) ?? { status: 'PENDING' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mock));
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
        name: `Pay Flow Agency ${suffix}`,
        slug: `pay-flow-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        { email: `flow-agent-${suffix}@inzuhub.rw`, passwordHash: 'h', fullName: 'Flow Agent' },
        { email: `flow-renter-${suffix}@inzuhub.rw`, passwordHash: 'h', fullName: 'Flow Renter' },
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
        title: `Pay Flow Villa ${suffix}`,
        description: 'Kigali villa used for full payment and webhook integration tests.',
        listingType: 'rent',
        propertyType: 'house',
        priceRwf: 900_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'published',
        fingerprint: `flow-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed listing');
    listingId = listing.id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );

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

    if (createdWebhookIds.length > 0) {
      await db.delete(webhookEvents).where(inArray(webhookEvents.id, createdWebhookIds));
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
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  let seedCallCount = 0;

  async function seedHeldBooking(status: 'held' | 'expired' = 'held') {
    // Offset each call by 1 hour so slots never overlap on the agent exclusion constraint
    const offsetMs = seedCallCount * 60 * 60 * 1000;
    seedCallCount += 1;
    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId,
        tenantId,
        agentId,
        startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000 + offsetMs),
        endsAt: new Date(Date.now() + 24 * 60 * 60 * 1000 + offsetMs + 30 * 60 * 1000),
        depositRwf: 10_000,
        status: status === 'held' ? 'held' : 'open',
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
        status,
        holdExpiresAt:
          status === 'held' ? new Date(Date.now() + 10 * 60 * 1000) : new Date(Date.now() - 60_000),
      })
      .returning({ id: viewingBookings.id });
    if (!booking) throw new Error('Failed to seed booking');
    createdBookingIds.push(booking.id);

    return { slotId: slot.id, bookingId: booking.id };
  }

  it('confirms booking, posts balanced DEPOSITS_HELD ledger entries, and writes outbox on verified SUCCESSFUL payment', async () => {
    const fakeMomo = new MomoClient({ baseUrl: momoBaseUrl, timeoutMs: 2_000 });
    const depositSvc = new DepositService(new DepositRepository(), fakeMomo);
    const processor = new PaymentProcessorService(
      new DepositRepository(),
      new BookingRepository(),
      new LedgerService(),
      fakeMomo,
    );

    const { bookingId } = await seedHeldBooking('held');
    const deposit = await depositSvc.initiate(
      bookingId,
      renterId,
      '+250788123456',
      `flow-ok-${suffix}`,
    );
    createdDepositIds.push(deposit.id);

    // Authoritative MoMo status is SUCCESSFUL
    providerStatuses.set(deposit.providerReference, { status: 'SUCCESSFUL' });

    const [event] = await db
      .insert(webhookEvents)
      .values({
        provider: 'momo',
        eventKey: `${deposit.providerReference}:SUCCESSFUL`,
        payload: { referenceId: deposit.providerReference, status: 'SUCCESSFUL' },
        status: 'received',
      })
      .returning({ id: webhookEvents.id });
    if (!event) throw new Error('Failed to insert webhook event');
    createdWebhookIds.push(event.id);

    const result = await processor.process(event.id);
    expect(result.outcome).toBe('confirmed');

    // 1. Deposit is succeeded
    const [dbDeposit] = await db.select().from(deposits).where(eq(deposits.id, deposit.id));
    expect(dbDeposit?.status).toBe('succeeded');

    // 2. Booking transitioned held -> confirmed with history entry
    const [dbBooking] = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.id, bookingId));
    expect(dbBooking?.status).toBe('confirmed');

    // 3. Double-entry ledger posted (`PROVIDER_CLEARING` debit, `DEPOSITS_HELD` credit)
    const [ledgerTx] = await db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.depositId, deposit.id));
    expect(ledgerTx?.type).toBe('deposit_received');

    const entries = await db
      .select({
        direction: ledgerEntries.direction,
        amountRwf: ledgerEntries.amountRwf,
        code: ledgerAccounts.code,
      })
      .from(ledgerEntries)
      .innerJoin(ledgerAccounts, eq(ledgerEntries.accountId, ledgerAccounts.id))
      .where(eq(ledgerEntries.transactionId, ledgerTx?.id ?? ''));

    expect(entries).toEqual(
      expect.arrayContaining([
        { code: 'PROVIDER_CLEARING', direction: 'debit', amountRwf: 10_000 },
        { code: 'DEPOSITS_HELD', direction: 'credit', amountRwf: 10_000 },
      ]),
    );

    // 4. Outbox `booking.confirmed` written & webhook event marked `processed`
    const [outboxRow] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, bookingId));
    expect(outboxRow?.eventType).toBe('booking.confirmed');

    const [processedEvent] = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.id, event.id));
    expect(processedEvent?.status).toBe('processed');
  });

  it('trusts MoMo getRequestToPayStatus over a spoofed SUCCESSFUL webhook when provider says FAILED', async () => {
    const fakeMomo = new MomoClient({ baseUrl: momoBaseUrl, timeoutMs: 2_000 });
    const depositSvc = new DepositService(new DepositRepository(), fakeMomo);
    const processor = new PaymentProcessorService(
      new DepositRepository(),
      new BookingRepository(),
      new LedgerService(),
      fakeMomo,
    );

    const { bookingId } = await seedHeldBooking('held');
    const deposit = await depositSvc.initiate(
      bookingId,
      renterId,
      '+250788123456',
      `flow-spoof-${suffix}`,
    );
    createdDepositIds.push(deposit.id);

    // Spoofed callback claims SUCCESSFUL, but real MoMo status check returns FAILED
    providerStatuses.set(deposit.providerReference, {
      status: 'FAILED',
      reason: 'INSUFFICIENT_FUNDS',
    });

    const [event] = await db
      .insert(webhookEvents)
      .values({
        provider: 'momo',
        eventKey: `${deposit.providerReference}:SPOOFED`,
        payload: { referenceId: deposit.providerReference, status: 'SUCCESSFUL' },
        status: 'received',
      })
      .returning({ id: webhookEvents.id });
    if (!event) throw new Error('Failed to insert webhook event');
    createdWebhookIds.push(event.id);

    const result = await processor.process(event.id);
    expect(result.outcome).toBe('failed');

    const [dbDeposit] = await db.select().from(deposits).where(eq(deposits.id, deposit.id));
    expect(dbDeposit?.status).toBe('failed');

    // Booking was NOT confirmed
    const [dbBooking] = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.id, bookingId));
    expect(dbBooking?.status).toBe('held');

    // Zero ledger transactions created
    const txs = await db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.depositId, deposit.id));
    expect(txs).toHaveLength(0);
  });

  it('keeps money in DEPOSITS_HELD and marks booking for refund on late payment success after hold expired', async () => {
    const fakeMomo = new MomoClient({ baseUrl: momoBaseUrl, timeoutMs: 2_000 });
    const processor = new PaymentProcessorService(
      new DepositRepository(),
      new BookingRepository(),
      new LedgerService(),
      fakeMomo,
    );

    const { bookingId } = await seedHeldBooking('expired');
    const providerReference = randomUUID();

    const [deposit] = await db
      .insert(deposits)
      .values({
        bookingId,
        payerId: renterId,
        amountRwf: 10_000,
        status: 'pending',
        provider: 'momo',
        providerReference,
        idempotencyKey: `flow-late-${suffix}`,
        phone: '+250788123456',
      })
      .returning();
    if (!deposit) throw new Error('Failed to seed pending deposit');
    createdDepositIds.push(deposit.id);

    providerStatuses.set(providerReference, { status: 'SUCCESSFUL' });

    const [event] = await db
      .insert(webhookEvents)
      .values({
        provider: 'momo',
        eventKey: `${providerReference}:SUCCESSFUL`,
        payload: { referenceId: providerReference, status: 'SUCCESSFUL' },
        status: 'received',
      })
      .returning({ id: webhookEvents.id });
    if (!event) throw new Error('Failed to insert webhook event');
    createdWebhookIds.push(event.id);

    const result = await processor.process(event.id);
    expect(result.outcome).toBe('late_success_marked_for_refund');

    // Money posted into DEPOSITS_HELD
    const [ledgerTx] = await db
      .select()
      .from(ledgerTransactions)
      .where(eq(ledgerTransactions.depositId, deposit.id));
    expect(ledgerTx?.type).toBe('deposit_received');

    // Booking stays expired (NOT confirmed) and is marked for refund
    const [dbBooking] = await db
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.id, bookingId));
    expect(dbBooking?.status).toBe('expired');
    expect(dbBooking?.cancelReason).toContain('marked for refund');

    const [outboxRow] = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, bookingId));
    expect(outboxRow?.payload).toMatchObject({ refundRequired: true });
  });
});
