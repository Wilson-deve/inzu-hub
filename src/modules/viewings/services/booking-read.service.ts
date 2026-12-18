import { eq, inArray } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { users } from '../../../db/schema/identity.js';
import { listings } from '../../../db/schema/listings.js';
import { viewingSlots } from '../../../db/schema/viewings.js';
import type { BookingStatus } from '../domain/booking.state-machine.js';
import { getContext } from '../../../shared/context/request-context.js';
import {
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type { Page } from '../../../shared/utils/pagination.js';
import type {
  BookingListItemResponse,
  ListBookingsQuery,
  ViewingBookingDetailResponse,
} from '../dtos/viewing.dto.js';
import { BookingRepository, type BookingScope } from '../repositories/booking.repository.js';

const BOOKING_STATUSES: BookingStatus[] = [
  'held',
  'confirmed',
  'completed',
  'cancelled',
  'expired',
  'no_show',
];

function validateBookingStatuses(statusString: string): BookingStatus[] {
  const tokens = statusString.split(',').map((s) => s.trim());
  const invalid = tokens.filter((t) => !BOOKING_STATUSES.includes(t as BookingStatus));
  if (invalid.length > 0) {
    throw new ValidationError(`Invalid status values: ${invalid.join(', ')}`);
  }
  return tokens as BookingStatus[];
}

export class BookingReadService {
  constructor(private readonly bookingRepo: BookingRepository = new BookingRepository()) {}

  public async list(query: ListBookingsQuery = {}): Promise<Page<BookingListItemResponse>> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    const scope = query.scope ?? 'mine';

    if (scope === 'tenant') {
      if (!ctx.tenantId) {
        throw new ForbiddenError(
          'Active workspace membership required for tenant scope',
          ERROR_CODES.FORBIDDEN,
        );
      }
    }

    const limit = query.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50');
    }

    // Parse status filter
    const statusFilter: BookingStatus[] | undefined = query.status
      ? validateBookingStatuses(query.status)
      : undefined;

    // Parse date filters
    const fromDate = query.from ? new Date(query.from) : undefined;
    const toDate = query.to ? new Date(query.to) : undefined;

    if (fromDate && Number.isNaN(fromDate.getTime())) {
      throw new ValidationError('Invalid from date');
    }
    if (toDate && Number.isNaN(toDate.getTime())) {
      throw new ValidationError('Invalid to date');
    }

    // Build the scope for the repository
    const repoScope: BookingScope =
      scope === 'tenant' && ctx.tenantId
        ? {
            type: 'tenant',
            tenantId: ctx.tenantId,
            ...(ctx.tenantRole === 'agent' ? { agentId: ctx.userId } : {}),
          }
        : { type: 'renter', renterId: ctx.userId };

    // Fetch bookings from repository
    const page = await this.bookingRepo.list(
      repoScope,
      {
        ...(statusFilter ? { statuses: statusFilter } : {}),
      },
      query.cursor,
      limit,
    );

    // Now hydrate with slot, listing, and renter data
    const slotIds = [...new Set(page.items.map((b) => b.slotId))];
    const listingIds = [...new Set(page.items.map((b) => b.listingId))];
    const renterIds = [...new Set(page.items.map((b) => b.renterId))];

    // Fetch slots
    const slotsData = await db
      .select({
        id: viewingSlots.id,
        startsAt: viewingSlots.startsAt,
        endsAt: viewingSlots.endsAt,
        depositRwf: viewingSlots.depositRwf,
      })
      .from(viewingSlots)
      .where(inArray(viewingSlots.id, slotIds.length > 0 ? slotIds : ['']));

    const slotsById = new Map(slotsData.map((s) => [s.id, s]));

    // Fetch listings
    const listingsData = await db
      .select({
        id: listings.id,
        title: listings.title,
        district: listings.district,
      })
      .from(listings)
      .where(inArray(listings.id, listingIds.length > 0 ? listingIds : ['']));

    const listingsById = new Map(listingsData.map((l) => [l.id, l]));

    // Fetch renters
    const rentersData = await db
      .select({
        id: users.id,
        fullName: users.fullName,
        phone: users.phone,
      })
      .from(users)
      .where(inArray(users.id, renterIds.length > 0 ? renterIds : ['']));

    const rentersById = new Map(rentersData.map((r) => [r.id, r]));

    // Apply date filters on startsAt
    let filteredItems = page.items;
    if (fromDate || toDate) {
      filteredItems = filteredItems.filter((booking) => {
        const slot = slotsById.get(booking.slotId);
        if (!slot) return false;
        if (fromDate && slot.startsAt < fromDate) return false;
        if (toDate && slot.startsAt > toDate) return false;
        return true;
      });
    }

    // Map to response DTOs
    const items = filteredItems.map((booking) => {
      const slot = slotsById.get(booking.slotId);
      const listing = listingsById.get(booking.listingId);
      const renter = rentersById.get(booking.renterId);

      const isTenantMember = ctx.tenantId !== undefined && ctx.tenantId === booking.tenantId;
      const canSeePhone = booking.status === 'confirmed' && isTenantMember;

      return {
        id: booking.id,
        status: booking.status,
        slot: {
          startsAt: slot?.startsAt.toISOString() ?? '',
          endsAt: slot?.endsAt.toISOString() ?? '',
        },
        listing: {
          id: listing?.id ?? '',
          title: listing?.title ?? '',
          district: listing?.district ?? '',
        },
        renter: {
          fullName: renter?.fullName ?? '',
          ...(canSeePhone && renter?.phone ? { phone: renter.phone } : {}),
        },
        deposit: {
          status: booking.status === 'held' ? 'pending' : 'paid',
          amountRwf: slot?.depositRwf ?? 0,
        },
      };
    });

    return {
      items,
      nextCursor: page.nextCursor,
    };
  }

  public async getById(id: string): Promise<ViewingBookingDetailResponse> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    const record = await this.bookingRepo.findWithHistory(id);
    if (!record) {
      throw new NotFoundError(`Booking ${id} not found`, ERROR_CODES.NOT_FOUND, { id });
    }

    const { booking, history } = record;
    const isRenter = booking.renterId === ctx.userId;
    const isTenantMember = ctx.tenantId !== undefined && ctx.tenantId === booking.tenantId;
    const isPlatformAdmin = ctx.systemRole === 'platform_admin';

    if (!isRenter && !isTenantMember && !isPlatformAdmin) {
      throw new ForbiddenError(
        'You do not have permission to view this booking',
        ERROR_CODES.FORBIDDEN,
      );
    }

    // Fetch slot
    const [slot] = await db
      .select({
        id: viewingSlots.id,
        startsAt: viewingSlots.startsAt,
        endsAt: viewingSlots.endsAt,
        depositRwf: viewingSlots.depositRwf,
      })
      .from(viewingSlots)
      .where(eq(viewingSlots.id, booking.slotId))
      .limit(1);

    // Fetch listing
    const [listing] = await db
      .select({
        id: listings.id,
        title: listings.title,
        district: listings.district,
      })
      .from(listings)
      .where(eq(listings.id, booking.listingId))
      .limit(1);

    // Fetch renter
    const [renter] = await db
      .select({
        id: users.id,
        fullName: users.fullName,
        phone: users.phone,
      })
      .from(users)
      .where(eq(users.id, booking.renterId))
      .limit(1);

    const canSeePhone = booking.status === 'confirmed' && isTenantMember;

    return {
      id: booking.id,
      slotId: booking.slotId,
      listingId: booking.listingId,
      tenantId: booking.tenantId,
      renterId: booking.renterId,
      status: booking.status,
      slot: {
        startsAt: slot?.startsAt.toISOString() ?? '',
        endsAt: slot?.endsAt.toISOString() ?? '',
      },
      listing: {
        id: listing?.id ?? '',
        title: listing?.title ?? '',
        district: listing?.district ?? '',
      },
      renter: {
        fullName: renter?.fullName ?? '',
        ...(canSeePhone && renter?.phone ? { phone: renter.phone } : {}),
      },
      deposit: {
        status: booking.status === 'held' ? 'pending' : 'paid',
        amountRwf: slot?.depositRwf ?? 0,
      },
      holdExpiresAt: booking.holdExpiresAt ? booking.holdExpiresAt.toISOString() : null,
      cancelledBy: booking.cancelledBy,
      cancelReason: booking.cancelReason,
      completedAt: booking.completedAt ? booking.completedAt.toISOString() : null,
      createdAt: booking.createdAt.toISOString(),
      updatedAt: booking.updatedAt.toISOString(),
      history: history.map((entry) => ({
        id: entry.id,
        fromStatus: entry.fromStatus,
        toStatus: entry.toStatus,
        actorId: entry.actorId,
        reason: entry.reason,
        createdAt: entry.createdAt.toISOString(),
      })),
    };
  }
}

export const bookingReadService = new BookingReadService();
