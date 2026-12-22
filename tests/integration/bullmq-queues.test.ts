import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { afterAll, describe, expect, it } from 'vitest';
import { BULLMQ_PREFIX, createBullConnection } from '../../src/shared/queue/connection.js';
import { ALL_QUEUES, DEFAULT_JOB_OPTIONS, QUEUE_NAMES } from '../../src/shared/queue/queues.js';

describe('BullMQ Queues & Retry Behavior (MED-01)', () => {
  const suffix = randomUUID().slice(0, 8);
  const testQueueName = `media-retry-test-${suffix}`;
  const workerConnection = createBullConnection();
  const queueConnection = createBullConnection();

  const testQueue = new Queue<{ failUntilAttempt: number }>(testQueueName, {
    connection: queueConnection,
    prefix: BULLMQ_PREFIX,
    defaultJobOptions: {
      ...DEFAULT_JOB_OPTIONS,
      // Use a short 100ms delay in the test so retry completes quickly
      backoff: { type: 'exponential', delay: 100 },
    },
  });

  afterAll(async () => {
    await testQueue.obliterate({ force: true });
    await testQueue.close();
    await queueConnection.quit();
    await workerConnection.quit();
  });

  it('registers all 5 queues with attempts=5, exponential 2s backoff, removeOnComplete=1000, removeOnFail=5000', () => {
    const names = ALL_QUEUES.map((q) => q.name).sort();
    expect(names).toEqual(Object.values(QUEUE_NAMES).sort());

    for (const q of ALL_QUEUES) {
      expect(q.defaultJobOptions).toMatchObject({
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 2_000,
        },
        removeOnComplete: 1_000,
        removeOnFail: 5_000,
      });
    }
  });

  it('retries a job automatically after a forced failure and completes on the next attempt', async () => {
    let observedAttempts = 0;

    const completedPromise = new Promise<{ attemptsMade: number }>((resolve, reject) => {
      const worker = new Worker<{ failUntilAttempt: number }, { ok: true }>(
        testQueueName,
        async (job) => {
          observedAttempts += 1;
          if (job.attemptsMade < job.data.failUntilAttempt) {
            throw new Error(`Forced transient failure on attempt ${String(job.attemptsMade + 1)}`);
          }
          return { ok: true };
        },
        {
          connection: workerConnection,
          prefix: BULLMQ_PREFIX,
        },
      );

      worker.on('completed', (job) => {
        void worker.close().then(() => {
          resolve({ attemptsMade: job.attemptsMade });
        });
      });

      worker.on('error', (err) => {
        reject(err);
      });
    });

    await testQueue.add('process-photo', { failUntilAttempt: 1 });

    const outcome = await completedPromise;
    expect(observedAttempts).toBe(2);
    expect(outcome.attemptsMade).toBe(2);
  });
});
