import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { passwordResetTokens, users } from '../../src/db/schema/identity.js';
import { notifications } from '../../src/db/schema/notifications.js';
import { AuthService } from '../../src/modules/identity/services/auth.service.js';
import { TokenService } from '../../src/modules/identity/services/token.service.js';
import { createTestApp } from '../setup.js';

describe('Password Reset Flow (IDN-05 integration)', () => {
  const suffix = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];

  afterAll(async () => {
    for (const id of createdUserIds) {
      await db.delete(notifications).where(eq(notifications.userId, id));
      await db.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, id));
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('issues a 30-min hashed single-use token, resets password, revokes all refresh tokens, and blocks reuse/expiry', async () => {
    const app = await createTestApp();
    const email = `reset-${suffix}@inzuhub.rw`;
    const oldPassword = 'Kigali#OldPassword2026!';
    const newPassword = 'Kigali#NewPassword2026!';

    // 1. Register user and capture initial refresh token
    const regRes = await request(app).post('/v1/auth/register').send({
      email,
      password: oldPassword,
      fullName: 'Reset Tester',
    });
    expect(regRes.status).toBe(201);
    const { user, refreshToken: initialRefreshToken } = regRes.body as {
      user: { id: string };
      refreshToken: string;
    };
    createdUserIds.push(user.id);

    // 2. Unknown email returns identical 200 message (no enumeration)
    const unknownForgot = await request(app)
      .post('/v1/auth/forgot')
      .send({ email: `nonexistent-${suffix}@inzuhub.rw` });
    expect(unknownForgot.status).toBe(200);

    // 3. Valid email via AuthService captures rawToken & verifies DB stores only SHA-256 hash
    let capturedRawToken = '';
    let capturedExpiresAt: Date | null = null;
    const customAuthService = new AuthService(
      undefined,
      undefined,
      undefined,
      undefined,
      async ({ rawToken, expiresAt }) => {
        capturedRawToken = rawToken;
        capturedExpiresAt = expiresAt;
      },
    );

    const forgotRes = await customAuthService.forgotPassword(email);
    expect(forgotRes).toEqual(unknownForgot.body);
    expect(capturedRawToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(capturedExpiresAt).not.toBeNull();

    const tokenSvc = new TokenService();
    const [dbToken] = await db
      .select()
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.userId, user.id));
    expect(dbToken?.tokenHash).toBe(tokenSvc.hashToken(capturedRawToken));
    expect(dbToken?.tokenHash).not.toBe(capturedRawToken);

    // 4. Reset password via HTTP endpoint -> 204
    const resetRes = await request(app).post('/v1/auth/reset').send({
      token: capturedRawToken,
      newPassword,
    });
    expect(resetRes.status).toBe(204);

    // 5. Reusing the same reset token -> 401 INVALID_TOKEN
    const replayReset = await request(app).post('/v1/auth/reset').send({
      token: capturedRawToken,
      newPassword: 'Another#Password2026!',
    });
    expect(replayReset.status).toBe(401);
    expect(replayReset.body).toMatchObject({ error: { code: 'INVALID_TOKEN' } });

    // 6. All previous refresh tokens are revoked
    const refreshOld = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: initialRefreshToken });
    expect(refreshOld.status).toBe(401);

    // 7. Old password fails; new password succeeds
    const oldLogin = await request(app)
      .post('/v1/auth/login')
      .send({ email, password: oldPassword });
    expect(oldLogin.status).toBe(401);

    const newLogin = await request(app)
      .post('/v1/auth/login')
      .send({ email, password: newPassword });
    expect(newLogin.status).toBe(200);
  });

  it('rejects an expired password reset token with 401 INVALID_TOKEN', async () => {
    const app = await createTestApp();
    const email = `expired-reset-${suffix}@inzuhub.rw`;

    const regRes = await request(app).post('/v1/auth/register').send({
      email,
      password: 'Kigali#Password2026!',
      fullName: 'Expired Reset Tester',
    });
    const userId = (regRes.body as { user: { id: string } }).user.id;
    createdUserIds.push(userId);

    const rawToken = 'expired_raw_token_value_32_bytes_min_12345';
    const tokenSvc = new TokenService();
    await db.insert(passwordResetTokens).values({
      userId,
      tokenHash: tokenSvc.hashToken(rawToken),
      expiresAt: new Date(Date.now() - 60_000), // expired 1 minute ago
    });

    const res = await request(app).post('/v1/auth/reset').send({
      token: rawToken,
      newPassword: 'Kigali#NewPassword2026!',
    });
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: 'INVALID_TOKEN' } });
  });
});
