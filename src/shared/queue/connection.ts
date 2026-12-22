import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../middlewares/requestLogger.js';

export const BULLMQ_PREFIX = 'inzuhub:bull';

/**
 * Creates a dedicated `ioredis` connection configured for BullMQ (`maxRetriesPerRequest: null`, no `keyPrefix`).
 */
export function createBullConnection(url: string = env.REDIS_URL): Redis {
  const client = new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    retryStrategy: (times: number): number => Math.min(times * 250, 2_000),
  });

  client.on('error', (err: unknown) => {
    logger.warn({ err }, 'BullMQ Redis connection error');
  });

  return client;
}

/**
 * Shared producer connection used by BullMQ `Queue` instances.
 * Workers should instantiate their own connection via `createBullConnection()`.
 */
export const queueConnection: Redis = createBullConnection();

/**
 * Closes the shared BullMQ queue connection gracefully during shutdown.
 */
export async function closeQueueConnection(): Promise<void> {
  try {
    if (queueConnection.status !== 'end' && queueConnection.status !== 'wait') {
      await queueConnection.quit();
    }
  } catch {
    queueConnection.disconnect();
  }
}
