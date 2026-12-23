import { eq } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { deposits, webhookEvents } from '../../../db/schema/payments.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import { enqueueOutbox } from '../../../shared/events/outbox.js';
import { MomoClient, momoClient } from '../../../shared/integrations/momo.client.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';
import { BookingRepository } from '../../viewings/repositories/booking.repository.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { DepositRepository } from '../repositories/deposit.repository.js';

export interface ProcessWebhookResult {
  webhookEventId: string;
  outcome: 'confirmed' | 'late_success_marked_for_refund' | 'failed' | 'already_processed';
}

function extractReferenceFromPayload(payload: Record<string, unknown>): string | null {
  if (typeof payload.referenceId === 'string' && payload.referenceId.trim().length > 0) {
    return payload.referenceId.trim();
  }
  if (typeof payload.externalId === 'string' && payload.externalId.trim().length > 0) {
    return payload.externalId.trim();
  }
  return null;
}

export class PaymentProcessorService {
  constructor(
    private readonly depositRepo: DepositRepository = new DepositRepository(),
    private readonly bookingRepo: BookingRepository = new BookingRepository(),
    private readonly ledgerSvc: LedgerService = new LedgerService(),
    private readonly momo: Pick<MomoClient, 'getRequestToPayStatus'> = momoClient,
  ) {}

