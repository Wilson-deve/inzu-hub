import type { BookingStatus } from '../domain/booking.state-machine.js';

export type ViewingSlotStatus = 'open' | 'held' | 'booked' | 'closed' | 'cancelled';

export interface CreateSlotRequest {
  /**
   * ISO 8601 timestamp (at least 2 hours in the future)
   */
  startsAt: string;
  /**
   * ISO 8601 timestamp (15-120 minutes after startsAt)
   */
  endsAt: string;
  /**
   * Whole RWF (0 - 100000), defaults to tenant default
   * @isInt
   * @minimum 0
   * @maximum 100000
   */
  depositRwf?: number;
  /**
   * Tenant admin only; defaults to caller
   */
  agentId?: string;
}

export interface ViewingSlotResponse {
  id: string;
  listingId: string;
  tenantId: string;
  agentId: string;
  startsAt: string;
  endsAt: string;
  depositRwf: number;
  status: ViewingSlotStatus;
  createdAt: string;
}

export interface PublicViewingSlotItem {
  id: string;
  startsAt: string;
  endsAt: string;
  depositRwf: number;
}

export interface ListSlotsQuery {
  /**
   * ISO 8601 timestamp (defaults to now)
   */
  from?: string;
  /**
   * ISO 8601 timestamp (defaults to +14 days, max 30 days after from)
   */
  to?: string;
}

export type BookingQueryScope = 'mine' | 'tenant';

export interface ListBookingsQuery {
  /**
   * Scope of bookings: 'mine' (default) or 'tenant' (tenant members only)
   */
  scope?: BookingQueryScope;
  /**
   * Comma-separated list of statuses: held,confirmed,completed,cancelled,expired,no_show
   */
  status?: string;
  /**
   * ISO 8601 filter on slot startsAt >= from
   */
  from?: string;
  /**
   * ISO 8601 filter on slot startsAt <= to
   */
  to?: string;
  /**
   * @isInt
   * @minimum 1
   * @maximum 50
   */
  limit?: number;
  cursor?: string;
}

export interface BookingListItemResponse {
  id: string;
  status: BookingStatus;
  slot: {
    startsAt: string;
    endsAt: string;
  };
  listing: {
    id: string;
    title: string;
    district: string;
  };
  renter: {
    fullName: string;
    /**
     * Only included when booking.status === 'confirmed' AND caller is a tenant member
     */
    phone?: string;
  };
  deposit: {
    status: string;
    amountRwf: number;
  };
}

export interface BookingHistoryItemDto {
  id: string;
  fromStatus: string | null;
  toStatus: string;
  actorId: string | null;
  reason: string | null;
  createdAt: string;
}

export interface ViewingBookingDetailResponse extends BookingListItemResponse {
  slotId: string;
  listingId: string;
  tenantId: string;
  renterId: string;
  holdExpiresAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  history: BookingHistoryItemDto[];
}

export interface HoldSlotResponse {
  bookingId: string;
  status: 'held';
  holdExpiresAt: string;
  depositRwf: number;
}

export interface CancelBookingRequest {
  /**
   * Optional for renter; required (1-300 chars) when cancelled by a tenant member or platform admin
   * @maxLength 300
   */
  reason?: string;
}

export interface CancelBookingResponse {
  status: 'cancelled';
  refund: {
    decision: 'refund' | 'forfeit';
    amountRwf: number;
  };
}

export interface CompleteBookingResponse {
  status: 'completed';
}

export interface NoShowBookingResponse {
  status: 'no_show';
}
