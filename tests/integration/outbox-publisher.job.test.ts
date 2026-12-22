import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { outboxEvents } from '../../src/db/schema/outbox.js';
import {
  OutboxPublisherJob,
  type NotificationDispatchPayload,
} from '../../src/shared/events/outbox-publisher.job.js';

describe('OutboxPublisherJob (NTF-01 integration)', () => {
  const createdIds: string[] = [];

  afterAll(async () => {
    if (createdIds.length > 0) {
      await db.delete(outboxEvents).where(inArray(outboxEvents.id, createdIds));
    }
  });

  it('never publishes the same outbox row twice when two workers poll concurrently', async () => {
    const batchInputs = Array.from({ length: 20 }, (_, idx) => ({
      aggregateType: 'booking',
      aggregateId: randomUUID(),
      eventType: 'booking.confirmed',
      payload: { seq: idx },
      status: 'pending' as const,
      attempts: 0,
    }));

    const inserted = await db
      .insert(outboxEvents)
      .values(batchInputs)
      .returning({ id: outboxEvents.id });
    createdIds.push(...inserted.map((r) => r.id));

    const publishedByWorkerA: NotificationDispatchPayload[] = [];
    const publishedByWorkerB: NotificationDispatchPayload[] = [];

    const workerA = new OutboxPublisherJob(async (_jobName, payload) => {
      // Simulate brief async network latency while holding row lock
      await new Promise((resolve) => setTimeout(resolve, 15));
      publishedByWorkerA.push(payload);
    });

    const workerB = new OutboxPublisherJob(async (_jobName, payload) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      publishedByWorkerB.push(payload);
    });

    const [resA, resB] = await Promise.all([workerA.runBatch(), workerB.runBatch()]);

    const allPublishedIds = [
      ...publishedByWorkerA.map((p) => p.outboxEventId),
      ...publishedByWorkerB.map((p) => p.outboxEventId),
    ];

    expect(resA.published + resB.published).toBe(20);
    expect(allPublishedIds).toHaveLength(20);
    // Every event ID was published strictly once (zero overlap between Worker A and Worker B)
    expect(new Set(allPublishedIds).size).toBe(20);
  });

  it("increments attempts on publish failure and marks status 'failed' on the 10th attempt", async () => {
    const [row] = await db
      .insert(outboxEvents)
      .values({
        aggregateType: 'booking',
        aggregateId: randomUUID(),
        eventType: 'booking.cancelled',
        payload: { reason: 'test_failure' },
        status: 'pending',
        attempts: 8,
      })
      .returning({ id: outboxEvents.id });
    if (!row) throw new Error('Failed to seed failing outbox row');
    createdIds.push(row.id);

    const failingWorker = new OutboxPublisherJob(async () => {
      throw new Error('Simulated Redis enqueue timeout');
    });

    // Attempt 9 -> stays 'pending' with attempts = 9
    await failingWorker.runBatch();
    const [after9] = await db
      .select()
      .from(outboxEvents)
      .where(inArray(outboxEvents.id, [row.id]));
    expect(after9?.attempts).toBe(9);
    expect(after9?.status).toBe('pending');

    // Attempt 10 -> transitions to 'failed' with attempts = 10
    await failingWorker.runBatch();
    const [after10] = await db
      .select()
      .from(outboxEvents)
      .where(inArray(outboxEvents.id, [row.id]));
    expect(after10?.attempts).toBe(10);
    expect(after10?.status).toBe('failed');
  });
});
