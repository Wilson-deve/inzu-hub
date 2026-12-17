import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { createTestApp } from '../setup.js';

interface AuthResponseBody {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: {
    id: string;
    email: string;
    phone: string | null;
    fullName: string;
    systemRole: string;
  };
}

describe('AuthController & MeController (/v1/auth & /v1/me)', () => {
  const suffix = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  afterAll(async () => {
    for (const id of createdTenantIds) {
      await db.delete(tenants).where(eq(tenants.id, id));
    }
    for (const id of createdUserIds) {
      await db.delete(users).where(eq(users.id, id));
    }
  });

  it('POST /v1/auth/register creates a user (201) and rejects duplicate email/phone (409) and weak password (400)', async () => {
    const app = await createTestApp();
    const email = `reg-${suffix}@inzuhub.rw`;
    const phone = `+250788${suffix
      .replace(/[^0-9]/g, '1')
      .slice(0, 6)
      .padEnd(6, '2')}`;

    const res = await request(app).post('/v1/auth/register').send({
      email: email.toUpperCase(),
      password: 'Kigali#StrongPassword2026!',
      fullName: 'Aline Mutoni',
      phone,
    });

    expect(res.status).toBe(201);
    const body = res.body as AuthResponseBody;
    createdUserIds.push(body.user.id);

    expect(body.expiresIn).toBe(900);
    expect(body.user.email).toBe(email);
    expect(body.user.systemRole).toBe('user');
    expect(typeof body.accessToken).toBe('string');
    expect(typeof body.refreshToken).toBe('string');

    // Duplicate email -> 409 EMAIL_TAKEN
    const dupEmail = await request(app).post('/v1/auth/register').send({
      email,
      password: 'Kigali#StrongPassword2026!',
      fullName: 'Duplicate Email',
    });
    expect(dupEmail.status).toBe(409);
    expect(dupEmail.body).toMatchObject({ error: { code: 'EMAIL_TAKEN' } });

    // Duplicate phone -> 409 PHONE_TAKEN
    const dupPhone = await request(app)
      .post('/v1/auth/register')
      .send({
        email: `other-${suffix}@inzuhub.rw`,
        password: 'Kigali#StrongPassword2026!',
        fullName: 'Duplicate Phone',
        phone,
      });
    expect(dupPhone.status).toBe(409);
    expect(dupPhone.body).toMatchObject({ error: { code: 'PHONE_TAKEN' } });

    // Common password -> 400 VALIDATION_ERROR
    const weakPass = await request(app)
      .post('/v1/auth/register')
      .send({
        email: `weak-${suffix}@inzuhub.rw`,
        password: 'Password123',
        fullName: 'Weak Password',
      });
    expect(weakPass.status).toBe(400);
    expect(weakPass.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  });

  it('POST /v1/auth/login, /refresh (with reuse family revocation), and /logout work end-to-end', async () => {
    const app = await createTestApp();
    const email = `flow-${suffix}@inzuhub.rw`;
    const password = 'Kigali#FlowPassword2026!';

    const reg = await request(app).post('/v1/auth/register').send({
      email,
      password,
      fullName: 'Eric Habimana',
    });
    const regBody = reg.body as AuthResponseBody;
    createdUserIds.push(regBody.user.id);

    // Wrong password -> 401 INVALID_CREDENTIALS
    const badLogin = await request(app).post('/v1/auth/login').send({
      email,
      password: 'WrongPassword#2026!',
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } });

    // Valid login -> 200
    const loginRes = await request(app).post('/v1/auth/login').send({ email, password });
    expect(loginRes.status).toBe(200);
    const session1 = loginRes.body as AuthResponseBody;

    // Refresh T1 -> T2
    const refresh1 = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: session1.refreshToken });
    expect(refresh1.status).toBe(200);
    const session2 = refresh1.body as AuthResponseBody;
    expect(session2.refreshToken).not.toBe(session1.refreshToken);

    // Replay T1 -> 401 TOKEN_REUSED and revokes T2
    const replay = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: session1.refreshToken });
    expect(replay.status).toBe(401);
    expect(replay.body).toMatchObject({ error: { code: 'TOKEN_REUSED' } });

    const afterRevoke = await request(app)
      .post('/v1/auth/refresh')
      .send({ refreshToken: session2.refreshToken });
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body).toMatchObject({ error: { code: 'TOKEN_REUSED' } });

    // Logout requires JWT (401 without token, 204 with token)
    const unauthLogout = await request(app)
      .post('/v1/auth/logout')
      .send({ refreshToken: regBody.refreshToken });
    expect(unauthLogout.status).toBe(401);

    const logoutRes = await request(app)
      .post('/v1/auth/logout')
      .set('Authorization', `Bearer ${regBody.accessToken}`)
      .send({ refreshToken: regBody.refreshToken });
    expect(logoutRes.status).toBe(204);
  });

  it('GET & PATCH /v1/me returns user + active workspace membership and updates profile', async () => {
    const app = await createTestApp();
    const reg = await request(app)
      .post('/v1/auth/register')
      .send({
        email: `me-${suffix}@inzuhub.rw`,
        password: 'Kigali#Profile2026!',
        fullName: 'Claire Uwimana',
      });
    const session = reg.body as AuthResponseBody;
    createdUserIds.push(session.user.id);

    // Before joining/creating a tenant, membership is null
    const meBefore = await request(app)
      .get('/v1/me')
      .set('Authorization', `Bearer ${session.accessToken}`);
    expect(meBefore.status).toBe(200);
    expect(meBefore.body).toMatchObject({
      user: { id: session.user.id, fullName: 'Claire Uwimana' },
      membership: null,
    });

    // Create a workspace -> GET /v1/me now includes { tenantId, tenantName, role: "admin" }
    const tenantRes = await request(app)
      .post('/v1/tenants')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({
        type: 'agency',
        name: `Claire Realty ${suffix}`,
      });
    expect(tenantRes.status).toBe(201);
    const tenantId = (tenantRes.body as { id: string }).id;
    createdTenantIds.push(tenantId);

    const meAfter = await request(app)
      .get('/v1/me')
      .set('Authorization', `Bearer ${session.accessToken}`);
    expect(meAfter.status).toBe(200);
    expect(meAfter.body).toMatchObject({
      membership: {
        tenantId,
        tenantName: `Claire Realty ${suffix}`,
        role: 'admin',
      },
    });

    // PATCH /v1/me updates fullName and phone
    const newPhone = `+250783${suffix
      .replace(/[^0-9]/g, '4')
      .slice(0, 6)
      .padEnd(6, '9')}`;
    const patchRes = await request(app)
      .patch('/v1/me')
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send({ fullName: 'Claire U. Mukamana', phone: newPhone });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body).toMatchObject({
      fullName: 'Claire U. Mukamana',
      phone: newPhone,
    });
  });
});
