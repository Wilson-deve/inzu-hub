import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { cacheDelete } from '../../src/shared/cache/redis.js';
import { createTestApp } from '../setup.js';

describe('Redis-Backed Rate Limiter Middleware (tests/integration/rate-limit.test.ts)', () => {
  afterAll(async () => {
    await cacheDelete('rl:*');
  });

  it('shares login rate limit across multiple API instances (5/min per IP+email) and returns 429 RATE_LIMITED with Retry-After', async () => {
    // Simulate two separate API instances sharing the same Redis store
    const appInstanceA = await createTestApp();
    const appInstanceB = await createTestApp();

    const suffix = randomUUID().slice(0, 8);
    const email = `shared-rl-${suffix}@inzuhub.rw`;

    // 3 attempts on Instance A -> 401
    for (let i = 1; i <= 3; i += 1) {
      const res = await request(appInstanceA).post('/v1/auth/login').send({
        email,
        password: 'WrongPassword#2026!',
      });
      expect(res.status).toBe(401);
    }

    // 2 attempts on Instance B -> 401 (total = 5 across instances)
    for (let i = 4; i <= 5; i += 1) {
      const res = await request(appInstanceB).post('/v1/auth/login').send({
        email,
        password: 'WrongPassword#2026!',
      });
      expect(res.status).toBe(401);
    }

    // 6th attempt on Instance A -> 429 RATE_LIMITED with Retry-After header
    const blockedRes = await request(appInstanceA).post('/v1/auth/login').send({
      email,
      password: 'WrongPassword#2026!',
    });

    expect(blockedRes.status).toBe(429);
    expect(Number(blockedRes.headers['retry-after'])).toBeGreaterThan(0);
    expect(blockedRes.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        requestId: expect.any(String) as string,
      },
    });
  });

  it('enforces search rate limit (120/min per IP) and returns 429 RATE_LIMITED with Retry-After on request 121', async () => {
    await cacheDelete('rl:search:*');
    const app = await createTestApp();

    for (let i = 1; i <= 120; i += 1) {
      const res = await request(app).get('/v1/listings').query({ limit: 1 });
      expect(res.status).toBe(200);
    }

    const res121 = await request(app).get('/v1/listings').query({ limit: 1 });
    expect(res121.status).toBe(429);
    expect(Number(res121.headers['retry-after'])).toBeGreaterThan(0);
    expect(res121.body).toMatchObject({
      error: { code: 'RATE_LIMITED' },
    });

    await cacheDelete('rl:search:*');
  });
});
