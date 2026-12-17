import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { createTestApp } from '../setup.js';

describe('Authorization Matrix (IDN-04)', () => {
  const suffix = randomUUID().slice(0, 8);

  let renterId = '';
  let tenantAdminId = '';
  let tenantAgentId = '';
  let deactivatedAgentId = '';
  let suspendedUserId = '';
  let platformAdminId = '';
  let tenantId = '';
  let agentListingId = '';

  let renterToken = '';
  let tenantAdminToken = '';
  let tenantAgentToken = '';
  let deactivatedAgentToken = '';
  let suspendedUserToken = '';
  let platformAdminToken = '';

  beforeAll(async () => {
    const insertedUsers = await db
      .insert(users)
      .values([
        {
          email: `matrix-renter-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Matrix Renter',
          systemRole: 'user',
          status: 'active',
        },
        {
          email: `matrix-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Matrix Tenant Admin',
          systemRole: 'user',
          status: 'active',
        },
        {
          email: `matrix-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Matrix Tenant Agent',
          systemRole: 'user',
          status: 'active',
        },
        {
          email: `matrix-deactivated-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Matrix Deactivated Agent',
          systemRole: 'user',
          status: 'active',
        },
        {
          email: `matrix-suspended-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Matrix Suspended User',
          systemRole: 'user',
          status: 'suspended',
        },
        {
          email: `matrix-platadmin-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Matrix Platform Admin',
          systemRole: 'platform_admin',
          status: 'active',
        },
      ])
      .returning({ id: users.id });

    const [uRenter, uAdmin, uAgent, uDeactivated, uSuspended, uPlatAdmin] = insertedUsers;
    if (!uRenter || !uAdmin || !uAgent || !uDeactivated || !uSuspended || !uPlatAdmin) {
      throw new Error('Failed to seed matrix users');
    }

    renterId = uRenter.id;
    tenantAdminId = uAdmin.id;
    tenantAgentId = uAgent.id;
    deactivatedAgentId = uDeactivated.id;
    suspendedUserId = uSuspended.id;
    platformAdminId = uPlatAdmin.id;

    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Matrix Agency ${suffix}`,
        slug: `matrix-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed matrix tenant');
    tenantId = tenant.id;

    await db.insert(tenantMembers).values([
      { tenantId, userId: tenantAdminId, role: 'admin', status: 'active' },
      { tenantId, userId: tenantAgentId, role: 'agent', status: 'active' },
      { tenantId, userId: deactivatedAgentId, role: 'agent', status: 'deactivated' },
    ]);

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: tenantAgentId,
        title: `Matrix Agent Listing ${suffix}`,
        description: 'Modern apartment in Rubavu near Lake Kivu.',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 500_000,
        district: 'Rubavu',
        sector: 'Gisenyi',
        addressText: 'Avenue de la Cooperation, Gisenyi',
        location: { lat: -1.7068, lng: 29.2562 },
        amenities: ['water', 'electricity'],
        status: 'draft',
        fingerprint: `matrix-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!listing) throw new Error('Failed to seed matrix listing');
    agentListingId = listing.id;

    renterToken = await tokenService.signAccessToken({ id: renterId, systemRole: 'user' });
    tenantAdminToken = await tokenService.signAccessToken({
      id: tenantAdminId,
      systemRole: 'user',
    });
    tenantAgentToken = await tokenService.signAccessToken({
      id: tenantAgentId,
      systemRole: 'user',
    });
    deactivatedAgentToken = await tokenService.signAccessToken({
      id: deactivatedAgentId,
      systemRole: 'user',
    });
    suspendedUserToken = await tokenService.signAccessToken({
      id: suspendedUserId,
      systemRole: 'user',
    });
    platformAdminToken = await tokenService.signAccessToken({
      id: platformAdminId,
      systemRole: 'platform_admin',
    });
  });

  afterAll(async () => {
    if (agentListingId) await db.delete(listings).where(eq(listings.id, agentListingId));
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    for (const id of [
      renterId,
      tenantAdminId,
      tenantAgentId,
      deactivatedAgentId,
      suspendedUserId,
      platformAdminId,
    ]) {
      if (id) await db.delete(users).where(eq(users.id, id));
    }
  });

  it('blocks unauthenticated visitors (401) and suspended users (403) across protected routes', async () => {
    const app = await createTestApp();

    // Visitor without Authorization header -> 401
    expect((await request(app).get('/v1/me')).status).toBe(401);
    expect(
      (await request(app).post('/v1/tenants').send({ type: 'agency', name: 'X' })).status,
    ).toBe(401);
    expect((await request(app).get(`/v1/tenants/${tenantId}`)).status).toBe(401);
    expect((await request(app).get(`/v1/tenants/${tenantId}/members`)).status).toBe(401);
    expect((await request(app).post('/v1/listings').send({})).status).toBe(401);

    // Suspended user with valid JWT -> 403 ACCOUNT_SUSPENDED
    const suspendedMe = await request(app)
      .get('/v1/me')
      .set('Authorization', `Bearer ${suspendedUserToken}`);
    expect(suspendedMe.status).toBe(403);
    expect(suspendedMe.body).toMatchObject({ error: { code: 'ACCOUNT_SUSPENDED' } });
  });

  it('enforces role boundaries for Renter, Deactivated Agent, Tenant Agent, Tenant Admin, and Platform Admin', async () => {
    const app = await createTestApp();

    // 1. Plain Renter (no tenant membership): can access /v1/me, forbidden on workspace & listing creation
    expect(
      (await request(app).get('/v1/me').set('Authorization', `Bearer ${renterToken}`)).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get(`/v1/tenants/${tenantId}`)
          .set('Authorization', `Bearer ${renterToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/v1/listings')
          .set('Authorization', `Bearer ${renterToken}`)
          .send({
            title: 'Renter Listing Attempt',
            description: 'Should be blocked by requireTenantRole middleware',
            listingType: 'rent',
            propertyType: 'apartment',
            priceRwf: 300_000,
            district: 'Gasabo',
            addressText: 'KG 12 Ave, Kigali',
            location: { lat: -1.95, lng: 30.08 },
          })
      ).status,
    ).toBe(403);

    // 2. Deactivated Agent: immediately loses access to tenant endpoints and listing mutations (403)
    expect(
      (
        await request(app)
          .get(`/v1/tenants/${tenantId}`)
          .set('Authorization', `Bearer ${deactivatedAgentToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/v1/listings/${agentListingId}`)
          .set('Authorization', `Bearer ${deactivatedAgentToken}`)
          .send({ priceRwf: 550_000 })
      ).status,
    ).toBe(403);

    // 3. Active Tenant Agent: can view tenant, edit own listing, but forbidden on admin-only routes
    expect(
      (
        await request(app)
          .get(`/v1/tenants/${tenantId}`)
          .set('Authorization', `Bearer ${tenantAgentToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .patch(`/v1/listings/${agentListingId}`)
          .set('Authorization', `Bearer ${tenantAgentToken}`)
          .send({ priceRwf: 520_000 })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .patch(`/v1/tenants/${tenantId}`)
          .set('Authorization', `Bearer ${tenantAgentToken}`)
          .send({ defaultDepositRwf: 20_000 })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/v1/tenants/${tenantId}/members`)
          .set('Authorization', `Bearer ${tenantAgentToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/v1/tenants/${tenantId}/invites`)
          .set('Authorization', `Bearer ${tenantAgentToken}`)
          .send({ email: 'invitee@inzuhub.rw', role: 'agent' })
      ).status,
    ).toBe(403);

    // 4. Active Tenant Admin: allowed on tenant settings, member list, invites, and any listing in tenant
    expect(
      (
        await request(app)
          .patch(`/v1/tenants/${tenantId}`)
          .set('Authorization', `Bearer ${tenantAdminToken}`)
          .send({ defaultDepositRwf: 12_000 })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get(`/v1/tenants/${tenantId}/members`)
          .set('Authorization', `Bearer ${tenantAdminToken}`)
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .patch(`/v1/listings/${agentListingId}`)
          .set('Authorization', `Bearer ${tenantAdminToken}`)
          .send({ priceRwf: 540_000 })
      ).status,
    ).toBe(200);

    // 5. Platform Admin: can inspect any tenant workspace via GET /v1/tenants/{id}
    expect(
      (
        await request(app)
          .get(`/v1/tenants/${tenantId}`)
          .set('Authorization', `Bearer ${platformAdminToken}`)
      ).status,
    ).toBe(200);
  });
});
