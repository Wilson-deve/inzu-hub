import { and, eq, gt } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { tenantMembers } from '../../../db/schema/agencies.js';
import { listings } from '../../../db/schema/listings.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
} from '../../../shared/errors/index.js';
import { ReservationService } from './reservation.service.js';

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;
const MAX_ACTIVE_HOLDS = 2;

export interface HoldSlotContextData {
  slotId: string;
  slotStatus: string;
  startsAt: Date;
  endsAt: Date;
  depositRwf: number;
  listingId: string;
  listingStatus: string;
  tenantId: string;
}

export interface BookingHoldDeps {
  getSlotWithListing(slotId: string): Promise<HoldSlotContextData | null>;
  isMemberOfTenant(tenantId: string, userId: string): Promise<boolean>;
  countActiveHolds(userId: string, now: Date): Promise<number>;
}

const defaultDeps: BookingHoldDeps = {
  async getSlotWithListing(slotId: string): Promise<HoldSlotContextData | null> {
    const [row] = await db
      .select({
        slotId: viewingSlots.id,
        slotStatus: viewingSlots.status,
        startsAt: viewingSlots.startsAt,
        endsAt: viewingSlots.endsAt,
        depositRwf: viewingSlots.depositRwf,
        listingId: listings.id,
        listingStatus: listings.status,
        tenantId: listings.tenantId,
      })
      .from(viewingSlots)
      .innerJoin(listings, eq(viewingSlots.listingId, listings.id))
      .where(eq(viewingSlots.id, slotId))
      .limit(1);

    return row ?? null;
  },

  async isMemberOfTenant(tenantId: string, userId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: tenantMembers.id })
      .from(tenantMembers)
      .where(and(eq(tenantMembers.tenantId, tenantId), eq(tenantMembers.userId, userId)))
      .limit(1);

    return row !== undefined;
  },

  async countActiveHolds(userId: string, now: Date): Promise<number> {
    const rows = await db
      .select({ id: viewingBookings.id })
      .from(viewingBookings)
      .where(
        and(
          eq(viewingBookings.renterId, userId),
          eq(viewingBookings.status, 'held'),
          gt(viewingBookings.holdExpiresAt, now),
        ),
      );

    return rows.length;
  },
};

export class BookingService {
  constructor(
    private readonly reservationSvc: ReservationService = new ReservationService(),
    private readonly deps: BookingHoldDeps = defaultDeps,
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  /**
   * VWG-03: Validates business pre-conditions before reserving a 10-minute slot hold:
   * 1. Slot exists (`404 NOT_FOUND`) and listing is `'published'` (`409 LISTING_NOT_PUBLISHED`).
   * 2. Slot is `'open'` (`409 SLOT_UNAVAILABLE`) and starts > 2 hours from now (`422 SLOT_TOO_SOON`).
   * 3. Caller is not a member of the listing's tenant (`403 OWN_LISTING`).
   * 4. Caller has fewer than 2 active holds (`409 TOO_MANY_HOLDS`).
   */
  public async holdSlot(
    userId: string,
    slotId: string,
  ): Promise<{
    bookingId: string;
    status: 'held';
    holdExpiresAt: string;
    depositRwf: number;
  }> {
    const info = await this.deps.getSlotWithListing(slotId);
    if (!info) {
      throw new NotFoundError(`Viewing slot ${slotId} not found`, ERROR_CODES.NOT_FOUND, {
        slotId,
      });
    }

    if (info.listingStatus !== 'published') {
      throw new ConflictError(
        'Cannot reserve a viewing slot for an unpublished listing',
        ERROR_CODES.LISTING_NOT_PUBLISHED,
        { listingId: info.listingId, status: info.listingStatus },
      );
    }

    if (info.slotStatus !== 'open') {
      throw new ConflictError(
        'This viewing slot is no longer available',
        ERROR_CODES.SLOT_UNAVAILABLE,
        { slotId },
      );
    }

    const now = this.nowFn();
    if (info.startsAt.getTime() <= now.getTime() + TWO_HOURS_MS) {
      throw new UnprocessableError(
        'Viewing slot must start more than 2 hours from now',
        ERROR_CODES.SLOT_TOO_SOON,
        { slotId },
      );
    }

    const isOwnTenantMember = await this.deps.isMemberOfTenant(info.tenantId, userId);
    if (isOwnTenantMember) {
      throw new ForbiddenError(
        "Members of the listing's workspace cannot book viewing holds on their own listing",
        ERROR_CODES.OWN_LISTING,
      );
    }

    const activeHolds = await this.deps.countActiveHolds(userId, now);
    if (activeHolds >= MAX_ACTIVE_HOLDS) {
      throw new ConflictError(
        'You already have the maximum of 2 active viewing holds',
        ERROR_CODES.TOO_MANY_HOLDS,
      );
    }

    const booking = await this.reservationSvc.hold(slotId, userId);
    if (!booking.holdExpiresAt) {
      throw new ConflictError(
        'Viewing hold could not be assigned an expiration time',
        ERROR_CODES.SLOT_UNAVAILABLE,
        { bookingId: booking.id, slotId },
      );
    }

    return {
      bookingId: booking.id,
      status: 'held',
      holdExpiresAt: booking.holdExpiresAt.toISOString(),
      depositRwf: info.depositRwf,
    };
  }
}

export const bookingService = new BookingService();
