import { describe, expect, it } from 'vitest';
import { decideOutcome } from '../../src/modules/viewings/domain/cancellation-policy.js';

describe('Viewing Cancellation Policy (VWG-06)', () => {
  const startsAt = new Date('2026-12-25T14:00:00.000Z');

  it("returns 'refund' when renter cancels 24 hours or more before start", () => {
    // Exactly 24h before start -> refund
    const exactly24hBefore = new Date('2026-12-24T14:00:00.000Z');
    expect(decideOutcome({ cancelledBy: 'renter', startsAt, now: exactly24hBefore })).toBe(
      'refund',
    );

    // 36h before start -> refund
    const thirtySixHoursBefore = new Date('2026-12-24T02:00:00.000Z');
    expect(decideOutcome({ cancelledBy: 'renter', startsAt, now: thirtySixHoursBefore })).toBe(
      'refund',
    );
  });

  it("returns 'forfeit' when renter cancels less than 24 hours before start", () => {
    // 23h 59m 59s before start -> forfeit
    const justUnder24h = new Date('2026-12-24T14:00:01.000Z');
    expect(decideOutcome({ cancelledBy: 'renter', startsAt, now: justUnder24h })).toBe('forfeit');

    // 1 hour before start -> forfeit
    const oneHourBefore = new Date('2026-12-25T13:00:00.000Z');
    expect(decideOutcome({ cancelledBy: 'renter', startsAt, now: oneHourBefore })).toBe('forfeit');
  });

  it("always returns 'refund' when cancelled by an agent or tenant admin regardless of notice", () => {
    const thirtyMinutesBefore = new Date('2026-12-25T13:30:00.000Z');

    expect(decideOutcome({ cancelledBy: 'agent', startsAt, now: thirtyMinutesBefore })).toBe(
      'refund',
    );

    expect(decideOutcome({ cancelledBy: 'admin', startsAt, now: thirtyMinutesBefore })).toBe(
      'refund',
    );
  });

  it('respects custom freeCancellationHours policy configuration', () => {
    // 10 hours before start: forfeit under default 24h, refund under custom 6h policy
    const tenHoursBefore = new Date('2026-12-25T04:00:00.000Z');

    expect(
      decideOutcome(
        { cancelledBy: 'renter', startsAt, now: tenHoursBefore },
        { freeCancellationHours: 6 },
      ),
    ).toBe('refund');

    expect(
      decideOutcome(
        { cancelledBy: 'renter', startsAt, now: tenHoursBefore },
        { freeCancellationHours: 12 },
      ),
    ).toBe('forfeit');
  });
});
