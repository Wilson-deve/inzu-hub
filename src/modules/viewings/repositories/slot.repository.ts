import { and, asc, eq, gte, inArray, lte, notExists } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import {
  viewingBookings,
  viewingSlots,
  type NewViewingSlot,
  type ViewingSlot,
} from '../../../db/schema/viewings.js';
import { ConflictError, ERROR_CODES } from '../../../shared/errors/index.js';

/**
 * Thrown when PostgreSQL rejects a viewing slot due to the `EXCLUDE USING gist`
 * agent time-range overlap constraint (SQLSTATE `23P01`).
 */
export class SlotOverlapError extends ConflictError {
  constructor(message = 'Viewing slot overlaps with an existing active slot for this agent') {
    super(message, ERROR_CODES.SLOT_OVERLAP);
    this.name = 'SlotOverlapError';
  }
}

function isExclusionViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const pgCode = (err as { code?: unknown }).code;
  if (pgCode === '23P01') {
    return true;
  }
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return cause?.code === '23P01';
}

export class SlotRepository {
  /**
   * Inserts a new viewing slot, mapping PostgreSQL exclusion violation `23P01` to `SlotOverlapError`.
   */
  public async insert(data: NewViewingSlot, executor: DbOrTx = db): Promise<ViewingSlot> {
    try {
      const [created] = await executor.insert(viewingSlots).values(data).returning();
      if (!created) {
        throw new Error('Failed to insert viewing slot record');
      }
      return { ...created };
    } catch (err: unknown) {
      if (isExclusionViolation(err)) {
        throw new SlotOverlapError();
      }
      throw err;
    }
  }

  /**
   * Lists open viewing slots for a listing within `[from, to]`, ordered chronologically.
   */
  public async listOpenByListing(
    listingId: string,
    from: Date,
    to: Date,
    executor: DbOrTx = db,
  ): Promise<ViewingSlot[]> {
    const rows = await executor
      .select()
      .from(viewingSlots)
      .where(
        and(
          eq(viewingSlots.listingId, listingId),
          eq(viewingSlots.status, 'open'),
          gte(viewingSlots.startsAt, from),
          lte(viewingSlots.endsAt, to),
        ),
      )
      .orderBy(asc(viewingSlots.startsAt), asc(viewingSlots.id));

    return rows.map((row) => ({ ...row }));
  }

  /**
   * Cancels a slot scoped to `(slotId, tenantId)` only if it is not already cancelled/closed
   * and has no active ('held' or 'confirmed') booking. Returns the updated row or `null`.
   */
  public async cancelIfNoActiveBooking(
    slotId: string,
    tenantId: string,
    executor: DbOrTx = db,
  ): Promise<ViewingSlot | null> {
    const [updated] = await executor
      .update(viewingSlots)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(viewingSlots.id, slotId),
          eq(viewingSlots.tenantId, tenantId),
          inArray(viewingSlots.status, ['open', 'held']),
          notExists(
            executor
              .select({ id: viewingBookings.id })
              .from(viewingBookings)
              .where(
                and(
                  eq(viewingBookings.slotId, viewingSlots.id),
                  inArray(viewingBookings.status, ['held', 'confirmed']),
                ),
              ),
          ),
        ),
      )
      .returning();

    return updated ? { ...updated } : null;
  }

  /**
   * Cancels all `open` slots assigned to an agent within a tenant (used when an agent is deactivated).
   */
  public async cancelOpenByAgent(
    tenantId: string,
    agentId: string,
    executor: DbOrTx = db,
  ): Promise<number> {
    const updated = await executor
      .update(viewingSlots)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(viewingSlots.tenantId, tenantId),
          eq(viewingSlots.agentId, agentId),
          eq(viewingSlots.status, 'open'),
        ),
      )
      .returning({ id: viewingSlots.id });

    return updated.length;
  }

  /**
   * Cancels all `open` slots for a listing within a tenant (used when a listing is closed or archived).
   */
  public async cancelOpenByListing(
    tenantId: string,
    listingId: string,
    executor: DbOrTx = db,
  ): Promise<number> {
    const updated = await executor
      .update(viewingSlots)
      .set({ status: 'cancelled' })
      .where(
        and(
          eq(viewingSlots.tenantId, tenantId),
          eq(viewingSlots.listingId, listingId),
          eq(viewingSlots.status, 'open'),
        ),
      )
      .returning({ id: viewingSlots.id });

    return updated.length;
  }
}

export const slotRepository = new SlotRepository();
