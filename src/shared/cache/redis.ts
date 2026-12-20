import { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../middlewares/requestLogger.js';

export const REDIS_KEY_PREFIX = 'inzuhub:';
export const LISTINGS_CACHE_VERSION_KEY = 'listings:version';

export function createRedisClient(url: string = env.REDIS_URL): Redis {
  const client = new Redis(url, {
    keyPrefix: REDIS_KEY_PREFIX,
    maxRetriesPerRequest: 2,
    connectTimeout: 2_000,
    commandTimeout: 1_500,
    enableOfflineQueue: false,
    lazyConnect: true,
    retryStrategy: (times: number): number | null => {
      if (times > 3) {
        return null;
      }
      return Math.min(times * 200, 1_000);
    },
  });

  client.on('error', (err: unknown) => {
    logger.warn({ err }, 'Redis client error (falling back to database)');
  });

  return client;
}

export const redis: Redis = createRedisClient();

/**
 * Reads and JSON-parses a cached value by key.
 * Fail-open: catches any Redis error and returns `null` so callers fall back to PostgreSQL.
 */
export async function cacheGet<T>(key: string, client: Redis = redis): Promise<T | null> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    const raw = await client.get(key);
    if (raw === null) {
      return null;
    }
    return JSON.parse(raw) as T;
  } catch (err: unknown) {
    logger.warn({ err, key }, 'Redis cacheGet failed; falling back to database');
    return null;
  }
}

/**
 * Serializes `value` as JSON and stores it in Redis with `EX ttlSeconds`.
 * Fail-open: catches any Redis error without throwing.
 */
export async function cacheSet(
  key: string,
  value: unknown,
  ttlSeconds: number,
  client: Redis = redis,
): Promise<void> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    const serialized = JSON.stringify(value);
    await client.set(key, serialized, 'EX', Math.max(1, Math.floor(ttlSeconds)));
  } catch (err: unknown) {
    logger.warn({ err, key }, 'Redis cacheSet failed; continuing without cache');
  }
}

/**
 * Deletes one or more cache keys (or pattern matches when `key` ends with `*`).
 * Fail-open: catches any Redis error without throwing.
 */
export async function cacheDelete(key: string, client: Redis = redis): Promise<void> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }

    if (key.endsWith('*')) {
      // Note: SCAN matches the full Redis key including `inzuhub:` prefix; DEL takes unprefixed keys
      const matchPattern = `${REDIS_KEY_PREFIX}${key}`;
      let cursor = '0';
      do {
        const [nextCursor, foundKeys] = await client.scan(
          cursor,
          'MATCH',
          matchPattern,
          'COUNT',
          100,
        );
        cursor = nextCursor;
        if (foundKeys.length > 0) {
          const unprefixed = foundKeys.map((k) =>
            k.startsWith(REDIS_KEY_PREFIX) ? k.slice(REDIS_KEY_PREFIX.length) : k,
          );
          await client.del(...unprefixed);
        }
      } while (cursor !== '0');
      return;
    }

    await client.del(key);
  } catch (err: unknown) {
    logger.warn({ err, key }, 'Redis cacheDelete failed; continuing');
  }
}

/**
 * Readiness check used by `/health/ready`.
 */
export async function checkRedis(client: Redis = redis): Promise<boolean> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    await client.ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * Gracefully disconnects the Redis client during server shutdown or test teardown.
 */
export async function closeRedis(client: Redis = redis): Promise<void> {
  try {
    if (client.status !== 'end' && client.status !== 'wait') {
      await client.quit();
    }
  } catch {
    client.disconnect();
  }
}

/**
 * Reads the current monotonic cache version for listing search/nearby queries.
 * Fail-open: returns "1" if Redis is unavailable or unset.
 */
export async function getListingsCacheVersion(client: Redis = redis): Promise<string> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    const val = await client.get(LISTINGS_CACHE_VERSION_KEY);
    return val ?? '1';
  } catch (err: unknown) {
    logger.warn({ err }, "Failed to read listings cache version; defaulting to '1'");
    return '1';
  }
}

/**
 * Atomically increments `listings:version` in Redis to invalidate all cached search/nearby results.
 * Fail-open: catches any Redis error without throwing.
 */
export async function invalidateListingsSearchCache(client: Redis = redis): Promise<void> {
  try {
    if (client.status === 'wait') {
      await client.connect();
    }
    await client.incr(LISTINGS_CACHE_VERSION_KEY);
  } catch (err: unknown) {
    logger.warn({ err }, 'Failed to increment listings cache version');
  }
}
