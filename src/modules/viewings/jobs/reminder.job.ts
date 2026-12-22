import { and, between, eq } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { users } from '../../../db/schema/identity.js';
import { listings } from '../../../db/schema/listings.js';
import { notifications } from '../../../db/schema/notifications.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';
import { notificationsQueue } from '../../../shared/queue/queues.js';

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

export type ReminderWindowLabel = '24h' | '2h';

export interface EnqueueReminderNotificationFn {
  (notificationId: string, dedupeKey: string): Promise<void>;
}

const defaultEnqueueFn: EnqueueReminderNotificationFn = async (notificationId, dedupeKey) => {
  await notificationsQueue.add(
    'deliver-notification',
    { notificationId, dedupeKey },
    { jobId: `notif-${notificationId}` },
  );
};

export interface ReminderScanResult {
  queuedCount: number;
}

export class ReminderJob {
  constructor(
    private readonly nowFn: () => Date = () => new Date(),
    private readonly enqueueFn: EnqueueReminderNotificationFn = defaultEnqueueFn,
  ) {}

  /**
   * VWG-09: Scans every 5 minutes for `status = 'confirmed'` bookings starting in:
   * - 24 hours (+/- 5 minutes)
   * - 2 hours (+/- 5 minutes)
   * Inserts idempotent notifications for both renter and agent using unique `dedupe_key`
   * (`reminder:{bookingId}:{24h|2h}:{renter|agent}:{channel}`) so running twice creates
   * at most one notification per recipient/channel/window.
   */
  public async run(overrideNow?: Date): Promise<ReminderScanResult> {
    const now = overrideNow ?? this.nowFn();

    const windows: ReadonlyArray<{ label: ReminderWindowLabel; offsetMs: number }> = [
      { label: '24h', offsetMs: TWENTY_FOUR_HOURS_MS },
      { label: '2h', offsetMs: TWO_HOURS_MS },
    ];

    let totalQueued = 0;

    for (const win of windows) {
      const targetCenter = now.getTime() + win.offsetMs;
      const windowStart = new Date(targetCenter - FIVE_MINUTES_MS);
      const windowEnd = new Date(targetCenter + FIVE_MINUTES_MS);

      const matches = await db
        .select({
          bookingId: viewingBookings.id,
          renterId: viewingBookings.renterId,
          agentId: viewingSlots.agentId,
          startsAt: viewingSlots.startsAt,
          endsAt: viewingSlots.endsAt,
          listingId: listings.id,
          listingTitle: listings.title,
          listingDistrict: listings.district,
          renterPhone: users.phone,
        })
        .from(viewingBookings)
        .innerJoin(viewingSlots, eq(viewingBookings.slotId, viewingSlots.id))
        .innerJoin(listings, eq(viewingBookings.listingId, listings.id))
        .innerJoin(users, eq(viewingBookings.renterId, users.id))
        .where(
          and(
            eq(viewingBookings.status, 'confirmed'),
            between(viewingSlots.startsAt, windowStart, windowEnd),
          ),
        );

      for (const row of matches) {
        const basePayload = {
          bookingId: row.bookingId,
          listingId: row.listingId,
          listingTitle: row.listingTitle,
          district: row.listingDistrict,
          startsAt: row.startsAt.toISOString(),
          endsAt: row.endsAt.toISOString(),
          window: win.label,
        };

        const candidates: Array<{
          userId: string;
          channel: 'email' | 'sms';
          template: string;
          dedupeKey: string;
        }> = [
          {
            userId: row.renterId,
            channel: 'email',
            template: 'booking-reminder',
            dedupeKey: `reminder:${row.bookingId}:${win.label}:renter:email`,
          },
          {
            userId: row.agentId,
            channel: 'email',
            template: 'booking-reminder',
            dedupeKey: `reminder:${row.bookingId}:${win.label}:agent:email`,
          },
        ];

        if (row.renterPhone) {
          candidates.push({
            userId: row.renterId,
            channel: 'sms',
            template: 'booking-reminder',
            dedupeKey: `reminder:${row.bookingId}:${win.label}:renter:sms`,
          });
        }

        for (const candidate of candidates) {
          const [inserted] = await db
            .insert(notifications)
            .values({
              userId: candidate.userId,
              bookingId: row.bookingId,
              channel: candidate.channel,
              template: candidate.template,
              payload: basePayload,
              status: 'queued',
              dedupeKey: candidate.dedupeKey,
            })
            .onConflictDoNothing({ target: notifications.dedupeKey })
            .returning({ id: notifications.id, dedupeKey: notifications.dedupeKey });

          // Only enqueue onto BullMQ if the row was newly inserted (not a duplicate run)
          if (inserted) {
            totalQueued += 1;
            await this.enqueueFn(inserted.id, inserted.dedupeKey);
          }
        }
      }
    }

    if (totalQueued > 0) {
      logger.info({ queuedCount: totalQueued }, 'Queued viewing reminder notifications');
    }

    return { queuedCount: totalQueued };
  }
}

export const reminderJob = new ReminderJob();
