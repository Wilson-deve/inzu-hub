import { and, inArray, lt } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { deposits, webhookEvents } from '../../../db/schema/payments.js';
import { MomoClient, momoClient } from '../../../shared/integrations/momo.client.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';
import { PaymentProcessorService } from '../services/payment-processor.service.js';

const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export interface ReconcileAlertPayload {
  depositId: string;
  bookingId: string;
  providerReference: string;
  ageMinutes: number;
  reason: string;
}

export type ReconcileAlertFn = (alert: ReconcileAlertPayload) => Promise<void> | void;

const defaultAlertFn: ReconcileAlertFn = (alert) => {
  logger.error(
    { alert, alertType: 'STUCK_DEPOSIT_OVER_1_HOUR' },
    'ALERT: Viewing deposit stuck in pending/initiated state for over 1 hour',
  );
};

export interface ReconcileDepositsResult {
  checked: number;
  resolved: number;
  stillPending: number;
  alertsRaised: number;
}

export class ReconcileDepositsJob {
  constructor(
    private readonly processor: Pick<
      PaymentProcessorService,
      'process'
    > = new PaymentProcessorService(),
    private readonly momo: Pick<MomoClient, 'getRequestToPayStatus'> = momoClient,
    private readonly nowFn: () => Date = () => new Date(),
    private readonly onAlert: ReconcileAlertFn = defaultAlertFn,
  ) {}

  /**
   * PAY-05: Scans `deposits` in `('initiated', 'pending')` older than 10 minutes:
   * - Queries MTN MoMo `getRequestToPayStatus(providerReference)`.
   * - If `SUCCESSFUL` or `FAILED`, records an idempotent synthetic `webhook_events` row
   *   and delegates to `PaymentProcessorService.process(eventId)`.
   * - If still `PENDING` (or provider lookup fails) and deposit age > 1 hour, raises an alert.
   */
  public async run(overrideNow?: Date): Promise<ReconcileDepositsResult> {
    const now = overrideNow ?? this.nowFn();
    const tenMinutesAgo = new Date(now.getTime() - TEN_MINUTES_MS);

    const stuckDeposits = await db
      .select()
      .from(deposits)
      .where(
        and(
          inArray(deposits.status, ['initiated', 'pending']),
          lt(deposits.createdAt, tenMinutesAgo),
        ),
      )
      .limit(100);

    let resolved = 0;
    let stillPending = 0;
    let alertsRaised = 0;

    for (const deposit of stuckDeposits) {
      const ageMs = now.getTime() - deposit.createdAt.getTime();
      const ageMinutes = Math.floor(ageMs / 60_000);

      try {
        const providerRes = await this.momo.getRequestToPayStatus(deposit.providerReference);

        if (providerRes.status === 'SUCCESSFUL' || providerRes.status === 'FAILED') {
          const eventKey = `${deposit.providerReference}:${providerRes.status}`;

          await db
            .insert(webhookEvents)
            .values({
              provider: 'momo',
              eventKey,
              payload: {
                referenceId: deposit.providerReference,
                status: providerRes.status,
                source: 'reconcile_job',
                ...(providerRes.reason !== undefined ? { reason: providerRes.reason } : {}),
              },
              signatureValid: null,
              status: 'received',
              attempts: 0,
            })
            .onConflictDoNothing({
              target: [webhookEvents.provider, webhookEvents.eventKey],
            });

          const [eventRow] = await db
            .select({ id: webhookEvents.id })
            .from(webhookEvents)
            .where(
              and(
                inArray(webhookEvents.provider, ['momo']),
                inArray(webhookEvents.eventKey, [eventKey]),
              ),
            )
            .limit(1);

          if (eventRow) {
            await this.processor.process(eventRow.id);
            resolved += 1;
          }
          continue;
        }

        // Provider still reports PENDING
        stillPending += 1;
        if (ageMs >= ONE_HOUR_MS) {
          alertsRaised += 1;
          await this.onAlert({
            depositId: deposit.id,
            bookingId: deposit.bookingId,
            providerReference: deposit.providerReference,
            ageMinutes,
            reason: 'Provider still reports PENDING after 1 hour',
          });
        }
      } catch (err: unknown) {
        stillPending += 1;
        logger.warn(
          { depositId: deposit.id, providerReference: deposit.providerReference, err },
          'Error reconciling stuck deposit',
        );

        if (ageMs >= ONE_HOUR_MS) {
          alertsRaised += 1;
          await this.onAlert({
            depositId: deposit.id,
            bookingId: deposit.bookingId,
            providerReference: deposit.providerReference,
            ageMinutes,
            reason:
              err instanceof Error
                ? `Provider check failed after 1 hour: ${err.message}`
                : 'Provider check failed after 1 hour',
          });
        }
      }
    }

    return {
      checked: stuckDeposits.length,
      resolved,
      stillPending,
      alertsRaised,
    };
  }
}

export const reconcileDepositsJob = new ReconcileDepositsJob();
