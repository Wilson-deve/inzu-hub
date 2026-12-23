export const BOOKING_STATUSES = [
  'held',
  'confirmed',
  'completed',
  'cancelled',
  'expired',
  'no_show',
] as const;

export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const BOOKING_EVENTS = [
  'DEPOSIT_SUCCEEDED',
  'HOLD_EXPIRED',
  'RENTER_CANCELLED',
  'AGENT_CANCELLED',
  'MARK_COMPLETED',
  'MARK_NO_SHOW',
] as const;

export type BookingEvent = (typeof BOOKING_EVENTS)[number];

export interface BookingTransitionContext {
  now: Date;
  slotStartsAt: Date;
}

export type BookingTransitionErrorCode = 'INVALID_TRANSITION' | 'TOO_EARLY';

export class InvalidBookingTransitionError extends Error {
  public readonly code: BookingTransitionErrorCode;
  public readonly current: BookingStatus;
  public readonly event: BookingEvent;

  constructor(
    current: BookingStatus,
    event: BookingEvent,
    code: BookingTransitionErrorCode = 'INVALID_TRANSITION',
    message?: string,
  ) {
    super(message ?? `Cannot transition booking from '${current}' on event '${event}'`);
    this.name = 'InvalidBookingTransitionError';
    this.code = code;
    this.current = current;
    this.event = event;
  }
}

const TRANSITION_TABLE: Readonly<
  Record<BookingStatus, Readonly<Partial<Record<BookingEvent, BookingStatus>>>>
> = {
  held: {
    DEPOSIT_SUCCEEDED: 'confirmed',
    HOLD_EXPIRED: 'expired',
    RENTER_CANCELLED: 'cancelled',
  },
  confirmed: {
    MARK_COMPLETED: 'completed',
    MARK_NO_SHOW: 'no_show',
    RENTER_CANCELLED: 'cancelled',
    AGENT_CANCELLED: 'cancelled',
  },
  completed: {},
  cancelled: {},
  expired: {},
  no_show: {},
};

/**
 * Pure state-machine transition function for viewing bookings (`VWG-11`).
 * Enforces allowed state transitions and rejects `MARK_COMPLETED` before `slotStartsAt` with `TOO_EARLY`.
 */
export function transition(
  current: BookingStatus,
  event: BookingEvent,
  ctx: BookingTransitionContext,
): BookingStatus {
  const nextStatus = TRANSITION_TABLE[current][event];
  if (!nextStatus) {
    throw new InvalidBookingTransitionError(current, event, 'INVALID_TRANSITION');
  }

  if (event === 'MARK_COMPLETED' && ctx.now.getTime() < ctx.slotStartsAt.getTime()) {
    throw new InvalidBookingTransitionError(
      current,
      event,
      'TOO_EARLY',
      'Cannot mark a viewing booking as completed before the slot starts',
    );
  }

  if (event === 'MARK_NO_SHOW' && ctx.now.getTime() < ctx.slotStartsAt.getTime() + 15 * 60 * 1000) {
    throw new InvalidBookingTransitionError(
      current,
      event,
      'TOO_EARLY',
      'Cannot mark a no-show until 15 minutes after the slot starts',
    );
  }

  return nextStatus;
}
