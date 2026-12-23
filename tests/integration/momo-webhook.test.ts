import { createHmac, randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { db } from '../../src/db/index.js';
import { webhookEvents } from '../../src/db/schema/payments.js';
import { outboxQueue } from '../../src/shared/queue/queues.js';
import { createTestApp } from '../setup.js';

describe('MoMo Webhook Ingress (PAY-02 — replay 10 times)', () => {
  const referenceId = randomUUID();
  const signedReferenceId = randomUUID();

  afterAll(async () => {
    for (const ref of [referenceId, signedReferenceId]) {
      const rows = await db
        .select({ id: webhookEvents.id })
        .from(webhookEvents)
        .where(
          and(eq(webhookEvents.provider, 'momo'), eq(webhookEvents.eventKey, `${ref}:SUCCESSFUL`)),
        );
      for (const row of rows) {
        const job = await outboxQueue.getJob(`webhook-${row.id}`);
        if (job) {
          await job.remove();
        }
      }
      await db
        .delete(webhookEvents)
        .where(
          and(eq(webhookEvents.provider, 'momo'), eq(webhookEvents.eventKey, `${ref}:SUCCESSFUL`)),
        );
    }
  });

  it('replaying the same webhook body 10 times creates strictly 1 webhook_events row and 1 BullMQ job', async () => {
    const app = await createTestApp();
    const rawPayload = JSON.stringify({
      referenceId,
      externalId: randomUUID(),
      status: 'SUCCESSFUL',
      financialTransactionId: '8877665544',
    });

    // Fire 10 replays (sequential + parallel)
    const first = await request(app)
      .post('/v1/webhooks/momo')
      .set('Content-Type', 'application/json')
      .send(rawPayload);
    expect(first.status).toBe(200);

    const replays = await Promise.all(
      Array.from({ length: 9 }, () =>
        request(app)
          .post('/v1/webhooks/momo')
          .set('Content-Type', 'application/json')
          .send(rawPayload),
      ),
    );
    for (const res of replays) {
      expect(res.status).toBe(200);
    }

    // Strictly 1 row in webhook_events
    const rows = await db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.provider, 'momo'),
          eq(webhookEvents.eventKey, `${referenceId}:SUCCESSFUL`),
        ),
      );
    expect(rows).toHaveLength(1);
    const eventRow = rows[0];
    if (!eventRow) throw new Error('Expected webhook_events row');
    expect(eventRow.signatureValid).toBeNull();
    expect(eventRow.status).toBe('received');

    // Strictly 1 job enqueued in outboxQueue
    const job = await outboxQueue.getJob(`webhook-${eventRow.id}`);
    expect(job).toBeDefined();
    expect(job?.data).toEqual({ webhookEventId: eventRow.id });
  });

  it('rejects invalid HMAC signatures with 401 and records signatureValid=true for valid HMAC signatures', async () => {
    const app = await createTestApp();
    const rawPayload = JSON.stringify({
      referenceId: signedReferenceId,
      status: 'SUCCESSFUL',
    });

    const badSigRes = await request(app)
      .post('/v1/webhooks/momo')
      .set('Content-Type', 'application/json')
      .set('X-Callback-Signature', 'deadbeef0000')
      .send(rawPayload);
    expect(badSigRes.status).toBe(401);

    const validHmac = createHmac('sha256', env.MOMO_WEBHOOK_SECRET)
      .update(Buffer.from(rawPayload, 'utf8'))
      .digest('hex');

    const goodSigRes = await request(app)
      .post('/v1/webhooks/momo')
      .set('Content-Type', 'application/json')
      .set('X-Callback-Signature', validHmac)
      .send(rawPayload);
    expect(goodSigRes.status).toBe(200);

    const [row] = await db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.provider, 'momo'),
          eq(webhookEvents.eventKey, `${signedReferenceId}:SUCCESSFUL`),
        ),
      );
    expect(row?.signatureValid).toBe(true);
  });
});
