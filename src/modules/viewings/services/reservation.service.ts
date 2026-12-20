import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { db, type DbOrTx } from '../../../db/index.js';
import { listings } from '../../../db/schema/listings.js';
import { viewingBookings, viewingSlots, type ViewingBooking } from '../../../db/schema/viewings.js';
import { env } from '../../../config/env.js';
import { redis } from '../../../shared/cache/redis.js';
import { ConflictError, ERROR_CODES, NotFoundError } from '../../../shared/errors/index.js';
import { logger } from '../../../shared/middlewares/requestLogger.js';
import { BookingRepository } from '../repositories/booking.repository.js';

export type TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) => Promise<T>;

// Atomic Lua compare-and-delete so a caller only deletes a lock key if its value still equals userId
const RELEASE_HOLD_LUA = `
  if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
  else
    return 0
  end
`;

function buildHoldKey(slotId: string): string {
  // Shared `redis` client prepends `inzuhub:`, resulting in `inzuhub:hold:{slotId}`
  return `hold:${slotId}`;
}

function isUniqueViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgCode = (err as { code?: unknown }).code;
  if (pgCode === '23505') {
    return true;
  }
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return cause?.code === '23505';
}

export class ReservationService {
  constructor(
    private readonly bookingRepo: BookingRepository = new BookingRepository(),
    private readonly redisClient: Redis = redis,
    private readonly runInTransaction: TransactionRunner = <T>(fn: (tx: DbOrTx) => Promise<T>) =>
      db.transaction(fn),
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  /**
   * Step 1 & 2 helper: attempts `SET inzuhub:hold:{slotId} {userId} NX PX 600000`.
   * - Returns `true` if the lock was acquired OR if Redis is down (fail-open to DB constraint).
   * - Returns `false` if Redis is healthy and another user already holds the key.
   */
  private async tryAcquireRedisHold(
    slotId: string,
    userId: string,
    ttlMs: number,
  ): Promise<{ acquired: boolean; redisAvailable: boolean }> {
    const key = buildHoldKey(slotId);
    try {
      if (this.redisClient.status === 'wait') {
        await this.redisClient.connect();
      }
      const result = await this.redisClient.set(key, userId, 'PX', ttlMs, 'NX');
      return { acquired: result === 'OK', redisAvailable: true };
    } catch (err: unknown) {
      logger.warn(
        { err, slotId, userId },
        'Redis unavailable during hold acquisition; falling back to DB partial unique index',
      );
      return { acquired: true, redisAvailable: false };
    }
  }

  /**
   * Releases the Redis hold key ONLY if its stored value still matches `userId` (Lua compare-and-delete).
   */
  public async release(slotId: string, userId: string): Promise<boolean> {
    const key = buildHoldKey(slotId);
    try {
      if (this.redisClient.status === 'wait') {
        await this.redisClient.connect();
      }
      const deletedCount = await this.redisClient.eval(RELEASE_HOLD_LUA, 1, key, userId);
      return Number(deletedCount) === 1;
    } catch (err: unknown) {
      logger.warn({ err, slotId, userId }, 'Redis unavailable during hold release');
      return false;
    }
  }

  /**
   * VWG-03: Reserves a viewing slot for 10 minutes (`env.HOLD_TTL_SECONDS`).
   * 1. SET inzuhub:hold:{slotId} {userId} NX PX 600000 (skipped if Redis is down).
   * 2. If SET NX returns null, throw 409 SLOT_UNAVAILABLE immediately.
   * 3. In one DB transaction, verify slot is open & future, update slot status to 'held',
   *    and insert the held booking (`hold_expires_at = now + 10 min`) + status history row.
   * 4. If DB insert violates the partial unique index (or fails), delete the Redis key via Lua
   *    compare-and-delete and throw 409 SLOT_UNAVAILABLE.
   */
  public async hold(slotId: string, userId: string): Promise<ViewingBooking> {
    const ttlMs = env.HOLD_TTL_SECONDS * 1000;

    // Step 1 & 2: Fast-path Redis distributed lock
    const { acquired, redisAvailable } = await this.tryAcquireRedisHold(slotId, userId, ttlMs);
    if (!acquired) {
      throw new ConflictError(
        'This viewing slot is currently held or booked by another renter',
        ERROR_CODES.SLOT_UNAVAILABLE,
        { slotId },
      );
    }

    try {
      // Step 3: Transactional DB booking + history insertion
      return await this.runInTransaction(async (tx) => {
        const [slotRow] = await tx
          .select({
            id: viewingSlots.id,
            listingId: viewingSlots.listingId,
            tenantId: viewingSlots.tenantId,
            agentId: viewingSlots.agentId,
            startsAt: viewingSlots.startsAt,
            status: viewingSlots.status,
            listingStatus: listings.status,
          })
          .from(viewingSlots)
          .innerJoin(listings, eq(viewingSlots.listingId, listings.id))
          .where(eq(viewingSlots.id, slotId))
          .limit(1);

        if (!slotRow) {
          throw new NotFoundError(`Viewing slot ${slotId} not found`, ERROR_CODES.NOT_FOUND, {
            slotId,
          });
        }

        const now = this.nowFn();
        if (
          slotRow.status !== 'open' ||
          slotRow.listingStatus !== 'published' ||
          slotRow.startsAt.getTime() <= now.getTime()
        ) {
          throw new ConflictError(
            'This viewing slot is no longer available for booking',
            ERROR_CODES.SLOT_UNAVAILABLE,
            { slotId },
          );
        }

        // Mark slot as 'held' (only if still 'open')
        const [updatedSlot] = await tx
          .update(viewingSlots)
          .set({ status: 'held' })
          .where(and(eq(viewingSlots.id, slotId), eq(viewingSlots.status, 'open')))
          .returning({ id: viewingSlots.id });

        if (!updatedSlot) {
          throw new ConflictError(
            'This viewing slot is currently held or booked by another renter',
            ERROR_CODES.SLOT_UNAVAILABLE,
            { slotId },
          );
        }

        const holdExpiresAt = new Date(now.getTime() + ttlMs);

        // Inserts held booking + `null -> 'held'` entry in `booking_status_history`
        return await this.bookingRepo.insertHeld(
          {
            slotId: slotRow.id,
            listingId: slotRow.listingId,
            tenantId: slotRow.tenantId,
            renterId: userId,
            holdExpiresAt,
          },
          tx,
        );
      });
    } catch (err: unknown) {
      // Step 4: Clean up our own Redis lock key via Lua compare-and-delete on failure
      if (redisAvailable) {
        await this.release(slotId, userId);
      }

      if (isUniqueViolation(err)) {
        throw new ConflictError(
          'This viewing slot is currently held or booked by another renter',
          ERROR_CODES.SLOT_UNAVAILABLE,
          { slotId },
        );
      }

      throw err;
    }
  }

  /**
   * Helper for verifying whether an active (`held` or `confirmed`) booking exists on a slot.
   */
  public async hasActiveBooking(slotId: string, executor: DbOrTx = db): Promise<boolean> {
    const [row] = await executor
      .select({ id: viewingBookings.id })
      .from(viewingBookings)
      .where(eq(viewingBookings.slotId, slotId))
      .limit(1);
    return row !== undefined;
  }
}

export const reservationService = new ReservationService();
