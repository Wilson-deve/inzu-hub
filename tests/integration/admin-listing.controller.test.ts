import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { auditLog } from '../../src/db/schema/audit.js';
import { users } from '../../src/db/schema/identity.js';
import { listingReviews, listings } from '../../src/db/schema/listings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { createTestApp } from '../setup.js';

describe('AdminListingController (/v1/admin/* Supertest)', () => {
  const suffix = randomUUID().slice(0, 8);

  let tenantId = '';
  let regularUserId = '';
  let platformAdminId = '';
  let approveListingId = '';
  let rejectListingId = '';

  let regularToken = '';
  let adminToken = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Admin Ctrl Agency ${suffix}`,
        slug: `admin-ctrl-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [regularUser, platformAdmin] = await db
      .insert(users)
      .values([
        {
          email: `admin-ctrl-user-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Regular User',
          systemRole: 'user',
        },
        {
          email: `admin-ctrl-plat-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Platform Admin',
          systemRole: 'platform_admin',
        },
      ])
      .returning({ id: users.id });
    if (!regularUser || !platformAdmin) throw new Error('Failed to seed users');
    regularUserId = regularUser.id;
    platformAdminId = platformAdmin.id;

    const [l1, l2] = await db
      .insert(listings)
      .values([
        {
          tenantId,
          createdBy: regularUserId,
          title: `Admin Ctrl Approve ${suffix}`,
          description: 'Apartment in Kigali ready for platform admin approval.',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 600_000,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          location: { lat: -1.9546, lng: 30.0897 },
          amenities: ['water', 'electricity'],
          status: 'pending_review',
          fingerprint: `admin-ctrl-fp-1-${suffix}`,
        },
        {
          tenantId,
          createdBy: regularUserId,
          title: `Admin Ctrl Reject ${suffix}`,
          description: 'Villa in Rubavu awaiting platform admin moderation.',
          listingType: 'sale',
          propertyType: 'house',
          priceRwf: 150_000_000,
          district: 'Rubavu',
          sector: 'Gisenyi',
          addressText: 'Avenue de la Cooperation, Gisenyi',
          location: { lat: -1.7068, lng: 29.2562 },
          amenities: ['water'],
          status: 'pending_review',
          fingerprint: `admin-ctrl-fp-2-${suffix}`,
        },
      ])
      .returning({ id: listings.id });
    if (!l1 || !l2) throw new Error('Failed to seed listings');
    approveListingId = l1.id;
    rejectListingId = l2.id;

    regularToken = await tokenService.signAccessToken({ id: regularUserId, systemRole: 'user' });
    adminToken = await tokenService.signAccessToken({
      id: platformAdminId,
      systemRole: 'platform_admin',
    });
  });

  afterAll(async () => {
    for (const id of [approveListingId, rejectListingId]) {
      if (id) {
        await db.delete(auditLog).where(eq(auditLog.entityId, id));
        await db.delete(listingReviews).where(eq(listingReviews.listingId, id));
        await db.delete(listings).where(eq(listings.id, id));
      }
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (regularUserId) await db.delete(users).where(eq(users.id, regularUserId));
    if (platformAdminId) await db.delete(users).where(eq(users.id, platformAdminId));
  });

  it('blocks non-platform_admin users with 403 FORBIDDEN on all /v1/admin/* endpoints', async () => {
    const app = await createTestApp();

    expect(
      (await request(app).get('/v1/admin/listings').set('Authorization', `Bearer ${regularToken}`))
        .status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/v1/admin/listings/${approveListingId}/approve`)
          .set('Authorization', `Bearer ${regularToken}`)
          .send({})
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/v1/admin/listings/${rejectListingId}/reject`)
          .set('Authorization', `Bearer ${regularToken}`)
          .send({ reason: 'Invalid coordinates provided for listing' })
      ).status,
    ).toBe(403);

    expect(
      (
        await request(app)
          .post(`/v1/admin/tenants/${tenantId}/verify`)
          .set('Authorization', `Bearer ${regularToken}`)
      ).status,
    ).toBe(403);
  });

  it('lists queue, approves and rejects listings, enforces 409 INVALID_TRANSITION, and verifies tenant', async () => {
    const app = await createTestApp();

    // 1. GET /v1/admin/listings filtered by tenantId
    const queueRes = await request(app)
      .get('/v1/admin/listings')
      .set('Authorization', `Bearer ${adminToken}`)
      .query({ tenantId });
    expect(queueRes.status).toBe(200);
    expect((queueRes.body as { items: unknown[] }).items).toHaveLength(2);

    // 2. POST /v1/admin/listings/{id}/approve -> 200 published
    const approveRes = await request(app)
      .post(`/v1/admin/listings/${approveListingId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'All details verified' });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body).toMatchObject({ id: approveListingId, status: 'published' });

    // Second approve -> 409 INVALID_TRANSITION
    const dupApprove = await request(app)
      .post(`/v1/admin/listings/${approveListingId}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    expect(dupApprove.status).toBe(409);
    expect(dupApprove.body).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });

    // 3. POST /v1/admin/listings/{id}/reject -> 400 when reason < 10 chars, 200 when valid
    const shortReject = await request(app)
      .post(`/v1/admin/listings/${rejectListingId}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Short' });
    expect(shortReject.status).toBe(400);

    const rejectRes = await request(app)
      .post(`/v1/admin/listings/${rejectListingId}/reject`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Map pin does not match the stated Rubavu Gisenyi address.' });
    expect(rejectRes.status).toBe(200);
    expect(rejectRes.body).toMatchObject({ id: rejectListingId, status: 'rejected' });

    // 4. POST /v1/admin/tenants/{id}/verify -> 200 with verifiedAt set, 404 on unknown tenant
    const verifyRes = await request(app)
      .post(`/v1/admin/tenants/${tenantId}/verify`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(verifyRes.status).toBe(200);
    expect((verifyRes.body as { verifiedAt: string | null }).verifiedAt).not.toBeNull();

    const notFoundVerify = await request(app)
      .post(`/v1/admin/tenants/${randomUUID()}/verify`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(notFoundVerify.status).toBe(404);
  });
});
