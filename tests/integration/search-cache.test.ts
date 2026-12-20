import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/db/index.js';
import { tenants } from '../../src/db/schema/agencies.js';
import { auditLog } from '../../src/db/schema/audit.js';
import { users } from '../../src/db/schema/identity.js';
import { listingReviews, listings } from '../../src/db/schema/listings.js';
import { ListingRepository } from '../../src/modules/listings/repositories/listing.repository.js';
import { ListingReviewService } from '../../src/modules/listings/services/listing-review.service.js';
import { ListingService } from '../../src/modules/listings/services/listing.service.js';
import { SearchService } from '../../src/modules/listings/services/search.service.js';
import { runWithContext } from '../../src/shared/context/request-context.js';

describe('SearchService Redis Caching & Version Invalidation (LST-04)', () => {
  const suffix = randomUUID().slice(0, 8);
  let tenantId = '';
  let agentId = '';
  let reviewerId = '';
  const createdListingIds: string[] = [];

  beforeAll(async () => {
    const [tenant] = await db
      .insert(tenants)
      .values({
        type: 'agency',
        name: `Cache Agency ${suffix}`,
        slug: `cache-agency-${suffix}`,
        defaultDepositRwf: 10_000,
      })
      .returning({ id: tenants.id });
    if (!tenant) throw new Error('Failed to seed tenant');
    tenantId = tenant.id;

    const [agent, reviewer] = await db
      .insert(users)
      .values([
        {
          email: `cache-agent-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Cache Agent',
        },
        {
          email: `cache-admin-${suffix}@inzuhub.rw`,
          passwordHash: 'hash',
          fullName: 'Cache Reviewer',
          systemRole: 'platform_admin',
        },
      ])
      .returning({ id: users.id });
    if (!agent || !reviewer) throw new Error('Failed to seed users');
    agentId = agent.id;
    reviewerId = reviewer.id;
  });

  afterAll(async () => {
    for (const id of createdListingIds) {
      await db.delete(auditLog).where(eq(auditLog.entityId, id));
      await db.delete(listingReviews).where(eq(listingReviews.listingId, id));
      await db.delete(listings).where(eq(listings.id, id));
    }
    if (tenantId) await db.delete(tenants).where(eq(tenants.id, tenantId));
    if (agentId) await db.delete(users).where(eq(users.id, agentId));
    if (reviewerId) await db.delete(users).where(eq(users.id, reviewerId));
  });

  it('caches search results in Redis and immediately reflects newly published, price-edited, and closed listings via version bump', async () => {
    const repo = new ListingRepository();
    const searchSpy = vi.spyOn(repo, 'search');
    const searchSvc = new SearchService(repo);
    const reviewSvc = new ListingReviewService();
    const listingSvc = new ListingService();

    // 1. Initial search -> 0 items, populates Redis cache
    const firstPage = await searchSvc.search({ q: suffix, limit: 10 });
    expect(firstPage.items).toHaveLength(0);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // 2. Second identical search -> served from Redis (repo.search NOT called again)
    const secondPage = await searchSvc.search({ q: suffix, limit: 10 });
    expect(secondPage.items).toHaveLength(0);
    expect(searchSpy).toHaveBeenCalledTimes(1);

    // 3. Insert a pending_review listing and approve it -> increments listings:version
    const [pending] = await db
      .insert(listings)
      .values({
        tenantId,
        createdBy: agentId,
        title: `Cached Kigali Villa ${suffix}`,
        description: 'Villa in Kigali tested for cache invalidation on publish.',
        listingType: 'rent',
        propertyType: 'house',
        priceRwf: 850_000,
        district: 'Gasabo',
        sector: 'Kimihurura',
        addressText: 'KG 622 St, Kimihurura',
        location: { lat: -1.9546, lng: 30.0897 },
        amenities: ['water', 'electricity'],
        status: 'pending_review',
        fingerprint: `cache-fp-${suffix}`,
      })
      .returning({ id: listings.id });
    if (!pending) throw new Error('Failed to seed pending listing');
    createdListingIds.push(pending.id);

    await runWithContext({ requestId: `req-cache-approve-${suffix}`, userId: reviewerId }, () =>
      reviewSvc.approve(pending.id),
    );

    // 4. Next search request immediately sees the newly published listing!
    const afterPublish = await searchSvc.search({ q: suffix, limit: 10 });
    expect(afterPublish.items).toHaveLength(1);
    expect(afterPublish.items[0]?.priceRwf).toBe(850_000);
    expect(searchSpy).toHaveBeenCalledTimes(2);

    // 5. Price edit invalidates cache immediately
    await runWithContext(
      { requestId: `req-cache-price-${suffix}`, userId: agentId, tenantId, tenantRole: 'agent' },
      () => listingSvc.update(pending.id, { priceRwf: 920_000 }),
    );
    const afterPriceEdit = await searchSvc.search({ q: suffix, limit: 10 });
    expect(afterPriceEdit.items[0]?.priceRwf).toBe(920_000);

    // 6. Close listing invalidates cache immediately
    await runWithContext(
      { requestId: `req-cache-close-${suffix}`, userId: agentId, tenantId, tenantRole: 'agent' },
      () => listingSvc.close(pending.id, { reason: 'rented' }),
    );
    const afterClose = await searchSvc.search({ q: suffix, limit: 10 });
    expect(afterClose.items).toHaveLength(0);
  });

  it('caches nearby() results using 3-decimal rounded coordinates and 1-decimal radiusKm', async () => {
    const repo = new ListingRepository();
    const nearbySpy = vi.spyOn(repo, 'nearby');
    const searchSvc = new SearchService(repo);

    // Two calls within ~10 meters (-1.95461 vs -1.95464) both round to -1.955 and hit the same cache key
    await searchSvc.nearby({ lat: -1.95461, lng: 30.08971, radiusKm: 3.02, limit: 5 });
    await searchSvc.nearby({ lat: -1.95464, lng: 30.08974, radiusKm: 3.04, limit: 5 });

    expect(nearbySpy).toHaveBeenCalledTimes(1);
  });
});
