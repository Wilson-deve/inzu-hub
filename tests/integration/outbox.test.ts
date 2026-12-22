import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { outboxEvents } from '../../src/db/schema/outbox.js';
import { enqueueOutbox } from '../../src/shared/events/outbox.js';

describe('Transactional Outbox (src/shared/events/outbox.ts)', () => {
  const committedAggregateId = randomUUID();
  const rolledBackAggregateId = randomUUID();

  afterAll(async () => {
    await db.delete(outboxEvents).where(eq(outboxEvents.aggregateId, committedAggregateId));
    await db.delete(outboxEvents).where(eq(outboxEvents.aggregateId, rolledBackAggregateId));
  });

  it('leaves zero rows in outbox_events when the enclosing transaction rolls back', async () => {
    await expect(
      db.transaction(async (tx) => {
        await enqueueOutbox(tx, {
          aggregateType: 'booking',
          aggregateId: rolledBackAggregateId,
          eventType: 'booking.confirmed',
          payload: { bookingId: rolledBackAggregateId },
        });

        throw new Error('Simulated downstream failure triggering rollback');
      }),
    ).rejects.toThrow('Simulated downstream failure triggering rollback');

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, rolledBackAggregateId));

    expect(rows).toHaveLength(0);
  });

  it('persists a pending outbox row atomically when the enclosing transaction commits', async () => {
    const inserted = await db.transaction(async (tx) =>
      enqueueOutbox(tx, {
        aggregateType: 'listing',
        aggregateId: committedAggregateId,
        eventType: 'listing.published',
        payload: { listingId: committedAggregateId },
      }),
    );

    expect(inserted.status).toBe('pending');
    expect(inserted.attempts).toBe(0);
    expect(inserted.publishedAt).toBeNull();

    const rows = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, committedAggregateId));

    expect(rows).toHaveLength(1);
  });
});
