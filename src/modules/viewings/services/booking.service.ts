import { and, eq, gt } from 'drizzle-orm';
import { db } from '../../../db/index.js';
import { tenantMembers } from '../../../db/schema/agencies.js';
import { listings } from '../../../db/schema/listings.js';
import { deposits } from '../../../db/schema/payments.js';
import { viewingBookings, viewingSlots } from '../../../db/schema/viewings.js';
import { getContext } from '../../../shared/context/request-context.js';
import {
  ConflictError,
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableError,
  ValidationError,
} from '../../../shared/errors/index.js';
import { enqueueOutbox } from '../../../shared/events/outbox.js';
import { auditService } from '../../identity/index.js';
import { ledgerService } from '../../payments/index.js';
import { InvalidBookingTransitionError, transition } from '../domain/booking.state-machine.js';
import { decideOutcome, type CancellationActor } from '../domain/cancellation-policy.js';
import type {
  CancelBookingRequest,
  CancelBookingResponse,
  CompleteBookingResponse,
  HoldSlotResponse,
  NoShowBookingResponse,
} from '../dtos/viewing.dto.js';
import { BookingRepository } from '../repositories/booking.repository.js';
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
    private readonly bookingRepo: BookingRepository = new BookingRepository(),
    private readonly nowFn: () => Date = () => new Date(),
  ) {}

  /**
   * VWG-03: Validates business pre-conditions before reserving a 10-minute slot hold.
   */
  public async holdSlot(userId: string, slotId: string): Promise<HoldSlotResponse> {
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

  /**
   * VWG-06: Cancels a `held` or `confirmed` booking (`POST /v1/bookings/{id}/cancel`).
   */
  public async cancel(
    bookingId: string,
    input: CancelBookingRequest = {},
  ): Promise<CancelBookingResponse> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    const trimmedReason =
      input.reason !== undefined && input.reason.trim().length > 0 ? input.reason.trim() : null;

    if (trimmedReason !== null && trimmedReason.length > 300) {
      throw new ValidationError('Cancellation reason must be 300 characters or fewer');
    }

    const now = this.nowFn();

    return db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          booking: viewingBookings,
          slotStartsAt: viewingSlots.startsAt,
          slotStatus: viewingSlots.status,
        })
        .from(viewingBookings)
        .innerJoin(viewingSlots, eq(viewingBookings.slotId, viewingSlots.id))
        .where(eq(viewingBookings.id, bookingId))
        .limit(1);

      if (!row) {
        throw new NotFoundError(`Booking ${bookingId} not found`, ERROR_CODES.NOT_FOUND, {
          bookingId,
        });
      }

      const { booking, slotStartsAt, slotStatus } = row;
      const isRenter = booking.renterId === ctx.userId;
      const isTenantMember = ctx.tenantId !== undefined && ctx.tenantId === booking.tenantId;
      const isPlatformAdmin = ctx.systemRole === 'platform_admin';

      if (!isRenter && !isTenantMember && !isPlatformAdmin) {
        throw new ForbiddenError(
          'You do not have permission to cancel this booking',
          ERROR_CODES.FORBIDDEN,
        );
      }

      if (!isRenter && trimmedReason === null) {
        throw new ValidationError(
          'Cancellation reason is required when cancelled by an agent or admin',
        );
      }

      const cancelEvent = isRenter ? 'RENTER_CANCELLED' : 'AGENT_CANCELLED';

      let nextStatus: 'cancelled';
      try {
        const transitioned = transition(booking.status, cancelEvent, { now, slotStartsAt });
        if (transitioned !== 'cancelled') {
          throw new ConflictError(
            `Unexpected target status '${transitioned}'`,
            ERROR_CODES.INVALID_TRANSITION,
          );
        }
        nextStatus = transitioned;
      } catch (err: unknown) {
        if (err instanceof InvalidBookingTransitionError) {
          throw new ConflictError(err.message, ERROR_CODES.INVALID_TRANSITION, {
            currentStatus: booking.status,
            event: cancelEvent,
          });
        }
        throw err;
      }

      const actorRole: CancellationActor = isRenter
        ? 'renter'
        : isTenantMember && ctx.tenantRole === 'agent'
          ? 'agent'
          : 'admin';

      const decision = decideOutcome({ cancelledBy: actorRole, startsAt: slotStartsAt, now });

      await this.bookingRepo.updateStatus(
        tx,
        booking.id,
        booking.status,
        nextStatus,
        ctx.userId,
        trimmedReason ?? 'Cancelled by renter',
      );

      if (
        (slotStatus === 'held' || slotStatus === 'booked') &&
        slotStartsAt.getTime() > now.getTime()
      ) {
        await tx
          .update(viewingSlots)
          .set({ status: 'open' })
          .where(eq(viewingSlots.id, booking.slotId));
      }

      const [succeededDeposit] = await tx
        .select()
        .from(deposits)
        .where(and(eq(deposits.bookingId, booking.id), eq(deposits.status, 'succeeded')))
        .limit(1);

      let refundedOrForfeitedAmount = 0;

      if (succeededDeposit) {
        refundedOrForfeitedAmount = succeededDeposit.amountRwf;

        if (decision === 'refund') {
          await tx
            .update(deposits)
            .set({ status: 'refunded', updatedAt: now })
            .where(eq(deposits.id, succeededDeposit.id));

          await ledgerService.postRefund(tx, {
            depositId: succeededDeposit.id,
            amountRwf: succeededDeposit.amountRwf,
            description: `Deposit refunded on booking ${booking.id} cancellation`,
          });
        } else {
          await tx
            .update(deposits)
            .set({ status: 'forfeited', updatedAt: now })
            .where(eq(deposits.id, succeededDeposit.id));

          await ledgerService.postForfeit(tx, {
            depositId: succeededDeposit.id,
            tenantId: booking.tenantId,
            amountRwf: succeededDeposit.amountRwf,
            description: `Deposit forfeited on late renter cancellation (< 24h) for booking ${booking.id}`,
          });
        }
      }

      await auditService.record(
        {
          action: 'booking.cancelled',
          entityType: 'booking',
          entityId: booking.id,
          actorId: ctx.userId,
          tenantId: booking.tenantId,
          metadata: {
            cancelledBy: actorRole,
            decision,
            amountRwf: refundedOrForfeitedAmount,
            ...(trimmedReason !== null ? { reason: trimmedReason } : {}),
          },
        },
        tx,
      );

      await enqueueOutbox(tx, {
        aggregateType: 'booking',
        aggregateId: booking.id,
        eventType: 'booking.cancelled',
        payload: {
          bookingId: booking.id,
          renterId: booking.renterId,
          tenantId: booking.tenantId,
          cancelledBy: actorRole,
          decision,
          amountRwf: refundedOrForfeitedAmount,
          ...(trimmedReason !== null ? { reason: trimmedReason } : {}),
        },
      });

      if (booking.status === 'held') {
        await this.reservationSvc.release(booking.slotId, booking.renterId);
      }

      return {
        status: 'cancelled',
        refund: { decision, amountRwf: refundedOrForfeitedAmount },
      };
    });
  }

  /**
   * VWG-07: Marks a `confirmed` viewing as `completed` (`POST /v1/bookings/{id}/complete`).
   */
  public async complete(bookingId: string): Promise<CompleteBookingResponse> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    const now = this.nowFn();

    return db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          booking: viewingBookings,
          slotStartsAt: viewingSlots.startsAt,
        })
        .from(viewingBookings)
        .innerJoin(viewingSlots, eq(viewingBookings.slotId, viewingSlots.id))
        .where(eq(viewingBookings.id, bookingId))
        .limit(1);

      if (!row) {
        throw new NotFoundError(`Booking ${bookingId} not found`, ERROR_CODES.NOT_FOUND, {
          bookingId,
        });
      }

      const { booking, slotStartsAt } = row;
      const isTenantMember = ctx.tenantId !== undefined && ctx.tenantId === booking.tenantId;
      const isPlatformAdmin = ctx.systemRole === 'platform_admin';

      if (!isTenantMember && !isPlatformAdmin) {
        throw new ForbiddenError(
          'Only tenant workspace members or platform admins can complete a viewing',
          ERROR_CODES.FORBIDDEN,
        );
      }

      let nextStatus: 'completed';
      try {
        const transitioned = transition(booking.status, 'MARK_COMPLETED', { now, slotStartsAt });
        if (transitioned !== 'completed') {
          throw new ConflictError(
            `Unexpected target status '${transitioned}'`,
            ERROR_CODES.INVALID_TRANSITION,
          );
        }
        nextStatus = transitioned;
      } catch (err: unknown) {
        if (err instanceof InvalidBookingTransitionError) {
          if (err.code === 'TOO_EARLY') {
            throw new ConflictError(err.message, ERROR_CODES.TOO_EARLY, {
              slotStartsAt: slotStartsAt.toISOString(),
            });
          }
          throw new ConflictError(err.message, ERROR_CODES.INVALID_TRANSITION, {
            currentStatus: booking.status,
            event: 'MARK_COMPLETED',
          });
        }
        throw err;
      }

      await this.bookingRepo.updateStatus(
        tx,
        booking.id,
        booking.status,
        nextStatus,
        ctx.userId,
        'Viewing completed',
      );

      const [succeededDeposit] = await tx
        .select()
        .from(deposits)
        .where(and(eq(deposits.bookingId, booking.id), eq(deposits.status, 'succeeded')))
        .limit(1);

      if (succeededDeposit) {
        await tx
          .update(deposits)
          .set({ status: 'refunded', updatedAt: now })
          .where(eq(deposits.id, succeededDeposit.id));

        await ledgerService.postRefund(tx, {
          depositId: succeededDeposit.id,
          amountRwf: succeededDeposit.amountRwf,
          description: `Deposit refunded upon completion of viewing ${booking.id}`,
        });
      }

      await auditService.record(
        {
          action: 'booking.completed',
          entityType: 'booking',
          entityId: booking.id,
          actorId: ctx.userId,
          tenantId: booking.tenantId,
          metadata: {
            depositId: succeededDeposit?.id ?? null,
            refundedRwf: succeededDeposit?.amountRwf ?? 0,
          },
        },
        tx,
      );

      await enqueueOutbox(tx, {
        aggregateType: 'booking',
        aggregateId: booking.id,
        eventType: 'booking.completed',
        payload: {
          bookingId: booking.id,
          renterId: booking.renterId,
          tenantId: booking.tenantId,
          refundedRwf: succeededDeposit?.amountRwf ?? 0,
        },
      });

      return { status: 'completed' };
    });
  }

  /**
   * VWG-08: Marks a `confirmed` viewing as `no_show` (`POST /v1/bookings/{id}/no-show`).
   */
  public async markNoShow(bookingId: string): Promise<NoShowBookingResponse> {
    const ctx = getContext();
    if (!ctx?.userId) {
      throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHENTICATED);
    }

    const now = this.nowFn();

    return db.transaction(async (tx) => {
      const [row] = await tx
        .select({
          booking: viewingBookings,
          slotStartsAt: viewingSlots.startsAt,
        })
        .from(viewingBookings)
        .innerJoin(viewingSlots, eq(viewingBookings.slotId, viewingSlots.id))
        .where(eq(viewingBookings.id, bookingId))
        .limit(1);

      if (!row) {
        throw new NotFoundError(`Booking ${bookingId} not found`, ERROR_CODES.NOT_FOUND, {
          bookingId,
        });
      }

      const { booking, slotStartsAt } = row;
      const isTenantMember = ctx.tenantId !== undefined && ctx.tenantId === booking.tenantId;
      const isPlatformAdmin = ctx.systemRole === 'platform_admin';

      if (!isTenantMember && !isPlatformAdmin) {
        throw new ForbiddenError(
          'Only tenant workspace members or platform admins can record a no-show',
          ERROR_CODES.FORBIDDEN,
        );
      }

      let nextStatus: 'no_show';
      try {
        const transitioned = transition(booking.status, 'MARK_NO_SHOW', { now, slotStartsAt });
        if (transitioned !== 'no_show') {
          throw new ConflictError(
            `Unexpected target status '${transitioned}'`,
            ERROR_CODES.INVALID_TRANSITION,
          );
        }
        nextStatus = transitioned;
      } catch (err: unknown) {
        if (err instanceof InvalidBookingTransitionError) {
          if (err.code === 'TOO_EARLY') {
            throw new ConflictError(err.message, ERROR_CODES.TOO_EARLY, {
              earliestAllowedAt: new Date(slotStartsAt.getTime() + 15 * 60 * 1000).toISOString(),
            });
          }
          throw new ConflictError(err.message, ERROR_CODES.INVALID_TRANSITION, {
            currentStatus: booking.status,
            event: 'MARK_NO_SHOW',
          });
        }
        throw err;
      }

      await this.bookingRepo.updateStatus(
        tx,
        booking.id,
        booking.status,
        nextStatus,
        ctx.userId,
        'Renter did not show up within 15 minutes of slot start',
      );

      const [succeededDeposit] = await tx
        .select()
        .from(deposits)
        .where(and(eq(deposits.bookingId, booking.id), eq(deposits.status, 'succeeded')))
        .limit(1);

      if (succeededDeposit) {
        await tx
          .update(deposits)
          .set({ status: 'forfeited', updatedAt: now })
          .where(eq(deposits.id, succeededDeposit.id));

        await ledgerService.postForfeit(tx, {
          depositId: succeededDeposit.id,
          tenantId: booking.tenantId,
          amountRwf: succeededDeposit.amountRwf,
          description: `Deposit forfeited to agency on renter no-show for booking ${booking.id}`,
        });
      }

      await auditService.record(
        {
          action: 'booking.no_show',
          entityType: 'booking',
          entityId: booking.id,
          actorId: ctx.userId,
          tenantId: booking.tenantId,
          metadata: {
            depositId: succeededDeposit?.id ?? null,
            forfeitedRwf: succeededDeposit?.amountRwf ?? 0,
          },
        },
        tx,
      );

      await enqueueOutbox(tx, {
        aggregateType: 'booking',
        aggregateId: booking.id,
        eventType: 'booking.no_show',
        payload: {
          bookingId: booking.id,
          renterId: booking.renterId,
          tenantId: booking.tenantId,
          forfeitedRwf: succeededDeposit?.amountRwf ?? 0,
        },
      });

      return { status: 'no_show' };
    });
  }
}

export const bookingService = new BookingService();
