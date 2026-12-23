import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { viewingSlots } from '../../src/db/schema/viewings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { createTestApp } from '../setup.js';

interface OpenApiSpec {
  servers?: Array<{ url: string; description?: string }>;
  paths?: Record<
    string,
    Record<
      string,
      {
        security?: Array<Record<string, unknown>>;
      }
    >
  >;
}

/**
 * Every `@Security("jwt")` route in the API must be listed here:
 * - `tenantScoped: true` routes are automatically tested for cross-tenant isolation (403/404).
 * - `tenantScoped: false` routes are user-scoped/onboarding endpoints (e.g. creating a tenant or accepting an invite).
 */
const KNOWN_PRIVATE_ROUTES: Record<string, { tenantScoped: boolean }> = {
  'GET /v1/me': { tenantScoped: false },
  'PATCH /v1/me': { tenantScoped: false },
  'POST /v1/auth/logout': { tenantScoped: false },
  'POST /v1/tenants': { tenantScoped: false },
  'GET /v1/tenants/{id}': { tenantScoped: true },
  'PATCH /v1/tenants/{id}': { tenantScoped: true },
  'GET /v1/tenants/{id}/members': { tenantScoped: true },
  'PATCH /v1/tenants/{id}/members/{userId}': { tenantScoped: true },
  'POST /v1/tenants/{id}/invites': { tenantScoped: true },
  'POST /v1/invites/{token}/accept': { tenantScoped: false },
  'POST /v1/listings': { tenantScoped: false },
  'PATCH /v1/listings/{id}': { tenantScoped: true },
  'DELETE /v1/listings/{id}': { tenantScoped: true },
  'POST /v1/listings/{id}/slots': { tenantScoped: true },
  'POST /v1/listings/{id}/submit': { tenantScoped: true },
  'POST /v1/listings/{id}/close': { tenantScoped: true },
  'POST /v1/listings/{id}/media/presign': { tenantScoped: true },
  'POST /v1/listings/{id}/media/complete': { tenantScoped: true },
  'DELETE /v1/listings/{id}/media/{mediaId}': { tenantScoped: true },
  'POST /v1/listings/{id}/save': { tenantScoped: false },
  'DELETE /v1/listings/{id}/save': { tenantScoped: false },
  'DELETE /v1/slots/{id}': { tenantScoped: true },
  'POST /v1/slots/{id}/holds': { tenantScoped: false },
  'GET /v1/bookings': { tenantScoped: false },
  'GET /v1/bookings/{id}': { tenantScoped: false },
  'POST /v1/bookings/{id}/cancel': { tenantScoped: false },
  'POST /v1/bookings/{id}/complete': { tenantScoped: false },
  'POST /v1/bookings/{id}/no-show': { tenantScoped: false },
  'GET /v1/me/saved': { tenantScoped: false },
  'GET /v1/admin/listings': { tenantScoped: false },
  'POST /v1/admin/listings/{id}/approve': { tenantScoped: false },
  'POST /v1/admin/listings/{id}/reject': { tenantScoped: false },
  'POST /v1/admin/tenants/{id}/verify': { tenantScoped: false },
  'POST /v1/bookings/{id}/deposit': { tenantScoped: false },
  'GET /v1/deposits/{id}': { tenantScoped: false },
  'GET /v1/admin/deposits': { tenantScoped: false },
  'GET /v1/admin/ledger/transactions': { tenantScoped: false },
};

function discoverJwtRoutesFromSwagger(): string[] {
  const specPath = resolve(process.cwd(), 'src/generated/swagger.json');
  const spec = JSON.parse(readFileSync(specPath, 'utf-8')) as OpenApiSpec;
  const discovered: string[] = [];

  // Extract basePath from servers array (OpenAPI 3.0 standard)
  const basePath = spec.servers?.[0]?.url ?? '';

  for (const [pathKey, methods] of Object.entries(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods)) {
      const hasJwt = operation.security?.some((sec) => 'jwt' in sec) ?? false;
      if (hasJwt) {
        // Combine server basePath with path key
        const fullPath = basePath + pathKey;
        discovered.push(`${method.toUpperCase()} ${fullPath}`);
      }
    }
  }

  return discovered.sort();
}

interface PrivateRouteCase {
  signature: string;
  method: 'get' | 'post' | 'patch' | 'delete';
  buildPath: (
    tenantBId: string,
    tenantBAgentUserId: string,
    tenantBListingId?: string,
    tenantBSlotId?: string,
  ) => string;
  body?: Record<string, unknown>;
}

