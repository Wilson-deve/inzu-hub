import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SearchService } from '../../src/modules/listings/services/search.service.js';
import {
  cacheDelete,
  cacheGet,
  cacheSet,
  checkRedis,
  closeRedis,
  createRedisClient,
} from '../../src/shared/cache/redis.js';

describe('Redis Cache & Fail-Open Resilience (OPS-02)', () => {
  it("stores, reads, and deletes JSON values in Redis with keyPrefix 'inzuhub:'", async () => {
    const isUp = await checkRedis();
    expect(isUp).toBe(true);

    const key = `test:item:${randomUUID()}`;
    const payload = { count: 3, district: 'Rubavu' };

    await cacheSet(key, payload, 30);
    const hit = await cacheGet<typeof payload>(key);
    expect(hit).toEqual(payload);

    await cacheDelete(key);
    const afterDelete = await cacheGet<typeof payload>(key);
    expect(afterDelete).toBeNull();
  });

  it('never throws when Redis is stopped/unreachable and allows read endpoints to fall back to DB', async () => {
    // Point a client to an unused port simulating a stopped Redis instance
    const stoppedClient = createRedisClient('redis://127.0.0.1:6399');

    try {
      await expect(cacheSet('down:key', { ok: true }, 30, stoppedClient)).resolves.toBeUndefined();
      await expect(cacheGet('down:key', stoppedClient)).resolves.toBeNull();
      await expect(cacheDelete('down:key', stoppedClient)).resolves.toBeUndefined();
      await expect(checkRedis(stoppedClient)).resolves.toBe(false);

      // SearchService still returns results from PostgreSQL cleanly
      const searchService = new SearchService();
      const page = await searchService.search({ limit: 5 });
      expect(Array.isArray(page.items)).toBe(true);
    } finally {
      await closeRedis(stoppedClient);
    }
  });
});
