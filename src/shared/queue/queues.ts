import { Queue, type JobsOptions } from 'bullmq';
import { BULLMQ_PREFIX, queueConnection } from './connection.js';

export const QUEUE_NAMES = {
  MEDIA: 'media',
  NOTIFICATIONS: 'notifications',
  REMINDERS: 'reminders',
  MAINTENANCE: 'maintenance',
  OUTBOX: 'outbox',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: {
    type: 'exponential',
    delay: 2_000,
  },
  removeOnComplete: 1_000,
  removeOnFail: 5_000,
};

function buildQueue<DataType = Record<string, unknown>>(name: QueueName): Queue<DataType> {
  return new Queue<DataType>(name, {
    connection: queueConnection,
    prefix: BULLMQ_PREFIX,
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
}

export const mediaQueue = buildQueue(QUEUE_NAMES.MEDIA);
export const notificationsQueue = buildQueue(QUEUE_NAMES.NOTIFICATIONS);
export const remindersQueue = buildQueue(QUEUE_NAMES.REMINDERS);
export const maintenanceQueue = buildQueue(QUEUE_NAMES.MAINTENANCE);
export const outboxQueue = buildQueue(QUEUE_NAMES.OUTBOX);

export const ALL_QUEUES: readonly Queue[] = [
  mediaQueue,
  notificationsQueue,
  remindersQueue,
  maintenanceQueue,
  outboxQueue,
];

/**
 * Closes all BullMQ `Queue` instances gracefully during server shutdown.
 */
export async function closeAllQueues(): Promise<void> {
  await Promise.all(ALL_QUEUES.map((q) => q.close()));
}
