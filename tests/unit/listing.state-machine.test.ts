import { describe, expect, it } from 'vitest';
import {
  InvalidTransitionError,
  LISTING_EVENTS,
  LISTING_STATUSES,
  transition,
  type ListingEvent,
  type ListingStatus,
} from '../../src/modules/listings/domain/listing.state-machine.js';

const ALLOWED_TRANSITIONS: ReadonlyArray<{
  current: ListingStatus;
  event: ListingEvent;
  expected: ListingStatus;
}> = [
  { current: 'draft', event: 'SUBMIT', expected: 'pending_review' },
  { current: 'pending_review', event: 'APPROVE', expected: 'published' },
  { current: 'pending_review', event: 'REJECT', expected: 'rejected' },
  { current: 'rejected', event: 'SUBMIT', expected: 'pending_review' },
  { current: 'published', event: 'SENSITIVE_EDIT', expected: 'pending_review' },
  { current: 'published', event: 'CLOSE', expected: 'closed' },
  { current: 'closed', event: 'ARCHIVE', expected: 'archived' },
];

describe('Listing State Machine (LST-03)', () => {
  it.each(ALLOWED_TRANSITIONS)(
    'transitions $current -> $expected on $event',
    ({ current, event, expected }) => {
      expect(transition(current, event)).toBe(expected);
    },
  );

  it('throws InvalidTransitionError for every forbidden (status, event) pair', () => {
    const allowedSet = new Set(
      ALLOWED_TRANSITIONS.map((entry) => `${entry.current}:${entry.event}`),
    );

    const forbiddenPairs: Array<{ current: ListingStatus; event: ListingEvent }> = [];
    for (const current of LISTING_STATUSES) {
      for (const event of LISTING_EVENTS) {
        if (!allowedSet.has(`${current}:${event}`)) {
          forbiddenPairs.push({ current, event });
        }
      }
    }

    expect(forbiddenPairs).toHaveLength(29);

    for (const { current, event } of forbiddenPairs) {
      expect(() => transition(current, event)).toThrow(InvalidTransitionError);
    }
  });
});
