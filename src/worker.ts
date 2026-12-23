import { Worker, type Job } from 'bullmq';
import { closeDb } from './db/index.js';
import { logger } from './shared/middlewares/requestLogger.js';
import {
  BULLMQ_PREFIX,
  closeQueueConnection,
  createBullConnection,
} from './shared/queue/connection.js';
import {
  closeAllQueues,
  maintenanceQueue,
  outboxQueue,
  QUEUE_NAMES,
  remindersQueue,
} from './shared/queue/queues.js';
import {
  imageProcessJobHandler,
  type ImageProcessJobData,
} from './modules/media/jobs/image-process.job.js';
import {
  sendNotificationJobHandler,
  type SendNotificationJobData,
} from './modules/notifications/jobs/send-notification.job.js';
import { outboxPublisherJob } from './shared/events/outbox-publisher.job.js';
import { expireHoldsJob } from './modules/viewings/jobs/expire-holds.job.js';
import { reminderJob } from './modules/viewings/jobs/reminder.job.js';
import { paymentProcessorService } from './modules/payments/services/payment-processor.service.js';
import { reconcileDepositsJob } from './modules/payments/jobs/reconcile.job.js';

export type JobProcessor = (job: Job) => Promise<unknown>;

export interface WorkerRuntimeOptions {
  processors?: Partial<Record<string, JobProcessor>>;
  registerRepeatables?: boolean;
}

const handleNotificationJob: JobProcessor = async (job: Job) =>
  sendNotificationJobHandler.handleJob(job as Job<SendNotificationJobData>);

const defaultProcessors: Record<string, JobProcessor> = {
  'expire-holds': async () => expireHoldsJob.run(),
  'reminders-scan': async () => reminderJob.run(),
  'outbox-publisher': async () => outboxPublisherJob.runBatch(),
  'image-process': async (job: Job) =>
    imageProcessJobHandler.handleBullJob(job as Job<ImageProcessJobData>),
  'deliver-notification': handleNotificationJob,
  'notify-booking-confirmed': handleNotificationJob,
  'notify-booking-cancelled': handleNotificationJob,
  'notify-booking-completed': handleNotificationJob,
  'notify-booking-held': handleNotificationJob,
  'reconcile-deposits': async () => reconcileDepositsJob.run(),
  'notify-listing-published': handleNotificationJob,
  'process-momo-webhook': async (job: Job) => {
    const data = job.data as { webhookEventId?: string };
    if (!data.webhookEventId) {
      throw new Error('Missing webhookEventId on process-momo-webhook job');
    }
    return paymentProcessorService.process(data.webhookEventId);
  },
};

/**
 * Registers idempotent repeatable job schedules on BullMQ queues:
 * - `expire-holds` every 1 minute (60,000 ms) on `maintenance`
 * - `reminders-scan` every 5 minutes (300,000 ms) on `reminders`
 * - `outbox-publisher` every 5 seconds (5,000 ms) on `outbox`
 */
export async function registerRepeatableJobs(): Promise<void> {
  await maintenanceQueue.upsertJobScheduler(
    'expire-holds-scheduler',
    { every: 60_000 },
    { name: 'expire-holds', data: {} },
  );

  await remindersQueue.upsertJobScheduler(
    'reminders-scan-scheduler',
    { every: 300_000 },
    { name: 'reminders-scan', data: {} },
  );

  await outboxQueue.upsertJobScheduler(
    'outbox-publisher-scheduler',
    { every: 5_000 },
    { name: 'outbox-publisher', data: {} },
  );
  await maintenanceQueue.upsertJobScheduler(
    'reconcile-deposits-scheduler',
    { every: 300_000 },
    { name: 'reconcile-deposits', data: {} },
  );
}

export interface WorkerHandle {
  workers: Worker[];
  shutdown: (signal?: string) => Promise<void>;
}

/**
 * Starts BullMQ workers for all queues and optionally registers repeatable schedules.
 */
export async function startWorkers(options: WorkerRuntimeOptions = {}): Promise<WorkerHandle> {
  const handlers: Record<string, JobProcessor> = {
    ...defaultProcessors,
    ...Object.fromEntries(
      Object.entries(options.processors ?? {}).filter(
        (entry): entry is [string, JobProcessor] => entry[1] !== undefined,
      ),
    ),
  };

  if (options.registerRepeatables !== false) {
    await registerRepeatableJobs();
  }

  const queueList = [
    { name: QUEUE_NAMES.MEDIA, concurrency: 2 },
    { name: QUEUE_NAMES.NOTIFICATIONS, concurrency: 5 },
    { name: QUEUE_NAMES.REMINDERS, concurrency: 2 },
    { name: QUEUE_NAMES.MAINTENANCE, concurrency: 1 },
    { name: QUEUE_NAMES.OUTBOX, concurrency: 2 },
  ] as const;

  const workerConnections = queueList.map(() => createBullConnection());

  const workers = queueList.map((entry, idx) => {
    const connection = workerConnections[idx];
    if (!connection) {
      throw new Error(`Missing Redis connection for queue ${entry.name}`);
    }

    const worker = new Worker(
      entry.name,
      async (job: Job) => {
        const handler = handlers[job.name];
        if (!handler) {
          logger.warn(
            { queue: entry.name, jobName: job.name, jobId: job.id },
            'Unhandled job name',
          );
          return null;
        }
        return handler(job);
      },
      {
        connection,
        prefix: BULLMQ_PREFIX,
        concurrency: entry.concurrency,
        stalledInterval: 5_000,
        maxStalledCount: 3,
      },
    );

    worker.on('failed', (job, err) => {
      logger.error(
        {
          queue: entry.name,
          jobId: job?.id,
          jobName: job?.name,
          attemptsMade: job?.attemptsMade,
          err,
        },
        'BullMQ job failed',
      );
    });

    worker.on('error', (err) => {
      logger.error({ queue: entry.name, err }, 'BullMQ worker error');
    });

    return worker;
  });

  let shuttingDown = false;
  const shutdown = async (signal = 'SIGTERM'): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Gracefully shutting down BullMQ workers');

    // `worker.close()` stops picking up new jobs and waits for active jobs to finish
    await Promise.all(workers.map((w) => w.close()));
    await Promise.all(
      workerConnections.map(async (conn) => {
        if (conn.status !== 'end' && conn.status !== 'wait') {
          await conn.quit();
        }
      }),
    );
    await closeAllQueues();
    await closeQueueConnection();
    await closeDb();

    logger.info('BullMQ workers shut down cleanly');
  };

  return { workers, shutdown };
}

// Run as a standalone process when executed directly (`tsx src/worker.ts` or `node dist/worker.js`)
const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('worker.ts') || process.argv[1].endsWith('worker.js'));

if (isEntryPoint) {
  startWorkers()
    .then(({ shutdown }) => {
      logger.info('InzuHub background worker started');

      const handleSignal = (signal: string) => {
        void shutdown(signal)
          .then(() => {
            process.exit(0);
          })
          .catch((err: unknown) => {
            logger.error({ err, signal }, 'Error during worker shutdown');
            process.exit(1);
          });
      };

      process.once('SIGINT', () => {
        handleSignal('SIGINT');
      });
      process.once('SIGTERM', () => {
        handleSignal('SIGTERM');
      });
    })
    .catch((err: unknown) => {
      logger.fatal({ err }, 'Failed to start InzuHub background worker');
      process.exit(1);
    });
}
