import { describe, expect, it } from 'vitest';
import {
  BOOKING_EVENTS,
  BOOKING_STATUSES,
  InvalidBookingTransitionError,
  transition,
  type BookingEvent,
  type BookingStatus,
} from '../../src/modules/viewings/domain/booking.state-machine.js';

const slotStart = new Date('2026-12-20T10:00:00.000Z');
const beforeStartCtx = {
  now: new Date('2026-12-20T09:59:59.000Z'),
  slotStartsAt: slotStart,
};
const afterStartCtx = {
  now: new Date('2026-12-20T10:15:00.000Z'),
  slotStartsAt: slotStart,
};

const ALLOWED_TRANSITIONS: ReadonlyArray<{
  current: BookingStatus;
  event: BookingEvent;
  expected: BookingStatus;
}> = [
  { current: 'held', event: 'DEPOSIT_SUCCEEDED', expected: 'confirmed' },
  { current: 'held', event: 'HOLD_EXPIRED', expected: 'expired' },
  { current: 'held', event: 'RENTER_CANCELLED', expected: 'cancelled' },
  { current: 'confirmed', event: 'MARK_COMPLETED', expected: 'completed' },
  { current: 'confirmed', event: 'MARK_NO_SHOW', expected: 'no_show' },
  { current: 'confirmed', event: 'RENTER_CANCELLED', expected: 'cancelled' },
  { current: 'confirmed', event: 'AGENT_CANCELLED', expected: 'cancelled' },
];

describe('Booking State Machine (VWG-11)', () => {
  it.each(ALLOWED_TRANSITIONS)(
    'transitions $current -> $expected on $event when context time is valid',
    ({ current, event, expected }) => {
      expect(transition(current, event, afterStartCtx)).toBe(expected);
    },
  );

  it('allows MARK_COMPLETED exactly at or after slotStartsAt, and throws TOO_EARLY before slotStartsAt', () => {
    expect(
      transition('confirmed', 'MARK_COMPLETED', { now: slotStart, slotStartsAt: slotStart }),
    ).toBe('completed');

    expect(() => transition('confirmed', 'MARK_COMPLETED', beforeStartCtx)).toThrow(
      InvalidBookingTransitionError,
    );

    try {
      transition('confirmed', 'MARK_COMPLETED', beforeStartCtx);
    } catch (err: unknown) {
      expect(err).toMatchObject({
        code: 'TOO_EARLY',
        current: 'confirmed',
        event: 'MARK_COMPLETED',
      });
    }
  });

  it('throws InvalidBookingTransitionError (INVALID_TRANSITION) for every forbidden (status, event) pair', () => {
    const allowedSet = new Set(
      ALLOWED_TRANSITIONS.map((entry) => `${entry.current}:${entry.event}`),
    );

    const forbiddenPairs: Array<{ current: BookingStatus; event: BookingEvent }> = [];
    for (const current of BOOKING_STATUSES) {
      for (const event of BOOKING_EVENTS) {
        if (!allowedSet.has(`${current}:${event}`)) {
          forbiddenPairs.push({ current, event });
        }
      }
    }

    expect(forbiddenPairs).toHaveLength(29);

    for (const { current, event } of forbiddenPairs) {
      expect(() => transition(current, event, afterStartCtx)).toThrow(
        InvalidBookingTransitionError,
      );

      try {
        transition(current, event, afterStartCtx);
      } catch (err: unknown) {
        expect(err).toMatchObject({
          code: 'INVALID_TRANSITION',
          current,
          event,
        });
      }
    }
  });
});
