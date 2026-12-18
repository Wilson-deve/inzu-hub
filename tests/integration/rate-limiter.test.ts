import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createTestApp } from '../setup.js';

describe('Rate Limiter Middleware (OPS-02 Week 4)', () => {
  it('allows 5 login attempts per minute per IP+email and returns 429 RATE_LIMITED on the 6th attempt', async () => {
    const app = await createTestApp();
    const suffix = randomUUID().slice(0, 8);
    const targetEmail = `ratelimit-${suffix}@inzuhub.rw`;
    const otherEmail = `other-${suffix}@inzuhub.rw`;

    // Attempts 1..5 -> 401 INVALID_CREDENTIALS
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await request(app).post('/v1/auth/login').send({
        email: targetEmail,
        password: 'WrongPassword#2026!',
      });
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({
        error: { code: 'INVALID_CREDENTIALS' },
      });
    }

    // Attempt 6 for the same IP + email -> 429 RATE_LIMITED
    const sixthRes = await request(app).post('/v1/auth/login').send({
      email: targetEmail,
      password: 'WrongPassword#2026!',
    });
    expect(sixthRes.status).toBe(429);
    expect(sixthRes.body).toMatchObject({
      error: {
        code: 'RATE_LIMITED',
        requestId: expect.any(String) as string,
      },
    });

    // Different email from the same IP still gets its own bucket -> 401
    const otherEmailRes = await request(app).post('/v1/auth/login').send({
      email: otherEmail,
      password: 'WrongPassword#2026!',
    });
    expect(otherEmailRes.status).toBe(401);
  }, 10000); // 10 second timeout
});
