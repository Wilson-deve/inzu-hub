import type { DbTransaction } from '../../db/index.js';
import { outboxEvents, type OutboxEvent } from '../../db/schema/outbox.js';

export const OUTBOX_EVENT_TYPES = [
  'booking.held',
  'booking.confirmed',
  'booking.cancelled',
  'booking.completed',
  'booking.no_show',
  'listing.published',
] as const;

export type OutboxEventType = (typeof OUTBOX_EVENT_TYPES)[number];

export type OutboxAggregateType = 'booking' | 'listing';

export interface EnqueueOutboxInput {
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  eventType: OutboxEventType;
  payload: Record<string, unknown>;
}

/**
 * Inserts a domain event into `outbox_events` inside the caller's active database transaction (`tx`).
 * Because it requires `DbTransaction` (never top-level `db`), rolling back the transaction
 * guarantees no orphaned outbox row is persisted.
 */
export async function enqueueOutbox(
  tx: DbTransaction,
  input: EnqueueOutboxInput,
): Promise<OutboxEvent> {
  const [created] = await tx
    .insert(outboxEvents)
    .values({
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      eventType: input.eventType,
      payload: input.payload,
      status: 'pending',
      attempts: 0,
    })
    .returning();

  if (!created) {
    throw new Error(`Failed to enqueue outbox event '${input.eventType}'`);
  }

  return { ...created };
}
