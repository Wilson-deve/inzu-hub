import { and, eq, inArray, lt } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import {
  bookingStatusHistory,
  viewingBookings,
  viewingSlots,
} from '../../../db/schema/viewings.js';
import { cacheDelete } from '../../../shared/cache/redis.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';

export interface ExpireHoldsResult {
  expiredCount: number;
  reopenedSlotIds: string[];
}

export class ExpireHoldsJob {
  constructor(
    private readonly nowFn: () => Date = () => new Date(),
    private readonly deleteRedisKey: (key: string) => Promise<void> = cacheDelete,
  ) {}

  /**
   * VWG-04: Finds all `status = 'held'` bookings whose `hold_expires_at < now`,
   * transitions them to `'expired'`, records `booking_status_history` rows,
   * reopens the slots (`status = 'open'`), and deletes each slot's Redis hold key.
   */
  public async run(overrideNow?: Date): Promise<ExpireHoldsResult> {
    const now = overrideNow ?? this.nowFn();

    const expiredRows = await db.transaction(async (tx) => {
      const updatedBookings = await tx
        .update(viewingBookings)
        .set({
          status: 'expired',
          updatedAt: now,
        })
        .where(and(eq(viewingBookings.status, 'held'), lt(viewingBookings.holdExpiresAt, now)))
        .returning({
          id: viewingBookings.id,
          slotId: viewingBookings.slotId,
        });

      if (updatedBookings.length === 0) {
        return [];
      }

      // Write `held -> expired` audit history rows for every expired booking
      await tx.insert(bookingStatusHistory).values(
        updatedBookings.map((booking) => ({
          bookingId: booking.id,
          fromStatus: 'held',
          toStatus: 'expired',
          actorId: null,
          reason: 'Hold expired automatically after 10 minutes',
        })),
      );

      // Reopen the slots that were held by these expired bookings
      const slotIds = [...new Set(updatedBookings.map((b) => b.slotId))];
      await tx
        .update(viewingSlots)
        .set({ status: 'open' })
        .where(and(inArray(viewingSlots.id, slotIds), eq(viewingSlots.status, 'held')));

      return updatedBookings;
    });

    if (expiredRows.length === 0) {
      return { expiredCount: 0, reopenedSlotIds: [] };
    }

    const uniqueSlotIds = [...new Set(expiredRows.map((r) => r.slotId))];

    // Delete Redis lock keys (`inzuhub:hold:{slotId}`) after DB commit
    await Promise.all(uniqueSlotIds.map((slotId) => this.deleteRedisKey(`hold:${slotId}`)));

    logger.info(
      { expiredCount: expiredRows.length, reopenedSlotIds: uniqueSlotIds },
      'Expired stale viewing holds and reopened slots',
    );

    return {
      expiredCount: expiredRows.length,
      reopenedSlotIds: uniqueSlotIds,
    };
  }
}

export const expireHoldsJob = new ExpireHoldsJob();