  /**
   * PAY-02 / PAY-03 / VWG-05:
   * 1. Loads the raw `webhook_events` row.
   * 2. Calls `momo.getRequestToPayStatus(providerReference)` and trusts ONLY that result.
   * 3. In one DB transaction: updates deposit, posts double-entry ledger, transitions
   *    booking `held -> confirmed` + writes outbox `booking.confirmed` (or marks expired
   *    booking for refund while keeping funds in `DEPOSITS_HELD`), and marks event `processed`.
   */
  public async process(webhookEventId: string): Promise<ProcessWebhookResult> {
    // 1. Load webhook event
    const [event] = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.id, webhookEventId))
      .limit(1);

    if (!event) {
      logger.warn({ webhookEventId }, 'Webhook event not found; skipping');
      return { webhookEventId, outcome: 'already_processed' };
    }

    if (event.status === 'processed') {
      return { webhookEventId, outcome: 'already_processed' };
    }

    const refFromPayload = extractReferenceFromPayload(event.payload);
    if (!refFromPayload) {
      await db
        .update(webhookEvents)
        .set({
          status: 'failed',
          attempts: event.attempts + 1,
          processedAt: new Date(),
        })
        .where(eq(webhookEvents.id, webhookEventId));
      throw new Error(`Webhook event ${webhookEventId} missing referenceId/externalId`);
    }

    // Locate deposit by `provider_reference` (or fallback by `booking_id` if provider sent externalId)
    let deposit = await this.depositRepo.findByProviderReference(refFromPayload);
    if (!deposit) {
      const [byBooking] = await db
        .select()
        .from(deposits)
        .where(eq(deposits.bookingId, refFromPayload))
        .limit(1);
      deposit = byBooking ?? null;
    }

    if (!deposit) {
      await db
        .update(webhookEvents)
        .set({
          status: 'failed',
          attempts: event.attempts + 1,
        })
        .where(eq(webhookEvents.id, webhookEventId));
      throw new Error(`No deposit found for provider reference '${refFromPayload}'`);
    }

    // 2. Re-check authoritative status directly with MTN MoMo (never trust raw webhook status)
    const providerStatus = await this.momo.getRequestToPayStatus(deposit.providerReference);

    if (providerStatus.status === 'PENDING') {
      await db
        .update(webhookEvents)
        .set({ attempts: event.attempts + 1 })
        .where(eq(webhookEvents.id, webhookEventId));
      throw new Error(`MoMo transfer ${deposit.providerReference} is still PENDING; will retry`);
    }

    // 3 & 4. Apply state changes, double-entry ledger, and outbox atomically in one transaction
    return db.transaction(async (tx) => {
      const now = new Date();

      // Re-read event inside transaction for idempotent concurrency safety
      const [lockedEvent] = await tx
        .select()
        .from(webhookEvents)
        .where(eq(webhookEvents.id, webhookEventId))
        .limit(1);

      if (lockedEvent?.status === 'processed') {
        return { webhookEventId, outcome: 'already_processed' as const };
      }

      const [currentDeposit] = await tx
        .select()
        .from(deposits)
        .where(eq(deposits.id, deposit.id))
        .limit(1);

      if (!currentDeposit) {
        throw new Error(`Deposit ${deposit.id} disappeared during processing`);
      }

      if (providerStatus.status === 'FAILED') {
        if (currentDeposit.status !== 'succeeded') {
          await this.depositRepo.updateStatus(
            currentDeposit.id,
            'failed',
            providerStatus.reason ?? 'Provider reported FAILED',
            tx,
          );
        }

        await tx
          .update(webhookEvents)
          .set({
            status: 'processed',
            attempts: (lockedEvent?.attempts ?? event.attempts) + 1,
            processedAt: now,
          })
          .where(eq(webhookEvents.id, webhookEventId));

        return { webhookEventId, outcome: 'failed' as const };
      }

      // Provider confirmed `SUCCESSFUL`
      if (currentDeposit.status !== 'succeeded') {
        await this.depositRepo.updateStatus(currentDeposit.id, 'succeeded', null, tx);
      }

      // Post balanced double-entry receipt (`DEBIT PROVIDER_CLEARING`, `CREDIT DEPOSITS_HELD`)
      await this.ledgerSvc.postDepositReceived(tx, {
        depositId: currentDeposit.id,
        amountRwf: currentDeposit.amountRwf,
        description: `MoMo deposit received (${currentDeposit.providerReference})`,
      });

      const [booking] = await tx
        .select()
        .from(viewingBookings)
        .where(eq(viewingBookings.id, currentDeposit.bookingId))
        .limit(1);

      if (!booking) {
        throw new Error(
          `Booking ${currentDeposit.bookingId} not found for deposit ${currentDeposit.id}`,
        );
      }

      let outcome: ProcessWebhookResult['outcome'] = 'confirmed';

      if (booking.status === 'held') {
        // Normal path: transition `held -> confirmed`, mark slot `booked`, enqueue `booking.confirmed`
        await this.bookingRepo.updateStatus(
          tx,
          booking.id,
          'held',
          'confirmed',
          null,
          `Deposit succeeded (${currentDeposit.providerReference})`,
        );

        await tx
          .update(viewingSlots)
          .set({ status: 'booked' })
          .where(eq(viewingSlots.id, booking.slotId));

        await enqueueOutbox(tx, {
          aggregateType: 'booking',
          aggregateId: booking.id,
          eventType: 'booking.confirmed',
          payload: {
            bookingId: booking.id,
            depositId: currentDeposit.id,
            amountRwf: currentDeposit.amountRwf,
            renterId: booking.renterId,
            tenantId: booking.tenantId,
          },
        });
      } else if (booking.status === 'expired' || booking.status === 'cancelled') {
        // Late success after hold expired: keep money in `DEPOSITS_HELD` and mark booking for refund
        outcome = 'late_success_marked_for_refund';

        await tx
          .update(viewingBookings)
          .set({
            cancelReason: 'Late payment received after hold expired — marked for refund',
            updatedAt: now,
          })
          .where(eq(viewingBookings.id, booking.id));

        await enqueueOutbox(tx, {
          aggregateType: 'booking',
          aggregateId: booking.id,
          eventType: 'booking.cancelled',
          payload: {
            bookingId: booking.id,
            depositId: currentDeposit.id,
            amountRwf: currentDeposit.amountRwf,
            renterId: booking.renterId,
            tenantId: booking.tenantId,
            refundRequired: true,
            reason: 'late_payment_after_hold_expired',
          },
        });
      }

      // 4. Mark webhook event as processed
      await tx
        .update(webhookEvents)
        .set({
          status: 'processed',
          attempts: (lockedEvent?.attempts ?? event.attempts) + 1,
          processedAt: now,
        })
        .where(eq(webhookEvents.id, webhookEventId));

      return { webhookEventId, outcome };
    });
  }
}

export const paymentProcessorService = new PaymentProcessorService();
