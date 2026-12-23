import { eq, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { outboxEvents, type OutboxEvent } from '../../db/schema/outbox.js';
import { logger } from '../middlewares/requestLogger.js';
import { notificationsQueue } from '../queue/queues.js';
import type { OutboxEventType } from './outbox.js';

const BATCH_SIZE = 50;
const MAX_OUTBOX_ATTEMPTS = 10;

export type NotificationDispatchPayload = {
  outboxEventId: string;
  eventType: OutboxEventType;
  aggregateType: string;
  aggregateId: string;
  data: Record<string, unknown>;
};

export type PublishToNotificationQueueFn = (
  jobName: string,
  payload: NotificationDispatchPayload,
) => Promise<void>;

const defaultPublishFn: PublishToNotificationQueueFn = async (jobName, payload) => {
  await notificationsQueue.add(jobName, payload, {
    // Deterministic jobId guarantees BullMQ deduplicates even if a worker restarts post-enqueue
    jobId: `outbox-${payload.outboxEventId}`,
  });
};

const EVENT_TO_NOTIFICATION_JOB: Readonly<Record<OutboxEventType, string>> = {
  'booking.held': 'notify-booking-held',
  'booking.confirmed': 'notify-booking-confirmed',
  'booking.cancelled': 'notify-booking-cancelled',
  'booking.completed': 'notify-booking-completed',
  'booking.no_show': 'notify-booking-no-show',
  'listing.published': 'notify-listing-published',
};

interface RawOutboxRow {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: OutboxEvent['status'];
  attempts: number;
  created_at: Date | string;
  published_at: Date | string | null;
}

export interface OutboxBatchResult {
  claimed: number;
  published: number;
  failed: number;
}

export class OutboxPublisherJob {
  constructor(private readonly publishFn: PublishToNotificationQueueFn = defaultPublishFn) {}

  /**
   * Claims up to 50 pending outbox rows using `FOR UPDATE SKIP LOCKED`, dispatches each
   * mapped event to `notificationsQueue`, marks succeeded rows `'published'`, and increments
   * `attempts` on failure (marking `'failed'` after 10 attempts).
   */
  public async runBatch(): Promise<OutboxBatchResult> {
    return db.transaction(async (tx) => {
      const lockedResult = await tx.execute(sql`
        SELECT
          id,
          aggregate_type,
          aggregate_id,
          event_type,
          payload,
          status,
          attempts,
          created_at,
          published_at
        FROM outbox_events
        WHERE status = 'pending'
        ORDER BY created_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${BATCH_SIZE}
      `);

      const rows = lockedResult.rows as unknown as RawOutboxRow[];
      if (rows.length === 0) {
        return { claimed: 0, published: 0, failed: 0 };
      }

      let publishedCount = 0;
      let failedCount = 0;

      for (const row of rows) {
        const eventType = row.event_type as OutboxEventType;
        const jobName = EVENT_TO_NOTIFICATION_JOB[eventType];

        try {
          if (!jobName) {
            throw new Error(`Unmapped outbox event type: ${row.event_type}`);
          }

          await this.publishFn(jobName, {
            outboxEventId: row.id,
            eventType,
            aggregateType: row.aggregate_type,
            aggregateId: row.aggregate_id,
            data: row.payload,
          });

          await tx
            .update(outboxEvents)
            .set({
              status: 'published',
              publishedAt: new Date(),
            })
            .where(eq(outboxEvents.id, row.id));

          publishedCount += 1;
        } catch (err: unknown) {
          failedCount += 1;
          const nextAttempts = row.attempts + 1;
          const nextStatus = nextAttempts >= MAX_OUTBOX_ATTEMPTS ? 'failed' : 'pending';

          logger.error(
            {
              outboxEventId: row.id,
              eventType: row.event_type,
              attempts: nextAttempts,
              nextStatus,
              err,
            },
            'Failed to publish outbox event',
          );

          await tx
            .update(outboxEvents)
            .set({
              attempts: nextAttempts,
              status: nextStatus,
            })
            .where(eq(outboxEvents.id, row.id));
        }
      }

      return {
        claimed: rows.length,
        published: publishedCount,
        failed: failedCount,
      };
    });
  }
}

export const outboxPublisherJob = new OutboxPublisherJob();
