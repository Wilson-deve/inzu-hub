import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings, savedListings } from '../../src/db/schema/listings.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { createTestApp } from '../setup.js';

describe('Saved Listings (LST-07 Supertest)', () => {
  const suffix = randomUUID().slice(0, 8);
  let tenantId = '';
  let agentId = '';
  let renterId = '';
  let publishedListingId = '';
  let draftListingId = '';
  let renterToken = '';

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Saved Agency ${suffix}`,
        slug: `saved-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, renter] = await db
      .insert(users)
      .values([
        {
          email: `saved-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Saved Agent',
        },
        {
          email: `saved-renter-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Saved Renter',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !renter) throw new Error('Failed to seed users');
    agentId = agent.id;
    renterId = renter.id;

    const [pub, draft] = await db
      .insert(listings)
      .values([
        {
          tenantId,
          createdBy: agentId,
          title: `Saved Rubavu Apartment ${suffix}`,
          description: 'Apartment in Gisenyi overlooking Lake Kivu.',
          listingType: 'rent',
          propertyType: 'apartment',
          priceRwf: 550_000,
          district: 'Rubavu',
          sector: 'Gisenyi',
          addressText: 'Avenue de la Cooperation, Gisenyi',
          location: { lat: -1.7068, lng: 29.2562 },
          amenities: ['water', 'electricity'],
          status: 'published',
          fingerprint: `saved-fp-1-${suffix}`,
        },
        {
          tenantId,
          createdBy: agentId,
          title: `Unpublished Draft Listing ${suffix}`,
          description: 'Draft listing that cannot be saved by renters.',
          listingType: 'rent',
          propertyType: 'house',
          priceRwf: 900_000,
          district: 'Gasabo',
          sector: 'Kimihurura',
          addressText: 'KG 622 St, Kimihurura',
          location: { lat: -1.9546, lng: 30.0897 },
          amenities: ['water'],
          status: 'draft',
          fingerprint: `saved-fp-2-${suffix}`,
        },
      ])
      .returning({ id: listings.id });
    if (!pub || !draft) throw new Error('Failed to seed listings');
    publishedListingId = pub.id;
    draftListingId = draft.id;

    renterToken = await tokenService.signAccessToken({ id: renterId, systemRole: 'user' });
  });

  afterAll(async () => {
    if (renterId) await db.delete(savedListings).where(eq(savedListings.userId, renterId));
    if (publishedListingId) await db.delete(listings).where(eq(listings.id, publishedListingId));
    if (draftListingId) await db.delete(listings).where(eq(listings.id, draftListingId));
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (renterId) await db.delete(users).where(eq(users.id, renterId));
  });

  it('idempotently saves and unsaves published listings and returns 404 for unpublished drafts', async () => {
    const app = await createTestApp();

    // Unauthenticated -> 401
    expect((await request(app).post(`/v1/listings/${publishedListingId}/save`)).status).toBe(401);

    // Save unpublished draft -> 404 NOT_FOUND
    const saveDraft = await request(app)
      .post(`/v1/listings/${draftListingId}/save`)
      .set('Authorization', `Bearer ${renterToken}`);
    expect(saveDraft.status).toBe(404);

    // Save published listing twice -> both 200 (idempotent)
    const save1 = await request(app)
      .post(`/v1/listings/${publishedListingId}/save`)
      .set('Authorization', `Bearer ${renterToken}`);
    expect(save1.status).toBe(200);
    expect(save1.body).toEqual({ saved: true });

    const save2 = await request(app)
      .post(`/v1/listings/${publishedListingId}/save`)
      .set('Authorization', `Bearer ${renterToken}`);
    expect(save2.status).toBe(200);

    // GET /v1/me/saved returns exactly 1 item
    const list1 = await request(app)
      .get('/v1/me/saved')
      .set('Authorization', `Bearer ${renterToken}`);
    expect(list1.status).toBe(200);
    expect((list1.body as { items: Array<{ id: string }> }).items).toHaveLength(1);
    expect((list1.body as { items: Array<{ id: string }> }).items[0]?.id).toBe(publishedListingId);

    // Unsave twice -> both 204 (idempotent)
    const unsave1 = await request(app)
      .delete(`/v1/listings/${publishedListingId}/save`)
      .set('Authorization', `Bearer ${renterToken}`);
    expect(unsave1.status).toBe(204);

    const unsave2 = await request(app)
      .delete(`/v1/listings/${publishedListingId}/save`)
      .set('Authorization', `Bearer ${renterToken}`);
    expect(unsave2.status).toBe(204);

    // GET /v1/me/saved is now empty
    const list2 = await request(app)
      .get('/v1/me/saved')
      .set('Authorization', `Bearer ${renterToken}`);
    expect(list2.status).toBe(200);
    expect((list2.body as { items: unknown[] }).items).toHaveLength(0);
  });
});
