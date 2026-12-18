import { and, asc, desc, eq, inArray, or, sql, type SQL } from 'drizzle-orm';
import { db, type DbOrTx, type DbTransaction } from '../../../db/index.js';
import {
  bookingStatusHistory,
  viewingBookings,
  viewingSlots,
  type BookingStatusHistoryEntry,
  type NewViewingBooking,
  type ViewingBooking,
} from '../../../db/schema/viewings.js';
import { ConflictError, ERROR_CODES, ValidationError } from '../../../shared/errors/index.js';
import { buildPage, decodeCursor, type Page } from '../../../shared/utils/pagination.js';
import type { BookingStatus } from '../domain/booking.state-machine.js';

export type BookingScope =
  { type: 'renter'; renterId: string } | { type: 'tenant'; tenantId: string; agentId?: string };

export interface BookingListFilters {
  statuses?: BookingStatus[];
  listingId?: string;
}

export interface BookingWithHistory {
  booking: ViewingBooking;
  history: BookingStatusHistoryEntry[];
}

export class BookingRepository {
  /**
   * Inserts a new `'held'` booking and records its initial `null -> 'held'` entry
   * in `booking_status_history` using the provided executor (`tx` or `db`).
   */
  public async insertHeld(
    data: Omit<NewViewingBooking, 'status'>,
    executor: DbOrTx = db,
  ): Promise<ViewingBooking> {
    const [created] = await executor
      .insert(viewingBookings)
      .values({
        ...data,
        status: 'held',
      })
      .returning();

    if (!created) {
      throw new Error('Failed to insert held viewing booking');
    }

    await executor.insert(bookingStatusHistory).values({
      bookingId: created.id,
      fromStatus: null,
      toStatus: 'held',
      actorId: created.renterId,
      reason: 'Hold created',
    });

    return { ...created };
  }

  /**
   * Fetches a viewing booking together with its full chronological status history.
   */
  public async findWithHistory(
    id: string,
    executor: DbOrTx = db,
  ): Promise<BookingWithHistory | null> {
    const [booking] = await executor
      .select()
      .from(viewingBookings)
      .where(eq(viewingBookings.id, id))
      .limit(1);

    if (!booking) {
      return null;
    }

    const history = await executor
      .select()
      .from(bookingStatusHistory)
      .where(eq(bookingStatusHistory.bookingId, id))
      .orderBy(asc(bookingStatusHistory.createdAt), asc(bookingStatusHistory.id));

    return {
      booking: { ...booking },
      history: history.map((entry) => ({ ...entry })),
    };
  }

  /**
   * Lists bookings scoped strictly to either a renter (`renter_id`) or a tenant workspace
   * (`tenant_id`, optionally filtered to a specific `agent_id`), with keyset cursor pagination.
   */
  public async list(
    scope: BookingScope,
    filters: BookingListFilters = {},
    cursor?: string,
    limit = 20,
    executor: DbOrTx = db,
  ): Promise<Page<ViewingBooking>> {
    const conditions: SQL[] = [];

    if (scope.type === 'renter') {
      conditions.push(eq(viewingBookings.renterId, scope.renterId));
    } else {
      conditions.push(eq(viewingBookings.tenantId, scope.tenantId));
      if (scope.agentId !== undefined) {
        conditions.push(
          inArray(
            viewingBookings.slotId,
            executor
              .select({ id: viewingSlots.id })
              .from(viewingSlots)
              .where(eq(viewingSlots.agentId, scope.agentId)),
          ),
        );
      }
    }

    if (filters.statuses !== undefined && filters.statuses.length > 0) {
      conditions.push(inArray(viewingBookings.status, filters.statuses));
    }

    if (filters.listingId !== undefined) {
      conditions.push(eq(viewingBookings.listingId, filters.listingId));
    }

    if (cursor !== undefined) {
      const decoded = decodeCursor(cursor);
      if (typeof decoded.sortValue !== 'string') {
        throw new ValidationError('Invalid cursor sortValue for bookings list');
      }
      const cursorDate = new Date(decoded.sortValue);
      if (Number.isNaN(cursorDate.getTime())) {
        throw new ValidationError('Invalid timestamp in pagination cursor');
      }

      const keysetClause = or(
        sql`${viewingBookings.createdAt} < ${cursorDate.toISOString()}::timestamptz`,
        and(
          sql`${viewingBookings.createdAt} = ${cursorDate.toISOString()}::timestamptz`,
          sql`${viewingBookings.id} > ${decoded.id}::uuid`,
        ),
      );
      if (keysetClause) {
        conditions.push(keysetClause);
      }
    }

    const rows = await executor
      .select()
      .from(viewingBookings)
      .where(and(...conditions))
      .orderBy(desc(viewingBookings.createdAt), asc(viewingBookings.id))
      .limit(limit + 1);

    const mapped = rows.map((row) => ({ ...row }));

    return buildPage(mapped, limit, (item) => ({
      sortValue: item.createdAt.toISOString(),
      id: item.id,
    }));
  }

  /**
   * Optimistically transitions a booking from `from` -> `to` inside an active transaction `tx`
   * and writes an audit row into `booking_status_history`.
   * Throws `ConflictError(INVALID_TRANSITION)` if 0 rows match `WHERE id = $1 AND status = $from`.
   */
  public async updateStatus(
    tx: DbTransaction,
    id: string,
    from: BookingStatus,
    to: BookingStatus,
    actorId: string | null = null,
    reason: string | null = null,
  ): Promise<ViewingBooking> {
    const now = new Date();

    const [updated] = await tx
      .update(viewingBookings)
      .set({
        status: to,
        updatedAt: now,
        ...(to === 'completed' ? { completedAt: now } : {}),
        ...(to === 'cancelled' && actorId !== null ? { cancelledBy: actorId } : {}),
        ...(to === 'cancelled' && reason !== null ? { cancelReason: reason } : {}),
      })
      .where(and(eq(viewingBookings.id, id), eq(viewingBookings.status, from)))
      .returning();

    if (!updated) {
      throw new ConflictError(
        `Booking ${id} is not in expected status '${from}'`,
        ERROR_CODES.INVALID_TRANSITION,
        { bookingId: id, expectedStatus: from, targetStatus: to },
      );
    }

    await tx.insert(bookingStatusHistory).values({
      bookingId: id,
      fromStatus: from,
      toStatus: to,
      actorId,
      reason,
    });

    return { ...updated };
  }
}

export const bookingRepository = new BookingRepository();
