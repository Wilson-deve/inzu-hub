import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { users } from '../../src/db/schema/identity.js';
import { idempotencyKeys } from '../../src/db/schema/operations.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { expressAuthentication } from '../../src/shared/middlewares/authentication.js';
import { errorHandler } from '../../src/shared/middlewares/errorHandler.js';
import {
  cleanupExpiredIdempotencyKeys,
  idempotencyMiddleware,
} from '../../src/shared/middlewares/idempotency.js';
import { requestContextMiddleware } from '../../src/shared/context/request-context.js';

describe('Idempotency Middleware (OPS-03 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  let userId = '';
  let authToken = '';

  beforeAll(async () => {
    const [user] = await db
      .insert(users)
      .values({
        email: `idem-user-${suffix}@inzuhub.rw`,
        passwordHash: 'hash',
        fullName: 'Idempotency Tester',
      })
      .returning({ id: users.id });
    if (!user) throw new Error('Failed to seed user');
    userId = user.id;

    authToken = await tokenService.signAccessToken({ id: userId, systemRole: 'user' });
  });

  afterAll(async () => {
    if (userId) {
      await db.delete(idempotencyKeys).where(eq(idempotencyKeys.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    }
  });

  it('replays stored response for same key + same body, rejects different body with 409 IDEMPOTENCY_KEY_REUSED, and cleans up >24h rows', async () => {
    let handlerCalls = 0;

    const app = express();
    app.use(requestContextMiddleware);
    app.use(express.json());
    app.post(
      '/test/deposits',
      async (req, _res, next) => {
        try {
          await expressAuthentication(req, 'jwt');
          next();
        } catch (err) {
          next(err);
        }
      },
      idempotencyMiddleware(),
      (req, res) => {
        handlerCalls += 1;
        res.status(201).json({
          callNumber: handlerCalls,
          echo: req.body as Record<string, unknown>,
        });
      },
    );
    app.use(errorHandler);

    // 1. Missing or too-short Idempotency-Key -> 400 VALIDATION_ERROR
    const missingKey = await request(app)
      .post('/test/deposits')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ amountRwf: 10_000 });
    expect(missingKey.status).toBe(400);

    const shortKey = await request(app)
      .post('/test/deposits')
      .set('Authorization', `Bearer ${authToken}`)
      .set('Idempotency-Key', 'short')
      .send({ amountRwf: 10_000 });
    expect(shortKey.status).toBe(400);

    // 2. First request with valid key -> executes handler once (201)
    const idemKey = `deposit-key-${suffix}`;
    const firstRes = await request(app)
      .post('/test/deposits')
      .set('Authorization', `Bearer ${authToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ amountRwf: 10_000, phone: '+250788123456' });

    expect(firstRes.status).toBe(201);
    expect(firstRes.body).toEqual({
      callNumber: 1,
      echo: { amountRwf: 10_000, phone: '+250788123456' },
    });
    expect(handlerCalls).toBe(1);

    // 3. Replay with SAME key + SAME body (even with reordered JSON keys) -> returns stored response without calling handler
    const replayRes = await request(app)
      .post('/test/deposits')
      .set('Authorization', `Bearer ${authToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ phone: '+250788123456', amountRwf: 10_000 });

    expect(replayRes.status).toBe(201);
    expect(replayRes.headers['x-idempotent-replay']).toBe('true');
    expect(replayRes.body).toEqual(firstRes.body);
    expect(handlerCalls).toBe(1);

    // 4. Replay with SAME key + DIFFERENT body -> 409 IDEMPOTENCY_KEY_REUSED
    const conflictRes = await request(app)
      .post('/test/deposits')
      .set('Authorization', `Bearer ${authToken}`)
      .set('Idempotency-Key', idemKey)
      .send({ amountRwf: 25_000, phone: '+250788123456' });

    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body).toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(handlerCalls).toBe(1);

    // 5. Rows older than 24 hours are purged by cleanupExpiredIdempotencyKeys()
    const staleKey = `stale-key-${suffix}`;
    await db.insert(idempotencyKeys).values({
      key: staleKey,
      userId,
      endpoint: 'POST /test/deposits',
      requestHash: 'abc',
      responseStatus: 201,
      responseBody: { ok: true },
      createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000), // 25 hours ago
    });

    const purgedCount = await cleanupExpiredIdempotencyKeys();
    expect(purgedCount).toBeGreaterThanOrEqual(1);
  });
});