const CROSS_TENANT_CASES: PrivateRouteCase[] = [
  {
    signature: 'GET /v1/tenants/{id}',
    method: 'get',
    buildPath: (tenantBId) => `/v1/tenants/${tenantBId}`,
  },
  {
    signature: 'PATCH /v1/tenants/{id}',
    method: 'patch',
    buildPath: (tenantBId) => `/v1/tenants/${tenantBId}`,
    body: { name: 'Hijacked Tenant Name' },
  },
  {
    signature: 'GET /v1/tenants/{id}/members',
    method: 'get',
    buildPath: (tenantBId) => `/v1/tenants/${tenantBId}/members`,
  },
  {
    signature: 'PATCH /v1/tenants/{id}/members/{userId}',
    method: 'patch',
    buildPath: (tenantBId, tenantBAgentUserId) =>
      `/v1/tenants/${tenantBId}/members/${tenantBAgentUserId}`,
    body: { status: 'deactivated' },
  },
  {
    signature: 'POST /v1/tenants/{id}/invites',
    method: 'post',
    buildPath: (tenantBId) => `/v1/tenants/${tenantBId}/invites`,
    body: { email: 'intruder@inzuhub.rw', role: 'agent' },
  },
  {
    signature: 'PATCH /v1/listings/{id}',
    method: 'patch',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}`,
    body: { title: 'Hijacked Listing Title' },
  },
  {
    signature: 'DELETE /v1/listings/{id}',
    method: 'delete',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}`,
  },
  {
    signature: 'POST /v1/listings/{id}/slots',
    method: 'post',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}/slots`,
    body: {
      startsAt: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      endsAt: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
    },
  },
  {
    signature: 'POST /v1/listings/{id}/submit',
    method: 'post',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}/submit`,
    body: {},
  },
  {
    signature: 'POST /v1/listings/{id}/close',
    method: 'post',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}/close`,
    body: { reason: 'rented' },
  },
  {
    signature: 'DELETE /v1/slots/{id}',
    method: 'delete',
    buildPath: (_tenantBId, _tenantBAgentUserId, _tenantBListingId, tenantBSlotId) =>
      `/v1/slots/${tenantBSlotId ?? '00000000-0000-0000-0000-000000000000'}`,
  },
  {
    signature: 'POST /v1/listings/{id}/media/presign',
    method: 'post',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}/media/presign`,
    body: { contentType: 'image/jpeg', sizeBytes: 1024 },
  },
  {
    signature: 'POST /v1/listings/{id}/media/complete',
    method: 'post',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}/media/complete`,
    body: { mediaId: '00000000-0000-0000-0000-000000000000' },
  },
  {
    signature: 'DELETE /v1/listings/{id}/media/{mediaId}',
    method: 'delete',
    buildPath: (_tenantBId, _tenantBAgentUserId, tenantBListingId) =>
      `/v1/listings/${tenantBListingId ?? ''}/media/00000000-0000-0000-0000-000000000000`,
  },
];

describe('Tenant Isolation (TEN-05)', () => {
  const suffix = randomUUID().slice(0, 8);

  let tenantAId = '';
  let tenantAAdminId = '';
  let tenantAAgentId = '';

  let tenantBId = '';
  let tenantBAdminId = '';
  let tenantBAgentId = '';
  let tenantBListingId = '';
  let tenantBSlotId = '';

  beforeAll(async () => {
    const insertedUsers = await db
      .insert(users)
      .values([
        {
          email: `tenant-a-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Tenant A Admin',
        },
        {
          email: `tenant-a-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Tenant A Agent',
        },
        {
          email: `tenant-b-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Tenant B Admin',
        },
        {
          email: `tenant-b-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Tenant B Agent',
        },
      ])
      .returning({ id: users.id });

    const [uAAdmin, uAAgent, uBAdmin, uBAgent] = insertedUsers;
    if (!uAAdmin || !uAAgent || !uBAdmin || !uBAgent) {
      throw new Error('Failed to seed isolation users');
    }

    tenantAAdminId = uAAdmin.id;
    tenantAAgentId = uAAgent.id;
    tenantBAdminId = uBAdmin.id;
    tenantBAgentId = uBAgent.id;

    const insertedTenants = await db
      .insert(tenants)
      .values([
        {
          type: 'agency',
          name: `Tenant A Agency ${suffix}`,
          slug: `tenant-a-${suffix}`,
          defaultDepositRwf: 10_000,
        },
        {
          type: 'agency',
          name: `Tenant B Agency ${suffix}`,
          slug: `tenant-b-${suffix}`,
          defaultDepositRwf: 15_000,
        },
      ])
      .returning({ id: tenants.id });

    const [tA, tB] = insertedTenants;
    if (!tA || !tB) {
      throw new Error('Failed to seed isolation tenants');
    }

    tenantAId = tA.id;
    tenantBId = tB.id;

    await db.insert(tenantMembers).values([
      { tenantId: tenantAId, userId: tenantAAdminId, role: 'admin', status: 'active' },
      { tenantId: tenantAId, userId: tenantAAgentId, role: 'agent', status: 'active' },
      { tenantId: tenantBId, userId: tenantBAdminId, role: 'admin', status: 'active' },
      { tenantId: tenantBId, userId: tenantBAgentId, role: 'agent', status: 'active' },
    ]);

    // Create a draft listing for Tenant B to test cross-tenant listing access
    const [listing] = await db
      .insert(listings)
      .values({
        tenantId: tenantBId,
        createdBy: tenantBAgentId,
        title: `Tenant B Test Listing ${suffix}`,
        description: 'This listing belongs to Tenant B and should not be accessible by Tenant A',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 500_000,
        bedrooms: 2,
        bathrooms: 1,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 100 St',
        location: { lng: 30.0897, lat: -1.9546 },
        amenities: ['water', 'electricity'],
        status: 'draft',
        fingerprint: `fp-tenant-b-${suffix}`,
      })
      .returning({ id: listings.id });

    if (!listing) {
      throw new Error('Failed to seed Tenant B listing');
    }
    tenantBListingId = listing.id;

    // Update the listing to published status so we can create a viewing slot
    await db.update(listings).set({ status: 'published' }).where(eq(listings.id, tenantBListingId));

    // Create a viewing slot for Tenant B
    const startsAt = new Date(Date.now() + 10 * 60 * 60 * 1000); // 10 hours ahead
    const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000); // 1 hour duration

    const [slot] = await db
      .insert(viewingSlots)
      .values({
        listingId: tenantBListingId,
        tenantId: tenantBId,
        agentId: tenantBAgentId,
        startsAt,
        endsAt,
        depositRwf: 15_000,
        status: 'open',
      })
      .returning({ id: viewingSlots.id });

    if (!slot) {
      throw new Error('Failed to seed Tenant B viewing slot');
    }
    tenantBSlotId = slot.id;
  });

  afterAll(async () => {
    if (tenantBSlotId) {
      await db.delete(viewingSlots).where(eq(viewingSlots.id, tenantBSlotId));
    }
    if (tenantBListingId) {
      await db.delete(listings).where(eq(listings.id, tenantBListingId));
    }

    if (tenantAId) await db.delete(tenants).where(eq(tenants.id, tenantAId));
    if (tenantBId) await db.delete(tenants).where(eq(tenants.id, tenantBId));

    for (const userId of [tenantAAdminId, tenantAAgentId, tenantBAdminId, tenantBAgentId]) {
      if (userId) {
        await db.delete(users).where(eq(users.id, userId));
      }
    }
  });

  it("fails if any new @Security('jwt') route in swagger.json is not registered in tenant-isolation.test.ts", () => {
    const swaggerJwtRoutes = discoverJwtRoutesFromSwagger();
    const registeredRoutes = Object.keys(KNOWN_PRIVATE_ROUTES).sort();

    const missingFromRegistry = swaggerJwtRoutes.filter((r) => !(r in KNOWN_PRIVATE_ROUTES));
    expect(
      missingFromRegistry,
      `New private route(s) detected in swagger.json without cross-tenant isolation coverage: ${missingFromRegistry.join(', ')}`,
    ).toEqual([]);

    const tenantScopedRegistry = Object.entries(KNOWN_PRIVATE_ROUTES)
      .filter(([, meta]) => meta.tenantScoped)
      .map(([route]) => route)
      .sort();
    const testedSignatures = CROSS_TENANT_CASES.map((c) => c.signature).sort();

    expect(testedSignatures).toEqual(tenantScopedRegistry);
    expect(registeredRoutes.length).toBeGreaterThan(0);
  });

  it('denies Tenant A admin and agent (403 or 404, never 200) across every private endpoint of Tenant B', async () => {
    const app = await createTestApp();

    const tenantACallers = [
      { label: 'Tenant A admin', userId: tenantAAdminId },
      { label: 'Tenant A agent', userId: tenantAAgentId },
    ];

    for (const caller of tenantACallers) {
      // Sign a real JWT token for the caller
      const accessToken = await tokenService.signAccessToken({
        id: caller.userId,
        systemRole: 'user',
      });

      for (const testCase of CROSS_TENANT_CASES) {
        const url = testCase.buildPath(tenantBId, tenantBAgentId, tenantBListingId, tenantBSlotId);
        let req = request(app)
          [testCase.method](url)
          .set('Authorization', `Bearer ${accessToken}`)
          // Attempt to spoof Tenant B's ID in a header to prove tenantScope ignores headers
          .set('X-Tenant-Id', tenantBId);

        if (testCase.body) {
          req = req.send(testCase.body);
        }

        const res = await req;

        // DELETE /slots/{id} returns 409 when the slot belongs to another tenant
        // (conflating "wrong tenant" with "has active booking" to avoid information leakage)
        const allowedStatuses =
          testCase.signature === 'DELETE /slots/{id}' ? [403, 404, 409] : [403, 404];

        expect(
          allowedStatuses,
          `Expected ${allowedStatuses.join(' or ')} for ${caller.label} calling ${testCase.signature} (${url}), got ${String(res.status)}`,
        ).toContain(res.status);
        expect(res.status).not.toBe(200);
      }
    }
  });
});
