export const LISTING_STATUSES = [
  'draft',
  'pending_review',
  'published',
  'rejected',
  'closed',
  'archived',
] as const;

export type ListingStatus = (typeof LISTING_STATUSES)[number];

export const LISTING_EVENTS = [
  'SUBMIT',
  'APPROVE',
  'REJECT',
  'SENSITIVE_EDIT',
  'CLOSE',
  'ARCHIVE',
] as const;

export type ListingEvent = (typeof LISTING_EVENTS)[number];

export class InvalidTransitionError extends Error {
  public readonly current: ListingStatus;
  public readonly event: ListingEvent;

  constructor(current: ListingStatus, event: ListingEvent) {
    super(`Cannot transition listing from '${current}' on event '${event}'`);
    this.name = 'InvalidTransitionError';
    this.current = current;
    this.event = event;
  }
}

const TRANSITION_TABLE: Readonly<
  Record<ListingStatus, Readonly<Partial<Record<ListingEvent, ListingStatus>>>>
> = {
  draft: {
    SUBMIT: 'pending_review',
  },
  pending_review: {
    APPROVE: 'published',
    REJECT: 'rejected',
  },
  rejected: {
    SUBMIT: 'pending_review',
  },
  published: {
    SENSITIVE_EDIT: 'pending_review',
    CLOSE: 'closed',
  },
  closed: {
    ARCHIVE: 'archived',
  },
  archived: {},
};

/**
 * Pure state-machine transition function for listing lifecycle (`LST-03`).
 * Returns the next valid `ListingStatus` or throws `InvalidTransitionError`.
 */
export function transition(current: ListingStatus, event: ListingEvent): ListingStatus {
  const nextStatus = TRANSITION_TABLE[current][event];
  if (!nextStatus) {
    throw new InvalidTransitionError(current, event);
  }
  return nextStatus;
}
